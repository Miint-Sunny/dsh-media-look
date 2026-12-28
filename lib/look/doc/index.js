/** 文档概览、定位、搜索和 Markdown 导出共用内容快照和逐页识别记录。 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { cacheKey } from '../../cache.js'
import { formatAnchor, formatRegion, parseAnchor } from '../anchor.js'
import { isScreenCapture } from '../screen.js'
import { platformError } from '../capabilities.js'
import { LookError } from '../errors.js'
import { exclusiveFiles } from '../export-files.js'
import { parse } from '../parse-pool.js'
import { loadImage, region } from '../image.js'
import { mapSettled, runProcess } from '../../process.js'
import { createPdf } from './pdf.js'
import { createOffice } from './office.js'
import { createWord } from './word.js'
import { createSlides } from './slides.js'
import { createSheets, findCells, sheetRange, workbookMarkdown } from './sheets.js'
import { createEpub } from './epub.js'
import { subtitleExtensions, textExtensions } from './text.js'
import { createTextReader } from './text-source.js'
import { SUBAGENT_HINT } from '../tool-text.js'

const formats = {
  pdf:['pdf'], word:['doc','docx','odt','rtf','pages'], slides:['ppt','pptx','odp','key'],
  sheets:['csv','tsv','xls','xlsx','ods','numbers'], epub:['epub'], text:textExtensions, subtitle:subtitleExtensions,
}
const MAX_FIND_HITS = 50
/** 查找扫描件时同时识别的页数。云端同时提交；本机引擎自己排队，一次仍只识别一页。 */
const FIND_PAGES_AT_ONCE = 3
/** 达到这个大小的文本在解析线程里读取和查找；更小的直接处理，不必启动线程。 */
const TEXT_THREAD_BYTES = 1_000_000

const extension = file => extname(file.originalPath??file.realPath).slice(1).toLowerCase()
export function isTextFile(file) {
  const ext=extension(file)
  return textExtensions.includes(ext) || subtitleExtensions.includes(ext)
}

const labels={pdf:'PDF',word:'Word',slides:'幻灯片',sheets:'表格',epub:'电子书',text:'文本',subtitle:'字幕',image:'图片'}
const raster=new Set(['png','jpg','jpeg','webp','gif','tif','tiff','heic','heif','avif','svg','bmp'])
const pageKinds=new Set(['pdf','slides','word','image'])
const names = new Map(Object.entries(formats).flatMap(([kind,exts])=>exts.map(ext=>[ext,kind])))
const blank = () => ({pages:{},nextFigure:1})
const bad = message => new LookError('bad_anchor',message)
const quote = value=>JSON.stringify(String(value))
const zoomStep = (target,at)=>'look_zoom(target='+quote(target)+', at='+quote(at)+')'
const assistStep = (target,at,assist)=>'look_zoom(target='+quote(target)+', at='+quote(at)+', assist='+quote(assist)+')'
const CLOUD_ENGINES = new Set(['gemini','openai'])
const boxText = block => block.latex ? '$$'+block.latex+'$$' : block.markdown || block.text || ''

async function contentIdentity(file,signal) {
  if(file.identity) return file.identity
  const hash=createHash('sha256')
  for await (const chunk of createReadStream(file.realPath,{signal})) hash.update(chunk)
  return hash.digest('hex')
}

/** 超过 size 字的节切成续段：第一段保留原位置，后面写成 secN#2、secN#3，尽量切在换行处。没有标题的长 Word、长 EPUB 章节和长日志都靠它读得完。 */
function splitLong(parts,size) {
  const out=[]
  for(const part of parts) {
    if(!/^sec\d/.test(part.anchor) || part.text.length<=size) {out.push(part);continue}
    const chunks=[], joins=[]
    let rest=part.text
    while(rest.length>size) {
      let cut=rest.lastIndexOf('\n',size)
      if(cut<size/2) cut=size
      if(/[\uD800-\uDBFF]/.test(rest[cut-1])) cut--
      joins.push(rest[cut]!=='\n')
      chunks.push(rest.slice(0,cut));rest=rest.slice(cut).replace(/^\n+/,'')
    }
    if(rest) chunks.push(rest)
    chunks.forEach((text,i)=>out.push({...part,continues:joins[i]??part.continues,anchor:i?part.anchor+'#'+(i+1):part.anchor,label:part.label+'（'+(i+1)+'/'+chunks.length+' 段）',text,chunk:i+1,chunks:chunks.length}))
  }
  return out
}

/** 按字数上限截素材。截断时在结果里写明从哪里起没放全；按页、按幻灯片范围放大时，下一步从第一处没放全的位置接着看。 */
function bounded(result, limit) {
  let used=0, cut
  const kept=[]
  for(const [index,entry] of result.material.entries()) {
    const text=String(entry)
    const left=limit-used-(kept.length?1:0)
    if (left<=0) {cut=index;break}
    if (text.length<=left) {kept.push(text);used+=text.length+(kept.length>1?1:0)}
    else {kept.push(text.slice(0,left).replace(/[\uD800-\uDBFF]$/,''));cut=index;break}
  }
  const {resume}=result
  delete result.resume
  if (cut!==undefined) {
    result.partial=true
    const position=resume && new RegExp('^'+resume.prefix+'(\\d+) ').exec(String(result.material[cut]))?.[1]
    if (position) {
      const start=Number(position), rest=start===resume.first?start+1:start
      result.lines.push(start===resume.first
        ? resume.prefix+start+' 这一页的文字超过本次上限 '+limit+' 字，只返回了前面部分；整页文字可以用 look_fetch 导出为 Markdown。'
        : '素材文字超过本次上限 '+limit+' 字，从 '+resume.prefix+start+' 起未完整返回。')
      const steps=rest<=resume.end?[zoomStep(resume.target,resume.prefix+rest+(resume.end>rest?'-'+resume.end:''))]:[]
      result.next=[...steps,...result.next.filter(step=>step!==resume.step)]
    } else {
      result.lines.push('素材文字超过本次上限 '+limit+' 字，后续内容未返回。')
      if (!result.next.length) result.next.push('全文可以用 look_fetch 导出为带位置的 Markdown，或用 look_find 按关键词定位。')
    }
  }
  result.material=kept
  result.lines=[...new Set(result.lines)]
  if (result.partial && !result.next.length) result.next.push('可用 look_zoom 查看指定位置的完整内容。')
  return result
}

