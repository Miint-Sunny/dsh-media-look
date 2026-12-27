/** Word 段落和表格按逻辑节定位，只有版式渲染才使用页号。XML 在解析线程里读取。 */
import { basename, extname } from 'node:path'
import { stat } from 'node:fs/promises'
import { runProcess } from '../../process.js'
import { LookError } from '../errors.js'
import { parse } from '../parse-pool.js'
import { readOfficeText } from './office.js'
import { readText } from './text.js'
import { openZip, resolveZipTarget } from './zip.js'
import { attr, children, element, elements, localName, relationships } from './xml.js'

const main='word/document.xml'
const source=file=>typeof file==='string'?file:file.realPath||file.path
const styleLevel=name=>/^title$/i.test(name??'')?1:Number(/^heading\s*([1-9])$/i.exec(name??'')?.[1])
function headingLevel(id,styles) {
  const seen=new Set()
  while(id&&!seen.has(id)){
    seen.add(id)
    const style=styles.get(id),value=attr(element(style,'outlineLvl'),'val')
    const builtIn=styleLevel(id)||styleLevel(attr(element(style,'name'),'val'))
    if(builtIn) return builtIn
    if(value!=null && /^[0-8]$/.test(value)) return Number(value)+1
    id=attr(element(style,'basedOn'),'val')
  }
}
// 内容控件和自定义 XML 只是外壳，正文、表格行和格子都可能在里面。
const wrappers=new Set(['sdt','sdtContent','customXml'])
function* blocks(node,names) {
  for(const child of children(node)) {
    const name=localName(child)
    if(names.includes(name)) yield child
    else if(wrappers.has(name)) yield* blocks(child,names)
  }
}
/** 段落文字。mc:AlternateContent 只取 Choice，Fallback 是同一段字的旧格式；段落和字符属性里的制表位定义不算字。 */
function paragraph(p) {
  let text=''
  const walk=node=>{
    for(const child of children(node)) switch(localName(child)) {
      case 'Fallback': case 'pPr': case 'rPr': break
      case 't': text+=child.textContent; break
      case 'tab': text+='\t'; break
      case 'br': case 'cr': text+='\n'; break
      default: walk(child)
    }
  }
  walk(p)
  return text
}
const span=(node,props,name)=>Math.min(64,Math.max(0,Number(attr(element(children(node,props)[0],name),'val'))||0))
function cellText(cell) {
  return [...blocks(cell,['p','tbl'])].map(child=>localName(child)==='p'?paragraph(child):
    [...blocks(child,['tr'])].map(row=>[...blocks(row,['tc'])].map(cellText).join(' ')).join(' '))
    .join('<br>').replace(/\|/g,'\\|').replace(/\n/g,'<br>')
}
/** 表格按网格列排：gridBefore 补前面的空格子，gridSpan 跨几列就补几格，合并单元格后面的值不错位。 */
function table(node) {
  const rows=[...blocks(node,['tr'])].map(row=>[...Array(span(row,'trPr','gridBefore')).fill(''),
    ...[...blocks(row,['tc'])].flatMap(cell=>[cellText(cell),...Array(Math.max(0,span(cell,'tcPr','gridSpan')-1)).fill('')])])
  if(!rows.length) return ''
  const cols=rows.reduce((n,row)=>Math.max(n,row.length),0)
  rows.splice(1,0,Array(cols).fill('---'))
  return rows.map(row=>'| '+Array.from({length:cols},(_,i)=>row[i]||'').join(' | ')+' |').join('\n')
}
/** 读取 .docx 的小节、正文和插图位置。在解析线程里运行。 */
export async function readDocx(path,title,limits) {
  const zip=await openZip(path,{limits})
  const xml=await zip.xml(main),body=element(xml,'body')
  if(!body) throw new LookError('unsupported','Word 文档缺少正文')
  const styles=new Map(),levels=new Map()
  if(zip.has('word/styles.xml')) for(const s of elements(await zip.xml('word/styles.xml'),'style')) styles.set(attr(s,'styleId'),s)
  const rels=zip.has('word/_rels/document.xml.rels')?relationships(await zip.xml('word/_rels/document.xml.rels')):new Map()
  const parts=[],images=[],warnings=[],counts=[]
  let current
  function add(label,level) {
    const depth=Math.min(level,counts.length+1)
    counts.length=depth;counts[depth-1]=(counts[depth-1]||0)+1
    current={anchor:'sec'+counts.join('.'),label,level:depth,lines:[],images:[]};parts.push(current)
  }
  for(const node of blocks(body,['p','tbl'])){
    const kind=localName(node)
    if(kind!=='p'&&kind!=='tbl') continue
    const text=kind==='p'?paragraph(node):table(node), style=kind==='p'?attr(element(node,'pStyle'),'val'):undefined
    if(style && !levels.has(style)) levels.set(style,headingLevel(style,styles))
    const level=levels.get(style)
    if(level && text.trim()) add(text.trim(),level)
    if(!current) add('正文',1)
    if(!level && text.trim()) current.lines.push(text)
    for(const blip of elements(node,'blip')){
      const ref=rels.get(attr(blip,'embed'))
      if(!ref||ref.external||!ref.type?.endsWith('/image')) continue
      const entry=resolveZipTarget(main,ref.target)
      if(!zip.has(entry)){warnings.push('文档中缺少一张引用的图片');continue}
      const image={anchor:'img'+(images.length+1),section:current.anchor,entry}
      images.push(image);current.images.push(image)
    }
  }
  const result=parts.map(({lines,...part})=>({...part,text:lines.join('\n\n')}))
  return {kind:'word',title,meta:{images,route:'word'},parts:result,outline:result.map(({anchor,label,level})=>({anchor,label,level})),warnings}
}
/** 创建 Word、RTF 和 Pages 读取器，office 由调用方创建并清理。 */
export function createWord({config,run=runProcess,office,platform=process.platform}) {
  const images=new WeakMap(), rendered=new Map()
  async function open(file,{signal}={}) {
    const original=source(file), title=basename(original),ext=extname(original).toLowerCase()
    let path=original, textOnly=ext==='.rtf', downgraded=false
    if(ext==='.odt'||ext==='.doc'){
      try {if(!office)throw new LookError('unavailable','LibreOffice 套件不可用');path=await office.convert(path,'docx',{signal})}
      catch(error){if(error.code!=='unavailable'||platform!=='darwin') throw error;textOnly=true;downgraded=error.message}
    } else if(ext==='.pages') path=await office.exportWithApp('Pages',path,'docx',{signal})
    if(textOnly){
      const stdout=await readOfficeText(original,{config,run,signal,platform})
      const doc=readText(Buffer.from(stdout),{ext:'txt',config})
      if(downgraded) doc.warnings.push(`${downgraded}，只提取了文字，没有标题层级和文中图片`)
      return {...doc,kind:'word',title,meta:{...doc.meta,images:[],route:'textutil'}}
    }
    const doc=await parse('word',{path,title,limits:config.doc},{signal})
    for(const image of doc.meta.images) images.set(image,path)
    return doc
  }
  return {open,async readImage(file,image,{signal}={}) {
    let path=typeof image==='object'?images.get(image):undefined
    if(!path) {
      const doc=await open(file,{signal})
      image=doc.meta.images.find(i=>i.anchor===(typeof image==='string'?image:image?.anchor))
      if(!image) throw new LookError('bad_anchor','Word 文档中没有该图片编号')
      path=images.get(image)
    }
    return (await openZip(path,{limits:config.doc,signal,run})).read(image.entry)
  }, async renderPage(file,page,{signal}={}) {
    if(!Number.isSafeInteger(page)||page<1) throw new LookError('bad_anchor','Word 页码必须为正整数')
    const path=source(file),info=await stat(path),key=JSON.stringify([path,info.size,info.mtimeMs,page])
    signal?.throwIfAborted()
    if(rendered.has(key)) return rendered.get(key)
    if(!office) throw new LookError('unavailable','查看 Word 页面图需要 LibreOffice 套件')
    const input=extname(path).toLowerCase()==='.pages'?await office.exportWithApp('Pages',path,'docx',{signal}):path
    const result=await office.renderImages(input,{pages:[page],signal})
    const image=result.images.find(entry=>entry.page===page)
    if(!image) throw new LookError('bad_anchor','没有该页码的渲染结果')
    rendered.set(key,image.path)
    return image.path
  }}
}