function relativeBox(item, record, strict=false) {
  let x,y,r,b
  if (Array.isArray(item.area) && item.area.length===4) {
    const [left,top,width,height]=item.area
    x=left;y=top;r=x+width;b=y+height
  } else if (Array.isArray(item.box) && item.box.length===8 && record.width>0 && record.height>0) {
    const xs=[item.box[0],item.box[2],item.box[4],item.box[6]],ys=[item.box[1],item.box[3],item.box[5],item.box[7]]
    x=Math.min(...xs)/record.width;r=Math.max(...xs)/record.width;y=Math.min(...ys)/record.height;b=Math.max(...ys)/record.height
  } else return
  if (![x,y,r,b].every(Number.isFinite)) return
  if(strict && (x<0 || y<0 || r>1+1e-9 || b>1+1e-9 || r<=x || b<=y)) return
  // Anchor parsing accepts three decimals. Round outwards so tiny text remains a valid crop.
  x=Math.max(0,Math.floor(x*1000)/1000);y=Math.max(0,Math.floor(y*1000)/1000)
  r=Math.min(1,Math.ceil(r*1000)/1000);b=Math.min(1,Math.ceil(b*1000)/1000)
  if (r>x && b>y) return {x,y,w:+(r-x).toFixed(3),h:+(b-y).toFixed(3)}
}

function contained(box,area) {
  return box && box.x>=area.x-1e-9 && box.y>=area.y-1e-9 &&
    box.x+box.w<=area.x+area.w+1e-9 && box.y+box.h<=area.y+area.h+1e-9
}
function croppedMaterial(slot,prefix,area) {
  const text=new Set()
  for(const record of [slot?.lines,slot?.layout]) {
    if(!record) continue
    for(const item of [...(record.lines??[]),...(record.blocks??[])]) {
      const box=relativeBox(item,record,true),value=boxText(item)
      if(value && contained(box,area)) text.add(prefix+formatRegion(box)+' '+value)
    }
  }
  return [...text]
}

/** 旧汇总从单页缓存恢复后可能没推进计数，甚至已有重号。先保留全篇的有效编号，再给重号分配空位。 */
function reconcileFigures(state, images = []) {
  const used = new Set(images.map(image => image.anchor))
  let nextFigure = Math.max(images.length + 1, state.nextFigure ?? 1)
  const conflicts = []
  for (const [page, slot] of Object.entries(state.pages)) {
    const blocks = slot.layout?.blocks ?? []
    for (const [index, block] of blocks.entries()) {
      const anchor = block.figureAnchor
      if (!anchor) continue
      if (used.has(anchor)) conflicts.push([page, index])
      else {
        used.add(anchor)
        nextFigure = Math.max(nextFigure, Number(anchor.slice(3)) + 1)
      }
    }
  }
  if (!conflicts.length) return { ...state, nextFigure }
  const pages = { ...state.pages }
  for (const [page, index] of conflicts) {
    const slot = pages[page]
    if (slot === state.pages[page]) pages[page] = { ...slot, layout: { ...slot.layout, blocks: [...slot.layout.blocks] } }
    const blocks = pages[page].layout.blocks
    blocks[index] = { ...blocks[index], figureAnchor: 'img' + nextFigure++ }
  }
  return { ...state, pages, nextFigure }
}

function figures(state,page) {
  const record=state.pages[page]?.layout
  return (record?.blocks??[]).filter(b=>b.figureAnchor).map(b=>({
    anchor:b.figureAnchor, page:Number(page), region:relativeBox(b,record), label:b.text || '插图',
  }))
}
/** 卡片的「读取方式」：读取路线一行，这次有文字识别、版面解析时各一行（引擎、本机或在线、页数、复用页数）；
 * PDF 和幻灯片另给覆盖账：读了几页、一共几页，没有文字层又没识别过的页数。给模型的文字不变。 */
function readUi(doc,ext,isImage,stats,state,platform) {
  const {id,encoding}=isImage?{id:'image'}:routeOf(doc,ext,platform)
  const read=[{stage:'source',route:id,...(encoding?{encoding}:{})}]
  for(const stage of ['ocr','layout']) {
    const pages=[...stats[stage].values()].reduce((n,v)=>n+v,0), reused=stats.reused[stage]
    if(pages||reused) read.push({stage,engines:[...stats[stage].keys()].filter(Boolean).map(id=>({id,cloud:CLOUD_ENGINES.has(id)})),pages,reused,...(stage==='layout'&&stats.auto?{auto:true}:{})})
  }
  if(!['pdf','slides'].includes(doc.kind)||!Number.isSafeInteger(doc.meta.pages)) return {read}
  const noText=(doc.meta.needsOcr??[]).filter(page=>!state.pages[page]?.lines && !state.pages[page]?.layout).length
  return {read,coverage:{unit:'page',read:doc.parts.length,total:doc.meta.pages,...(noText?{noText}:{})}}
}

/** 可能有公式的页（PDFKit 判出的）按上下半页放大：放大图按渲染清晰度给，比整页面图看得清。只在交图、没请求辅助时给。 */
function halfPages(doc,target,anchor,page,args) {
  if(args.images===false || !doc.meta.mathPages?.includes(page)) return []
  return [zoomStep(target,anchor+'@0,0,1,0.5'),zoomStep(target,anchor+'@0,0.5,1,0.5')]
}
/** 一页的正文加上识别补来的内容，同一份文字只给一次。版面结果的 lines 和文字块是同一份文字，有版面块时只用版面块；
 * 有文字层的页只补版面解析读出的公式、表格和插图，识别出的正文和文字层重复，不再拼进来。 */
function enriched(part,state) {
  if (!/^[ps]\d+$/.test(part.anchor)) return part.text
  const page=Number(part.anchor.slice(1)), slot=state.pages[page]
  const blocks=(slot?.layout?.blocks ?? []).filter(b=>b.type!=='figure' && (!part.text || b.type!=='text'))
  const lines=part.text || slot?.layout?.blocks?.length ? [] : slot?.lines?.lines ?? slot?.layout?.lines ?? []
  return [part.text, ...lines.map(x=>x.text), ...blocks.map(boxText),
    ...figures(state,page).map(f=>f.anchor+'（'+part.anchor+formatRegion(f.region)+'） '+f.label)].filter(Boolean).join('\n')
}
function allFigures(doc,state) {
  return [...(doc.meta.images??[]),...Object.keys(state.pages).flatMap(page=>figures(state,page))]
}
function contains(text,query) {
  const index=text.toLowerCase().indexOf(query.toLowerCase())
  return index<0 ? undefined : text.slice(Math.max(0,index-45),index+query.length+65)
}
function summary(doc,file) {
  const bytes=file.size??0
  const details=doc.kind==='pdf' ? [doc.meta.pages+' 页',doc.meta.needsOcr.length===doc.parts.length?'扫描版，没有文字层':''] :
    doc.kind==='slides' ? [doc.meta.pages+' 页'] : doc.kind==='sheets' ? [doc.meta.sheets.length+' 张表'] :
    doc.kind==='epub' ? [doc.meta.chapters+' 章'] :
    doc.kind==='subtitle' ? [formatAnchor({kind:'time',start:Math.ceil(doc.parts.reduce((n,p)=>Math.max(n,p.end),0))})] :
    [doc.meta.encoding,'约 '+doc.parts.reduce((n,p)=>n+p.text.length,0)+' 字']
  const filename=basename(file.originalPath??file.realPath)
  return '【'+labels[doc.kind]+'】'+[filename,...details,bytes>=1e6?(bytes/1e6).toFixed(1)+' MB':Math.max(1,Math.ceil(bytes/1000))+' KB'].filter(Boolean).join('｜')
}
/** 文档元数据里的标题和作者由文档自己写，放进素材，不放结果头，各最长 200 字。 */
function documentInfo(doc,file) {
  const cap=text=>text.length>200?text.slice(0,200)+'…':text
  const title=typeof doc.title==='string'?doc.title.trim():'', author=typeof doc.meta.author==='string'?doc.meta.author.trim():''
  return [title && title!==basename(file.realPath) && !['text','subtitle'].includes(doc.kind)?'文档标题：'+cap(title):'',author?'作者：'+cap(author):''].filter(Boolean)
}
/** 读取路线：编号给卡片按自己的词典显示，文字给模型。分隔文本、直接解码和字幕后面带编码。 */
const ROUTES={pdfkit:'PDF 文字层',pdfjs:'PDF 文字层（PDF.js）',keynote:'Keynote 导出 PDF 与讲者备注',numbers:'Numbers 导出工作表',libreoffice:'LibreOffice 套件转换后读取 XML',
  slides:'演示文稿 XML 与备注',delimited:'分隔文本',workbook:'工作簿 XML 与公式缓存',epub:'EPUB 阅读顺序与 XHTML',decode:'直接解码',subtitle:'字幕时间轴',word:'Word XML',textutil:'textutil'}
function routeOf(doc,ext,platform) {
  if(doc.meta.route) return {id:doc.meta.route}
  if(ext==='key') return {id:'keynote'}
  if(ext==='numbers') return {id:'numbers'}
  if(['xls','ods','ppt','odp'].includes(ext)) return {id:'libreoffice'}
  const id=({pdf:platform==='win32'?'pdfjs':'pdfkit',slides:'slides',sheets:['csv','tsv'].includes(ext)?'delimited':'workbook',epub:'epub',text:'decode',subtitle:'subtitle'})[doc.kind]
  return ['delimited','decode','subtitle'].includes(id)?{id,encoding:doc.meta.encoding}:{id}
}
function route(doc,ext,platform) {
  const {id,encoding}=routeOf(doc,ext,platform)
  return ROUTES[id]+(encoding?' '+encoding:'')
}

function documentResult(doc,file,ext,target,platform) {
  const image=doc.kind==='image'
  return {kind:'doc',title:image?'【图片】'+basename(target):summary(doc,file),
    lines:image?[]:['读取方式：'+route(doc,ext,platform),...doc.warnings],material:[],images:[],next:[]}
}

/** 文件生命周期由调用方持有。私有页面图和 Office 导出物在每次操作结束后删除。textThreadBytes 是改用解析线程的文本大小，解析线程自己传 Infinity。 */
export function createDocs({config,sharp,loadSharp=async()=>sharp,run=runProcess,tmpDir=tmpdir(),io,ocr,cache,entry,platform=process.platform,windowsTempRoot,textThreadBytes=TEXT_THREAD_BYTES}) {
  const subagentHint=SUBAGENT_HINT[entry]
  const memory=new Map(),pending=new Map()
  const openText=createTextReader({config,cache})
  const limit=Math.min(config.maxTextChars,config.look.budget.textChars)
  const budget=config.look.budget
  async function get(key) {return cache?await cache.get(key):memory.get(key)}
  async function put(key,value) {
    if(cache) return cache.put(key,value)
    memory.set(key,value)
  }
  async function locked(key,signal,work,options) {
    if(io?.withLock) return io.withLock(key,signal,work,options)
    const previous=pending.get(key)??Promise.resolve()
    const operation=previous.then(()=>{signal?.throwIfAborted();return work(signal)})
    const tail=operation.catch(()=>{})
    pending.set(key,tail)
    try {return await operation} finally {if(pending.get(key)===tail) pending.delete(key)}
  }
  async function operation(file,args,scope,action,isImage=false) {
    const {signal}=scope
    signal?.throwIfAborted()
    const ext=extension(file)
    isImage=isImage || raster.has(ext)
    const kind=isImage?'image':names.get(ext)
    // 区域图和文档快照均有临时路径，按路径检查器确认的原文件识别截图。
    const screenshot=isImage && isScreenCapture(file.originalPath??file.realPath,io?.root??config.cache.dir)
    if(args.assist!==undefined && !['ocr','layout','cloud'].includes(args.assist)) throw bad('assist 可选 ocr、layout 或 cloud。')
    if(!kind) throw new LookError('unsupported','不支持此文档格式。')
    if(platform!=='darwin') {
      if(kind==='pdf' && platform!=='win32') throw platformError(platform,'pdf')
      if(['key','numbers','pages'].includes(ext)) throw platformError(platform,'iWork')
      if(ext==='rtf') throw platformError(platform,'rtf')
    }
    if(args.dryRun) {
      const plan=ext==='key'?'Keynote 导出 PDF 和备注':ext==='numbers'?'Numbers 导出工作表':ext==='pages'?'Pages 导出文稿':labels[kind]+' 正文与目录'
      return {kind:'plan',title:'【读取计划】'+basename(file.originalPath??file.realPath),lines:['将读取'+plan+'。'],material:[],images:[],next:[]}
    }
    const target=args.target??file.originalPath??file.realPath
    const splitChars=Math.max(100,Math.min(config.doc.textChunkChars,limit-100))
    if(kind==='text' || kind==='subtitle') {
      const parsed=await openText(file,ext,signal)
      const doc=kind==='text' ? {...parsed.doc,parts:splitLong(parsed.doc.parts,splitChars)} : parsed.doc
      const result=documentResult(doc,file,ext,target,platform)
      if(doc.meta.truncated) {
        result.partial=true
        result.next.push('要读取后面的内容，可以拆分原文件或调大 doc.maxUnzippedMB。')
      }
      const hash=cacheKey(parsed.key,'text-markdown',{name:basename(file.originalPath??file.realPath),splitChars})
      const state=blank()
      await action({file,doc,target,args,scope,result,saved:()=>state,hash})
      signal?.throwIfAborted()
      if(result.kind==='doc') result.ui={...result.ui,...readUi(doc,ext,false,{ocr:new Map(),layout:new Map(),reused:{ocr:0,layout:0}},state,platform)}
      return bounded(result,limit)
    }
    await mkdir(tmpDir,{recursive:true,mode:0o700})
    const dir=await mkdtemp(join(tmpDir,'look-doc-'))
    const office=createOffice({config,run,tmpDir:dir,platform,windowsTempRoot})
    try {
      const hash=await contentIdentity(file,signal)
      const usesRecognition=pageKinds.has(kind)
      const {provider}=config.ocr.cloud
      const resolvedCloud=usesRecognition?await ocr?.cloudTarget?.():undefined
      const {model,baseURL:endpoint}=resolvedCloud??config.ocr.cloud[provider]
      const cloud={provider,model,endpoint}
      const profile={local:config.ocr.local,layout:config.ocr.layout??null,cloud,
        layoutEngines:ocr?.layoutEngines??null,renderDpi:config.doc.renderDpi}
      const key=cacheKey(hash,'doc-recognition-v2',profile)
      const pdf=createPdf({config,run,tmpDir:dir,store:{get,put},platform,office})
      const readers={pdf,slides:createSlides({config,office,pdf}),sheets:createSheets({config,office}),epub:createEpub({config}),word:createWord({config,run,office,platform})}
      const reader=readers[kind],options={signal}
      const doc=isImage?{kind,meta:{pages:1},parts:[],outline:[],warnings:[]}:await reader.open(file,kind==='sheets'&&action===fetch?{...options,preview:false}:options)
      // 续段要放得进一次放大的字数上限（留出位置和标题那一行）。
      if(['word','epub'].includes(doc.kind)) doc.parts=splitLong(doc.parts,splitChars)
      const readState=async()=>reconcileFigures(await get(key)??blank(),doc.meta.images)
      const current={state:usesRecognition?await readState():blank()}
      // 本次调用用到的识别结果：开始时读到的，加上自己识别或复用的。汇总里每页只存一种语言，识别期间可能被另一次调用换成别的语言，本次仍用自己的这一份。
      const own={...current.state.pages}
      const setState=latest=>{
        const pages={...latest.pages}
        for(const page of Object.keys(own)) pages[page]={...pages[page],...own[page]}
        current.state={...latest,pages}
      }
      const keep=(page,slot,record)=>{
        own[page]={...own[page],[slot]:record}
        setState(current.state)
        return record
      }
      const result=documentResult(doc,file,ext,target,platform)
      // 卡片「读取方式」用：这次文字识别和版面解析各用了哪些引擎、几页，复用了几页、估算花了多少；
      // 识别过程里的说明（没装、请求失败、改用云端这类）还没有结构化，照原样另放一份给卡片的「说明」。
      const stats={ocr:new Map(),layout:new Map(),reused:{ocr:0,layout:0},auto:false,yuan:0,notes:[]}
      const note=(...lines)=>{result.lines.push(...lines);stats.notes.push(...lines)}
      const paid=record=>{for(const receipt of record.receipts??[]) if(Number.isFinite(receipt.estimatedYuan)) stats.yuan+=receipt.estimatedYuan}
      const counted=(record,mode)=>{const bucket=(record.kind??mode)==='layout'?'layout':'ocr';stats[bucket].set(record.engine??'',(stats[bucket].get(record.engine??'')??0)+1)}
      const optionsImage={sharp,loadSharp,image:config.look.image}
      const rendered=new Map()
      let loadedSourceImage
      async function sourceImage() {
        return loadedSourceImage ??= await loadImage(file,{sharp,loadSharp,run,tmpDir:dir,image:config.look.image})
      }
      async function pageImage(page) {
        if(!rendered.has(page)) {
          if(isImage) {
            const sharp=await loadSharp()
            const loaded=await sourceImage()
            const path=join(dir,'image.png')
            await sharp(loaded.bytes,{limitInputPixels:config.look.image.maxInputPixels}).rotate().flatten({background:'white'}).png().toFile(path)
            rendered.set(page,path)
          } else rendered.set(page,await reader.renderPage(file,page,options))
        }
        signal?.throwIfAborted()
        return rendered.get(page)
      }
      const saved=()=>current.state
      /** 改写整份文档的识别状态。只在读改写时占用文档的锁，识别期间其他页可以同时进行。 */
      const updateState=(active,change)=>locked(cacheKey(hash,'doc-ocr-update',{}),active,async()=>{
        const next=change(await readState())
        await put(key,next)
        setState(next)
      })
      async function recognize(page,mode,imagePath,remainingPages=1,batch={done:1,total:1}) {
        const language=args.language??'auto'
        // 几页同时识别时，说明先按页分开收集，最后按页码顺序写进结果。
        const out=batch.out??{lines:result.lines,notes:stats.notes}
        const tell=(...lines)=>{out.lines.push(...lines);out.notes.push(...lines)}
        // 要求用云端模型时，只复用云端模型读过的结果，本机读的不算。
        const cloud=mode==='layout' && args.assist==='cloud'
        const reusable=record=>record?.lang===language && (!cloud || CLOUD_ENGINES.has(record.engine))
        const stage=mode==='layout'?'layout':'ocr'
        const reuse=()=>{out.lines.push('复用第 '+page+' 页已识别的内容。');stats.reused[stage]++}
        const prev=current.state.pages[page]?.[mode]
        if(reusable(prev)) {reuse();return keep(page,mode,prev)}
        if(!ocr) {tell('文字识别不可用，可查看原图。');result.partial=true;return}
        const pageKey=cacheKey(key,'page',{page,mode,language,...(cloud?{cloud:true}:{})})
        // 同一页的同一种识别只做一次，后到的调用等它完成后复用结果。
        return locked(cacheKey(pageKey,'doc-ocr-page',{}),signal,async lockSignal=>{
          const active=lockSignal??signal
          active?.throwIfAborted()
          const latest=await readState()
          setState(latest)
          const old=latest.pages[page]?.[mode]
          if(reusable(old)) {reuse();return keep(page,mode,old)}
          // 插图编号属于本次文档汇总。单页缓存即使带旧编号，也要按当前占用情况重新分配。
          async function mergePage(value,slot) {
            await updateState(active,latest=>{
              const next={...latest,pages:{...latest.pages}}
              if(slot==='layout') {
                const ids=figures(latest,page).map(f=>f.anchor)
                let index=0
                const blocks=value.blocks.map(block=>block.type==='figure'&&relativeBox(block,value)?
                  {...block,figureAnchor:ids[index++]??'img'+next.nextFigure++}:block)
                value={...value,blocks}
              }
              next.pages[page]={...latest.pages[page],[slot]:value}
              return next
            })
            return keep(page,slot,value)
          }
          const cached=await get(pageKey)
          if(reusable(cached)) {
            reuse()
            return mergePage(cached,mode)
          }
          async function failedSearchPage() {
            if (!batch.search) return
            const id=JSON.stringify([language,page])
            await updateState(active,latest=>({...latest,searchFailures:{...latest.searchFailures,[id]:(latest.searchFailures?.[id]??0)+1}}))
          }
          // 进度按这一批的第几页算，识别进程自己的进度事件也带上这两个数。
          const report=event=>scope.progress?.({...event,done:batch.done,total:batch.total,page})
          report({stage:'ocr'})
          let record
          try {
            await batch.prefetch?.(active)
            record=await ocr.readPage(imagePath??await pageImage(page),{kind:mode,cloud,screenshot,expectedTarget:resolvedCloud,page,pages:doc.meta.pages??1,remainingPages,lang:language,
              signal:active,progress:report,firstFigure:current.state.nextFigure})
          } catch(error) {
            active?.throwIfAborted()
            await failedSearchPage()
            tell('第 '+page+' 页识别未完成：'+error.message);result.partial=true
            return
          }
          active?.throwIfAborted()
          out.lines.push(...(record.notes??[]))
          out.notes.push(...(record.notes??[]).filter(line=>!line.startsWith('复用本页')));paid(record)
          if(record.reused) stats.reused[stage]++
          else if(record.engine||record.lines?.length||record.blocks?.length) counted(record,mode)
          const degraded=record.complete===false || record.degraded===true
          if(degraded) result.partial=true
          if((degraded && !record.linesComplete) ||
            (record.complete!==true && !record.engine && !record.model && !record.blocks?.length && !record.lines?.length)) {
            await failedSearchPage()
            return record
          }
          const storedMode=degraded || (mode==='layout' && !record.blocks?.length && record.lines?.length) ? 'lines' : mode
          const engine=[record.engine,record.model].filter(Boolean).join(' / ')
          if(engine) out.lines.push('第 '+page+' 页识别：'+engine)
          const value={engine:record.engine,model:record.model,width:record.width,height:record.height,
            lines:record.lines??[],blocks:record.blocks??[],lang:language}
          const merged=await mergePage(value,storedMode)
          const requestedResult=storedMode===mode && (!cloud || CLOUD_ENGINES.has(record.engine))
          await put(requestedResult ? pageKey : cacheKey(key,'page',{page,mode:storedMode,language}),value)
          // 仅本次调用需要知道已尝试的提供方，不把失败或费用回执写入页面缓存。
          return {...merged,attemptedProvider:record.attemptedProvider,receipts:record.receipts}
        },{waitMs:config.cache.lockSeconds*1000})
      }
      /** 查找时识别多页。进度按已完成的页数算，说明按页码顺序写。 */
      async function recognizePages(pages,prefetch) {
        const outs=pages.map(()=>({lines:[],notes:[]}))
        let finished=0
        await mapSettled(pages,FIND_PAGES_AT_ONCE,async(page,i)=>{
          await recognize(page,'lines',undefined,pages.length-i,{get done(){return finished+1},total:pages.length,prefetch,search:true,out:outs[i]})
          finished++
        })
        for(const out of outs) {result.lines.push(...out.lines);stats.notes.push(...out.notes)}
      }
      // 会话模型看不了图时，单页查看里要看图才读得准的页（图片、没有文字层的页、可能有公式的页）自动做版面解析。
      function assistFor(page) {
        if(args.assist!==undefined || args.images!==false) return args.assist
        return isImage || doc.meta.needsOcr?.includes(page) || doc.meta.mathPages?.includes(page) ? 'layout' : undefined
      }
      // 版面解析之后的「下一步」：本机任何引擎读的（版面引擎，或版面解析没有结果时退回的文字行识别）可以换云端模型再读一遍，最后一步是派换了模型的子智能体重读；卡片按 ui.subagent 用自己的词典说明。
      function layoutNext(record,at) {
        const attempted=args.assist==='cloud' || record.attemptedProvider===provider || record.receipts?.some(r=>r.provider===provider)
        const cloudAllowed=!screenshot && !attempted && !config.offlineOnly && config.ocr.layout.runLocation!=='local'
        if(record.engine && !CLOUD_ENGINES.has(record.engine) && cloudAllowed) result.next.push(assistStep(target,at,'cloud'))
        result.next.push(subagentHint(zoomStep(target,at)))
        result.ui={...result.ui,subagent:true}
      }
      async function assistance(page, prefix, area, at) {
        const assist=assistFor(page)
        if(!assist) return
        if(!args.assist) {result.lines.push('当前会话模型不支持图片输入，已自动进行版面解析。');stats.auto=true}
        const mode=assist==='ocr'?'lines':'layout', cloud=assist==='cloud'
        let record
        if(area) {
          if(!ocr) {note('文字识别不可用，可查看原图。');result.partial=true;return}
          const sharp=await loadSharp()
          const source=await pageImage(page), pipeline=sharp(source,{limitInputPixels:config.look.image.maxInputPixels})
          const {width,height}=await pipeline.metadata()
          const left=Math.min(width-1,Math.floor(area.x*width)),top=Math.min(height-1,Math.floor(area.y*height))
          const right=Math.max(left+1,Math.min(width,Math.ceil((area.x+area.w)*width)))
          const bottom=Math.max(top+1,Math.min(height,Math.ceil((area.y+area.h)*height)))
          const path=join(dir,'selected.png')
          await pipeline.extract({left,top,width:right-left,height:bottom-top}).png().toFile(path)
          try {record=await ocr.readPage(path,{kind:mode,cloud,screenshot,expectedTarget:resolvedCloud,page,pages:1,remainingPages:1,lang:args.language??'auto',signal,progress:scope.progress})}
          catch(error) {signal?.throwIfAborted();note('选区识别未完成：'+error.message);result.partial=true;return}
          result.lines.push(...(record.notes??[]))
          stats.notes.push(...(record.notes??[]).filter(line=>!line.startsWith('复用本页')));paid(record)
          if(record.reused) stats.reused[mode==='layout'?'layout':'ocr']++
          else if(record.engine||record.lines?.length||record.blocks?.length) counted(record,mode)
          if(record.complete===false) result.partial=true
        } else record=await recognize(page,mode)
        if(!record) return
        const items=mode==='layout' && record.blocks?.length ? record.blocks : record.lines??[]
        for(const item of items) {
          const box=relativeBox(item,record,Boolean(area))
          if(area && !box) continue
          const mapped=box && area ? {x:area.x+box.x*area.w,y:area.y+box.y*area.h,w:box.w*area.w,h:box.h*area.h} : box
          const location=prefix+(mapped?formatRegion(mapped):'')
          const label=item.figureAnchor ? item.figureAnchor+'（'+location+'）' : location
          const text=boxText(item)
          if(text || item.figureAnchor) result.material.push(label+' '+text)
          if(item.figureAnchor) result.next.push(zoomStep(target,item.figureAnchor))
        }
        if(mode==='layout') layoutNext(record,at)
      }
      async function picture(input,anchor,area,label) {
        const bytes=Buffer.isBuffer(input)?input:await readFile(input,options)
        const sharp=await loadSharp()
        const meta=await sharp(bytes,{limitInputPixels:config.look.image.maxInputPixels}).metadata()
        const image=await region({bytes,meta},area??{x:0,y:0,w:1,h:1},optionsImage)
        return {...image,anchor,label}
      }
      async function visual(action) {
        if(args.images===false) return
        // 页面图是文字之外的补充：渲染失败、超时、转换器出错或图片解不开，都只少这张图，文字照常返回。
        try {await action()} catch(error) {
          signal?.throwIfAborted()
          result.lines.push('未提供页面图：'+error.message);result.partial=true
        }
      }
      async function pageGrid(pages,prefix) {
        await visual(async()=>{
          const sharp=await loadSharp()
          const cell=config.frames.gridCell, labelHeight=config.frames.labelHeight
          const cols=Math.min(3,pages.length), rows=Math.ceil(pages.length/cols), layers=[]
          const gridWidth=cell*cols,gridHeight=cell*rows
          if(!isImage) await reader?.prefetch?.(file,pages,options)
          for(const [i,page] of pages.entries()) {
            const left=i%cols*cell,top=Math.floor(i/cols)*cell
            // 单元缩略图传 raw 像素给 composite，避免先逐格压成 PNG 再立刻解码。
            const {data,info}=await sharp(await pageImage(page),{limitInputPixels:config.look.image.maxInputPixels})
              .resize(cell,cell-labelHeight,{fit:'contain',background:'white'}).flatten({background:'white'}).removeAlpha().raw().toBuffer({resolveWithObject:true})
            layers.push({input:data,raw:{width:info.width,height:info.height,channels:info.channels},left,top})
            const label=Buffer.from('<svg width="'+cell+'" height="'+labelHeight+'"><text x="5" y="'+Math.floor(labelHeight*.75)+'" font-family="sans-serif" font-size="'+config.frames.labelFontSize+'">'+prefix+page+'</text></svg>')
            layers.push({input:label,left,top:top+cell-labelHeight})
          }
          const names=pages.map(p=>prefix+p), label='页面缩略图 '+names.join('、')
          const composite=sharp({create:{width:gridWidth,height:gridHeight,channels:3,background:'#eeeeee'}}).composite(layers)
          // 合成后统一按区域图片的放大倍数、长边和像素预算输出。
          const bytes=await composite.png({compressionLevel:1}).toBuffer()
          result.images.push(await picture(bytes,names[0],undefined,label))
        })
      }
      const ctx={file,doc,reader,dir,key,hash,target,args,scope,result,pageImage,pageGrid,picture,visual,saved,recognize,recognizePages,assistance,assistFor,options}
      await action(ctx)
      signal?.throwIfAborted()
      if(result.kind==='doc') result.ui={...result.ui,...readUi(doc,ext,isImage,stats,current.state,platform),
        ...(stats.notes.length?{notes:[...new Set(stats.notes)]}:{}),...(stats.yuan>0?{cost:{yuan:stats.yuan}}:{})}
      return bounded(result,limit)
    } finally {try {await office.close()} finally {await rm(dir,{recursive:true,force:true})}}
  }

  async function look(c) {
    const {doc,result,args,target,pageGrid,saved}=c
    const hint=/(?:^|[^a-z0-9])[ps]\s*(\d+)(?![a-z0-9])|第\s*(\d+)\s*页/iu.exec(args.about??'')
    if(args.assist && !pageKinds.has(doc.kind)) throw bad('该文档没有可传 assist 处理的页面图。')
    if(pageKinds.has(doc.kind) && (args.assist || hint || doc.kind==='image')) {
      const page=hint?Number(hint[1]??hint[2]):1
      const max=doc.kind==='word'?config.doc.maxPages:doc.kind==='image'?1:doc.parts.length
      if(!Number.isSafeInteger(page)||page<1||page>max) throw bad('请求的页码超出本次可读取范围。')
      const prefix=doc.kind==='image'?'':(doc.kind==='slides'?'s':'p')+page
      const part=doc.parts.find(part=>part.anchor===prefix)
      result.material.push((prefix||'全图')+' '+(part?.label??''))
      const assist=c.assistFor(page)
      await c.assistance(page,prefix,undefined,prefix||'@0,0,1,1')
      if(part) result.material.push(assist?part.text:enriched(part,saved()))
      await c.visual(async()=>result.images.push(await c.picture(await c.pageImage(page),prefix||'@0,0,1,1',undefined,prefix||'全图')))
      if(page<max && doc.kind!=='word') result.next.push('look(target='+quote(target)+', about='+quote((doc.kind==='slides'?'s':'p')+(page+1))+')')
      if(prefix) result.next.push(zoomStep(target,prefix))
      if(!assist) result.next.push(...halfPages(doc,target,prefix,page,args))
      return
    }
    result.material.push(...documentInfo(doc,c.file))
    const outlineBudget=Math.floor(limit/3)
    let outline='目录'
    for(const [index,item] of doc.outline.entries()) {
      const entry='\n'+item.anchor+' '+item.label
      if(outline.length+entry.length>outlineBudget) {
        result.partial=true
        result.lines.push('概览文字中的目录还有 '+(doc.outline.length-index)+' 条未列出。')
        break
      }
      outline+=entry
    }
    result.material.push(outline)
    const figureRows=allFigures(doc,saved()).map(f=>({anchor:f.anchor,where:f.page?(doc.kind==='slides'?'s':'p')+f.page+formatRegion(f.region):f.section,label:f.label??''}))
    for(const f of figureRows) result.material.push(f.anchor+' '+f.where+' '+f.label)
    result.ui={toc:doc.outline.map(({anchor,label})=>({anchor,label})),...(figureRows.length?{figures:figureRows}:{})}
    const excerpt=Math.max(48,Math.floor(limit/Math.max(2,Math.min(doc.parts.length,8))))
    let used=result.material.join('\n').length, nextPart
    for(const part of doc.parts) {
      const header=part.anchor+' '+part.label+'\n', room=limit-used-header.length-1
      if(room<=0) {nextPart=part.anchor;result.partial=true;break}
      const txt=enriched(part,saved()),cut=txt.slice(0,Math.min(room,excerpt)).replace(/[\uD800-\uDBFF]$/,'')
      if(cut.length<txt.length) result.partial=true
      result.material.push(header+cut)
      used+=1+header.length+cut.length
    }
    if(result.partial) result.lines.push('概览仅显示目录和正文节选。')
    if(nextPart) result.next.push(zoomStep(target,nextPart))
    const paged=['pdf','slides'].includes(doc.kind), prefix=doc.kind==='slides'?'s':'p'
    let shown=0
    if(paged && args.images===false) result.lines.push('本次仅返回文字，页面图可在支持图片的调用中查看。'+(doc.meta.needsOcr?.length||doc.meta.mathPages?.length?'用 look_zoom 查看单页时，没有文字层或可能包含公式的页会自动进行版面解析。':''))
    if(paged && args.images!==false && doc.parts.length) {
      const pages=doc.parts.slice(0,Math.min(budget.lookImages,config.frames.briefGrids)*9).map((_,i)=>i+1)
      if(doc.kind==='pdf' && pages.length>9) await c.reader.prefetch(c.file,pages,c.options)
      for(let i=0;i<pages.length;i+=9) {await pageGrid(pages.slice(i,i+9),prefix);shown=i+Math.min(9,pages.length-i)}
    }
    const at=paged?prefix+(shown && shown<doc.parts.length?shown+1:1):doc.parts[0]?.anchor
    if(at && !result.next.includes(zoomStep(target,at))) result.next.push(zoomStep(target,at))
    result.next.push('look_find(target='+quote(target)+', query="关键词")')
  }

  async function zoom(c,anchor) {
    const {doc,result,target,args,reader,file,options}=c, at=formatAnchor(anchor)
    result.detail='original'
    if(doc.kind==='image' && anchor.kind==='whole') {
      result.material.push(at)
      if(!c.assistFor(1) && anchor.region) result.material.push(...croppedMaterial(c.saved().pages[1],'',anchor.region))
      await c.assistance(1,'',anchor.region,at)
      await c.visual(async()=>result.images.push(await c.picture(await c.pageImage(1),at,anchor.region,'所选区域')))
      return
    }
    if(args.assist && !['image','page','slide'].includes(anchor.kind)) throw bad('此位置没有可传 assist 处理的页面图或选区。')
    if(anchor.kind==='image') {
      const image=allFigures(doc,c.saved()).find(f=>f.anchor===at.split('@')[0])
      if(!image) throw bad('没有这个插图编号；可以先直接查看对应页，需要插图位置时传 assist="layout"。')
      if(image.page) {
        const base=image.region, inner=anchor.region
        const area=inner?{x:base.x+inner.x*base.w,y:base.y+inner.y*base.h,w:inner.w*base.w,h:inner.h*base.h}:base
        const prefix=doc.kind==='image'?'':(doc.kind==='slides'?'s':'p')+image.page
        if(!c.assistFor(image.page)) result.material.push(...croppedMaterial(c.saved().pages[image.page],prefix,area))
        await c.assistance(image.page,prefix,area,at)
        await c.visual(async()=>result.images.push(await c.picture(await c.pageImage(image.page),at,area,inner?at:image.label)))
      } else {
        if(args.assist) throw bad('嵌入资源可以直接查看；需要识别时，对所在页传 assist。')
        await c.visual(async()=>{
          const bytes=doc.kind==='word'?await reader.readImage(file,image,options):await reader.readImage(file,doc,anchor.index,options)
          if(doc.kind==='word' && /^\s*(?:<\?xml|<svg|<!DOCTYPE)/i.test(bytes.toString('utf8',0,150))) throw new LookError('unsupported','矢量插图请查看文档的页面图。')
          result.images.push(await c.picture(bytes,at,anchor.region,anchor.region?at:image.label??image.anchor))
        })
      }
      result.material.push(anchor.region?at:image.anchor+' '+(image.label??'插图'));return
    }
    if(anchor.kind==='page'||anchor.kind==='slide') {
      const slides=anchor.kind==='slide'
      if(slides?doc.kind!=='slides':!['pdf','word'].includes(doc.kind)) throw bad('该文档不支持这种位置格式，请使用概览中列出的位置')
      const start=slides?anchor.index:anchor.start,end=slides?start:anchor.end??start
      const max=doc.kind==='word'?config.doc.maxPages:doc.parts.length
      if(start>max||end>max) throw bad('页码超出本次可读取的范围'+(doc.kind==='pdf'&&doc.meta.pages>max?'：只读取了前 '+max+' 页，查看后面的页需调大 doc.maxPages。':'。'))
      const cap=Math.min(end,start+budget.zoomImages*9-1), pages=Array.from({length:cap-start+1},(_,i)=>start+i)
      const prefix=slides?'s':'p'
      const step=end>cap?zoomStep(target,prefix+(cap+1)+(end>cap+1?'-'+end:'')):undefined
      if(step) {result.partial=true;result.next.push(step)}
      result.resume={target,prefix,first:start,end,step}
      if(anchor.region && pages.length>1) throw bad('选择区域时请给出单个页码。')
      const assist=args.assist ?? (pages.length===1 ? c.assistFor(start) : undefined)
      if(assist) {
        if(end!==start) result.lines.push('本次识别只处理所选范围的第一页 '+prefix+start+'。')
        await c.assistance(start,prefix+start,anchor.region,end!==start?prefix+start:at)
      }
      if(anchor.region) {
        result.material.push(at)
        if(!assist) result.material.push(...croppedMaterial(c.saved().pages[start],prefix+start,anchor.region))
      } else for(const p of pages) {
        const part=doc.parts.find(part=>part.anchor===prefix+p)
        if(part) result.material.push(part.anchor+' '+part.label+'\n'+(assist&&p===start?part.text:enriched(part,c.saved())))
      }
      if(pages.length===1) await c.visual(async()=>result.images.push(await c.picture(await c.pageImage(start),at,anchor.region,prefix+start)))
      else if(args.images!==false) {
        if(pages.length>9) await reader?.prefetch?.(file,pages,options)
        for(let i=0;i<pages.length;i+=9) await c.pageGrid(pages.slice(i,i+9),prefix)
      }
      if(pages.length===1 && !assist && !anchor.region) result.next.push(...halfPages(doc,target,prefix+start,start,args))
      return
    }
    if(anchor.kind==='cells' && doc.kind==='sheets') {
      const delimited=['.csv','.tsv'].includes(extname(file.originalPath??file.realPath).toLowerCase())
      if(anchor.region && (delimited || args.images===false)) {
        throw bad('该范围没有可裁剪的页面图。请使用 '+zoomStep(target,anchor.sheet+'!'+anchor.range)+' 查看单元格。')
      }
      const range=sheetRange(doc,anchor.sheet,anchor.range)
      result.material.push(anchor.region?at:range.anchor+'\n'+range.text)
      if(range.remaining.length) {result.partial=true;result.next.push(...range.remaining.map(k=>zoomStep(target,k)))}
      if(!delimited) await c.visual(async()=>{
        const path=await reader.renderRange(file,anchor.sheet,range.anchor.slice(range.anchor.lastIndexOf('!')+1),options)
        result.images.push(await c.picture(path,range.anchor,anchor.region,'工作表范围'))
      })
      return
    }
    if(anchor.region) throw bad('该位置没有可裁剪的页面图。')
    let parts=[]
    if(anchor.kind==='section') {
      parts=doc.parts.filter(part=>part.anchor===at)
      const [part]=parts
      if(part?.chunk<part?.chunks) result.next.push(zoomStep(target,part.anchor.replace(/#\d+$/,'')+'#'+(part.chunk+1)))
    }
    else if(anchor.kind==='time' && doc.kind==='subtitle') {
      parts=doc.parts.filter(part=>inTime(part,anchor))
    }
    if(!parts.length) throw bad('该文档中没有对应位置。')
    result.material.push(...parts.map(p=>p.anchor+' '+p.label+'\n'+p.text))
  }

  function inTime(part,at) {
    return part.end>at.start && (at.end===undefined ? part.start<=at.start : part.start<at.end)
  }

  function* documentHits(c,query) {
    const subtitle=c.doc.kind==='subtitle'
    const at=subtitle && /^\s*\d+\s*:[\d:\s–—~-]+$/u.test(query.normalize('NFKC')) ? parseAnchor(query) : undefined
    const pattern=new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu')
    for(const [index,part] of c.doc.parts.entries()) {
      if(at) {
        if(inTime(part,at)) yield {anchor:part.anchor,text:part.text}
        continue
      }
      const body=subtitle ? part.text : part.label+'\n'+part.text
      // 只延伸人为拆开的同一行。匹配起点属于下一段的留到下一段报告。
      let searchable=body
      for(let i=index;c.doc.parts[i]?.continues && c.doc.parts[i+1] && searchable.length-body.length<query.length-1;i++) {
        searchable+=c.doc.parts[i+1].text.slice(0,query.length-1)
      }
      let occurrence=0
      for(const match of searchable.matchAll(pattern)) {
        const start=match.index
        if(start>=body.length) break
        const snippet=searchable.slice(Math.max(0,start-45),start+match[0].length+65)
        yield {anchor:part.anchor,text:'第 '+(++occurrence)+' 处：'+snippet}
      }
      if(/^[ps]\d+$/.test(part.anchor)) yield* recognizedHits(c.saved().pages[Number(part.anchor.slice(1))],part.anchor,query)
    }
  }

  async function find(c,query) {
    if(!query?.trim()) throw bad('请输入要搜索的文字。')
    const {doc,result}=c
    result.ui={hits:{query,items:[]}}
    if(doc.kind==='pdf') {
      const language=c.args.language??'auto'
      const needsOcr=p=>{
        const slot=c.saved().pages[p]
        return slot?.lines?.lang!==language && !(slot?.layout?.lang===language && slot.layout.lines?.length)
      }
      const failures=p=>c.saved().searchFailures?.[JSON.stringify([language,p])]??0
      const todo=doc.meta.needsOcr.filter(needsOcr)
      const requested=todo.filter(p=>failures(p)<2).sort((a,b)=>failures(a)-failures(b)).slice(0,config.ocr.maxPagesPerCall)
      let rendering
      const prefetch=platform==='win32' && requested.length>1 ? signal=>rendering??=c.reader.prefetch(c.file,requested.filter(needsOcr),{signal}) : undefined
      await c.recognizePages(requested,prefetch)
      const remaining=todo.filter(needsOcr)
      const failed=remaining.filter(p=>failures(p)>0).length
      if(failed) {result.partial=true;result.lines.push(failed+' 页识别失败。可用 look_zoom 指定页面重新识别。')}
      if(remaining.some(p=>failures(p)<2)) {
        result.partial=true
        if(remaining.length>failed) result.lines.push('尚有 '+(remaining.length-failed)+' 页待识别。')
        const lang=c.args.language===undefined?'':', language='+quote(language)
        result.next.push('再次调用 look_find(target='+quote(c.target)+', query='+quote(query)+lang+') 继续识别。')
      }
    }
    let omitted=false
    const hits=doc.kind==='sheets' ? findCells(doc,query,{limit:MAX_FIND_HITS+1}) : documentHits(c,query)
    for(const hit of hits) {
      if(result.ui.hits.items.length===MAX_FIND_HITS) {omitted=true;break}
      addHit(result,hit.anchor,hit.text)
    }
    if(result.ui.hits.items.length===MAX_FIND_HITS) {
      result.lines.push('已达到 '+MAX_FIND_HITS+' 处命中上限。'+(omitted?'还有命中未列出。':''))
      if(omitted) result.partial=true
    }
    if(!result.material.length) result.lines.push('已读取的内容中未找到这段文字。')
  }

  /** 一处命中：素材里写「位置 片段」给模型，卡片另记一份。 */
  function addHit(result,anchor,text) {
    result.material.push(anchor+' '+text)
    result.ui?.hits.items.push({anchor,text})
  }

  function* recognizedHits(slot,prefix,query) {
    const seen=new Set()
    for(const record of [slot?.lines,slot?.layout]) {
      if(!record) continue
      for(const item of [...(record.lines??[]),...(record.blocks??[])]) {
        const hit=contains(boxText(item),query)
        if(!hit) continue
        const box=relativeBox(item,record), anchor=prefix+(box?formatRegion(box):'')
        const text=anchor+' '+hit
        if(!seen.has(text)){seen.add(text);yield {anchor:anchor||'@0,0,1,1',text:hit,unlocated:!anchor}}
      }
    }
  }

  async function fetch(c) {
    const {doc,result,file,args}=c
    const title=basename(file.originalPath??file.realPath)
    let bytes
    if(doc.kind==='sheets') bytes=workbookMarkdown(doc,title,config.doc.maxUnzippedMB)
    else {
      const paragraphs=doc.parts.map(part=>{
        const text=enriched(part,c.saved())||(doc.kind==='pdf'?'此页尚无已识别文字。':'')
        return '## '+part.anchor+' '+part.label+'\n\n'+text
      })
      bytes=Buffer.from(['# '+title,...doc.warnings,...paragraphs].join('\n\n')+'\n')
    }
    let destination=args.saveTo
    c.scope.signal?.throwIfAborted()
    const cached=!destination
    if(destination) await exclusiveFiles([[destination,bytes]],args.guardWrite,c.scope.signal)
    else destination=await io.saveArtifact(c.hash,'document.md',bytes)
    result.lines.push('Markdown 已保存到 '+destination)
    result.ui={files:[{path:destination,role:'markdown',cached,bytes:bytes.length}]}
    result.material.push(...doc.outline.slice(0,8).map(p=>p.anchor+' '+p.label))
  }

  /** 大文本的查看和查找整项交给解析线程，只取回结果。线程里保留最近一份正文，不再写入缓存。 */
  function read(method,file,parameters,args,scope,action) {
    if(!isTextFile(file) || !(file.size>=textThreadBytes) || args.dryRun) return operation(file,args,scope,action)
    return parse('text',{settings:{config,entry,platform},method,file,parameters,args},scope)
  }

  return {
    look:(file,args={},scope={})=>read('look',file,[],args,scope,look),
    zoom:(file,anchor,args={},scope={})=>read('zoom',file,[anchor],args,scope,c=>zoom(c,anchor)),
    find:(file,query,args={},scope={})=>read('find',file,[query],args,scope,c=>find(c,query)),
    fetch:(file,args={},scope={})=>operation(file,args,scope,fetch),
    imageFind:(file,query,args={},scope={})=>operation(file,args,scope,async c=>{
      if(!query?.trim()) throw bad('请输入要搜索的文字。')
      c.result.ui={hits:{query,items:[]}}
      await c.recognize(1,'lines')
      let unlocated=false
      for(const hit of recognizedHits(c.saved().pages[1],'',query)) {
        addHit(c.result,hit.anchor,hit.text)
        unlocated ||= hit.unlocated
      }
      if(unlocated) c.result.lines.push('识别结果未提供部分文字的精确位置，已标为全图。')
      if(!c.result.material.length) c.result.lines.push('未在已识别文字中找到这段文字。')
    },true),
  }
}
