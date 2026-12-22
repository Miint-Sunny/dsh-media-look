/** 本机逐页对比。输出与样张留在 bench 目录，云端结果只接受自制/已授权公开样张的 id。 */
import { createHash } from 'node:crypto'
import { readFile, mkdir, writeFile, rename, readdir, mkdtemp, rm } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { parseHTML } from 'linkedom'
import { createLocalOcr } from '../lib/look/ocr/local.js'
import { createLayoutCandidate, mathSpans, parseGrounding } from '../lib/look/ocr/layout.js'
import { paddleBlocks } from '../lib/look/ocr/paddle-vl.js'
import { createPaddleVlCandidate } from './ocr-bench-paddle-vl.mjs'
const root=join(homedir(),'.media-look','ocr'), paddle=join(root,'paddle-vl')
export const bench=join(root,'bench')
const vl16='PaddleOCR-VL-1.6@132c45f52c0a26ed5a6b2f6bd8e3985794cc27dd', vl18='PaddleOCR-VL-1.8@ca6cbfe01cd8f7a226fdc4d0fcfed35f81695e0f'
const v3='PP-DocLayoutV3@241f8bdfc77a7c7bee915a5057aaee58c235a8d3', v4='PP-DocLayoutV4@d77d29861881a39d6ca2585a586c34d8e0caffb1'
const stack37='paddleocr 3.7.0 paddlex 3.7.2 paddlepaddle 3.2.1 mlx-vlm 0.7.11', stack38='paddleocr 3.8.0 paddlex 3.8.0 paddlepaddle 3.2.1 mlx-vlm 0.7.11'
/** 实验目录，由 --lab 给出，见 labEngine。 */
let lab
/**
 * PaddleOCR-VL 引擎，块识别服务都用数据目录里的 vlm-venv。paths 在起进程时才求值，返回 worker 的 Python、版面模型目录和 VL 模型目录；
 * 没给 paths 时都取数据目录里装好的，VL 模型目录名是 model。options 进签名，也原样交给 createPaddleVlCandidate。
 */
function paddleEngine(dir,options,{mode='paddleocr-vl-1.6',revision=[vl16,v3,stack37].join(' '),model='PaddleOCR-VL-1.6',
  paths=()=>({python:join(paddle,'venv','bin','python'),layoutDir:join(paddle,'models','PP-DocLayoutV3'),modelDir:join(paddle,'models',model)})}={}) {
  const results=join(bench,dir)
  return {results,summary:join(results,'summary.json'),mode,options,revision,
    blocks:output=>paddleBlocks(output),
    create(group){return createPaddleVlCandidate({serverPython:join(root,'vlm-venv','bin','python'),...paths(),...this.options,serverLog:join(this.results,'server-'+group+'.log')})}}
}
const labModels=new Set(['PaddleOCR-VL-1.8','PP-DocLayoutV4'])
/**
 * 实验目录里的引擎（chore#275），需要 --lab。实验目录下 venv-370 是 ocr/paddle-vl/venv 的副本（paddleocr 3.7.0），venv-380 是另一份副本升到 paddleocr 3.8.0，
 * models/ 里是 labModels 列出的两个模型；其余模型取数据目录里已装的那份，只读。版面模型目录名取 options.layoutModel，model 是 VL 模型的目录名。
 */
function labEngine(dir,options,{venv,model,...rest}) {
  const where=name=>join(labModels.has(name)?lab:paddle,'models',name)
  return {...paddleEngine(dir,options,{...rest,paths:()=>({python:join(lab,venv,'bin','python'),modelDir:where(model),layoutDir:where(options.layoutModel)})}),needsLab:true}
}
// 日常设置：图表识别照官方默认关，服务同时解码的块数限 4，压住批处理的临时内存。
const daily={chart:false,port:8111,serverArgs:['--max-num-seqs','4']}
/** 每个引擎的逐页结果各占一个目录；签名沿用 11-03 的写法，LightOn 已有结果可以续用。 */
export const engines={
  lighton:{results:join(bench,'lighton-08b-results'),summary:join(bench,'benchmark-summary.json'),mode:'grounding',
    options:{maxTokens:3072,temperature:0.2,topP:0.9},revision:'36d8636925327c671bd8e479c517a004f7566bd9',
    blocks:output=>parseGrounding(output.text,{width:output.width,height:output.height}),
    // 进程自己退出时 stderr 的末尾只经 logger 给出，基准打印到终端。
    create(){return createLayoutCandidate({python:join(root,'vlm-venv','bin','python'),modelsDir:join(root,'models','LightOnOCR-3-0.8B'),...this.options,logger:{warn:message=>console.error(message)}})}},
  'paddle-vl':paddleEngine('paddleocr-vl-16-results',{chart:true,port:8111}),
  'paddle-vl-daily':paddleEngine('paddleocr-vl-16-daily-results',daily),
  // 现在的默认设置（feat#276）：数据目录里安装脚本装的 PaddleOCR-VL-1.8，3.7.0 流水线和 PP-DocLayoutV3，其余照日常设置。
  'paddle-vl-18-daily':paddleEngine('paddleocr-vl-18-daily-results',daily,{mode:'paddleocr-vl-1.8',revision:[vl18,v3,stack37].join(' '),model:'PaddleOCR-VL-1.8'}),
  // paddle-vl-16-lab 是 1.6 日常设置在实验目录的副本里跑，和 1.8 同场对照。
  'paddle-vl-16-lab':labEngine('paddleocr-vl-16-lab-results',{...daily,pipelineVersion:'v1.6',layoutModel:'PP-DocLayoutV3'},
    {venv:'venv-370',model:'PaddleOCR-VL-1.6'}),
  // PaddleOCR 3.8.0 的默认流水线 PaddleOCR-VL-1.8 加 PP-DocLayoutV4，其余照日常设置。
  'paddle-vl-18':labEngine('paddleocr-vl-18-results',{...daily,pipelineVersion:'v1.8',layoutModel:'PP-DocLayoutV4'},
    {mode:'paddleocr-vl-1.8',revision:[vl18,v4,stack38].join(' '),venv:'venv-380',model:'PaddleOCR-VL-1.8'}),
  // 只换模型：1.8 的权重放进现在的 3.7.0 流水线，版面仍是 PP-DocLayoutV3。
  'paddle-vl-18-v3':labEngine('paddleocr-vl-18-v3-results',{...daily,pipelineVersion:'v1.6',layoutModel:'PP-DocLayoutV3'},
    {mode:'paddleocr-vl-1.8',revision:[vl18,v3,stack37].join(' '),venv:'venv-370',model:'PaddleOCR-VL-1.8'}),
}
export const normalized=s=>Array.from(s.normalize('NFKC').replace(/^\s*#{1,6}\s+/gm,'').replace(/\s+/gu,''))
const latex=s=>s.trim().replace(/^\$+|\$+$/g,'').replace(/\\(?:left|right)\s*/g,'').replace(/\s+/g,'').replace(/([_^])\{([\w\d])\}/g,'$1$2')
export function distance(a,b,substring=false){
  let prev=Array.from({length:b.length+1},(_,i)=>substring?0:i)
  for(let i=0;i<a.length;i++) {
    const row=[i+1]
    for(let j=0;j<b.length;j++) row.push(Math.min(row[j]+1,prev[j+1]+1,prev[j]+Number(a[i]!==b[j])))
    prev=row
  }
  return substring?Math.min(...prev):prev[b.length]
}
function iou(a,b) {
  const common=Math.max(0,Math.min(a[0]+a[2],b[0]+b[2])-Math.max(a[0],b[0]))*
    Math.max(0,Math.min(a[1]+a[3],b[1]+b[3])-Math.max(a[1],b[1]))
  return common/(a[2]*a[3]+b[2]*b[3]-common) || 0
}
function pipeTables(markdown) {
  const lines=markdown.split(/\r?\n/),tables=[]
  function cells(line) {
    const parts=['']
    for(let i=0;i<line.length;i++) {
      if(line[i]==='\\' && (line[i+1]==='|' || line[i+1]==='\\')) parts[parts.length-1]+=line[++i]
      else if(line[i]==='|') parts.push('')
      else parts[parts.length-1]+=line[i]
    }
    if(parts.length===1) return []
    if(!parts[0].trim()) parts.shift()
    if(parts.length && !parts.at(-1).trim()) parts.pop()
    return parts.map(value=>value.trim().replace(/^(\*\*|__|`)([\s\S]*?)\1$/,'$2'))
  }
  for(let i=0;i+1<lines.length;i++) {
    const header=cells(lines[i]),align=cells(lines[i+1])
    if(!header.length || header.length!==align.length || !align.every(c=>/^:?-+:?$/.test(c))) continue
    const grid=[header]; i++
    while(i+1<lines.length && lines[i+1].trim()) {
      const row=cells(lines[i+1])
      if(!row.length) break
      i++;grid.push(Array.from({length:header.length},(_,index)=>row[index]||''))
    }
    tables.push(grid)
  }
  return tables
}
function tableGrids(blocks) {
  return blocks.filter(b=>b.type==='table' || (b.type==='figure' && b.markdown)).flatMap(b=>{
    const markup=String(b.markdown||b.text||'')
    const doc=parseHTML('<html><body>'+markup+'</body></html>').document
    const html=[...doc.querySelectorAll('table')].map(table=>{
      const rows=[...table.querySelectorAll('tr')],grid=rows.map(()=>[])
      for(let y=0;y<rows.length;y++) {
        let x=0
        for(const cell of rows[y].children) {
          while(grid[y][x]!==undefined) x++
          const span=k=>Math.min(1000,Math.max(1,Math.floor(Number(cell.getAttribute(k)))||1))
          const cols=span('colspan'),nRows=span('rowspan')
          for(let dy=0;dy<nRows && y+dy<rows.length;dy++)
            for(let dx=0;dx<cols;dx++) grid[y+dy][x+dx]=cell.textContent.trim()
          x+=cols
        }
      }
      return grid
    })
    return [...html,...pipeTables(markup.replace(/<table\b[\s\S]*?<\/table>/gi,''))]
  })
}
function chartMatches(grid,rule) {
  const clean=s=>normalized(String(s)).join('').toLowerCase()
  function value(s) {
    const number=clean(s).replace(/,/g,'')
    if(!/^[+−-]?\d*\.?\d+%?$/.test(number)) return NaN
    return Number(number.replace('−','-').replace('%',''))/(number.endsWith('%')?100:1)
  }
  return grid.some((row,y)=>row.some((cell,x)=>{
    if(clean(cell)!==clean(rule.value) && !(rule.normalize_numbers && Math.abs(value(cell)-value(rule.value))<1e-8)) return false
    const labels=[...row.slice(0,x),...grid.slice(0,y).map(r=>r[x])].filter(Boolean).map(clean)
    return rule.labels.every(label=>labels.some(v=>v===clean(label)))
  }))
}
function figureScore(truth,pred) {
  const pairs=truth.flatMap((a,i)=>pred.map((b,j)=>({i,j,score:iou(a,b)}))).filter(p=>p.score>=0.5).sort((a,b)=>b.score-a.score)
  const usedT=new Set(),usedP=new Set(),overlaps=[]
  for(const p of pairs) if(!usedT.has(p.i)&&!usedP.has(p.j)){usedT.add(p.i);usedP.add(p.j);overlaps.push(p.score)}
  return {matched:usedT.size,missed:truth.length-usedT.size,extra:pred.length-usedP.size,overlaps}
}
export function mathExpressions(output) {
  const formulas=[]
  for(const b of output.blocks?.length?output.blocks:[{type:'text',text:output.text||''}]) {
    if(b.type==='formula') {
      if(b.markdown) formulas.push(...mathSpans(b.markdown))
      else if(b.latex) formulas.push(...(mathSpans(b.latex).length?mathSpans(b.latex):[b.latex]))
    } else if(b.type==='text' || b.type==='table') formulas.push(...mathSpans(b.text||b.markdown||''))
  }
  return formulas
}
/** 公式编辑距离：每条真值按最接近的未匹配输出配对，未检出计完整删除；probes 为真时在全部输出里找最近的子串，输出可重复配对。 */
export function formulaEdits(truthLatex,expressions,probes=false){
  const remaining=expressions.map(latex)
  let edits=0,characters=0
  for(const raw of truthLatex){
    const ref=Array.from(latex(raw));characters+=ref.length
    const candidates=remaining.map(s=>distance(ref,Array.from(s),probes))
    if(!candidates.length){edits+=ref.length;continue}
    const best=Math.min(...candidates);edits+=best;if(!probes) remaining.splice(candidates.indexOf(best),1)
  }
  return {edits,characters}
}
/** 缺少真值的项目省略分母；公式编辑见 formulaEdits。 */
export function score(truth,output,canRender) {
  const result={},bs=output.blocks||[]
  if(typeof truth.text==='string' && truth.text.length) {
    const a=normalized(truth.text),b=normalized(bs.length?bs.filter(x=>x.type==='text').map(x=>x.text||'').join(' '):output.text||'')
    result.text={characters:a.length,errors:distance(a,b)}
  }
  if(Array.isArray(truth.figureBoxes)) result.figures=figureScore(truth.figureBoxes,bs.filter(b=>b.type==='figure'&&Array.isArray(b.area)).map(b=>b.area))
  const grids=(truth.tables || truth.chartRules)?tableGrids(bs):[]
  if(Array.isArray(truth.chartRules)) result.chart={count:truth.chartRules.length,matched:truth.chartRules.filter(rule=>grids.some(grid=>chartMatches(grid,rule))).length}
  if(Array.isArray(truth.tables)) {
    const shapes=grids.map(grid=>({rows:grid.length,cols:Math.max(0,...grid.map(r=>r.length))})),available=[...shapes];let correct=0
    for(const ref of truth.tables){const i=available.findIndex(x=>x.rows===ref.rows && x.cols===ref.cols);if(i>=0){correct++;available.splice(i,1)}}
    result.table={count:truth.tables.length,correct,observed:shapes}
  }
  if(Array.isArray(truth.latex)){
    const expressions=mathExpressions(output),{edits,characters}=formulaEdits(truth.latex,expressions,truth.probes===true)
    result.formula={count:truth.latex.length,edits,characters,outputs:expressions.length,rendered:expressions.filter(canRender).length}
  }
  return result
}
export function renderCheck(){
  const katex=createRequire(join(bench,'tools','package.json'))('katex')
  if(katex.version!=='0.19.1') throw Error('需要已批准的 KaTeX 0.19.1')
  return s=>{try{katex.renderToString(s,{throwOnError:true,trust:false});return true}catch{return false}}
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
export async function save(file,row){const tmp=file+'.'+process.pid+'.tmp';await writeFile(tmp,JSON.stringify(row,null,2)+'\n',{mode:0o600});await rename(tmp,file)}
/** 样张组和目录：x、synthetic-l3、public-l3，zh 是 omz- 开头的中文页（public-zh），en 是 ome- 开头的英文页（public-en）。fetched 里的组由 ocr-bench-fetch.py 取，sha256 是原文件的，送进模型的图另记 inputSha256。 */
export const sampleDirs={x:'x',synthetic:'synthetic-l3',public:'public-l3',zh:'public-zh',en:'public-en'}
const fetched=new Set(['public','zh','en'])
async function loadSamples(group) {
  const dir=join(bench,sampleDirs[group])
  const {samples}=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'))
  return samples.map(s=>({...s,id:s.id,group,input:resolve(dir,s.input||s.file),
    truth:group==='x'?{}:{...s.truth,...(/selected formula probes/i.test(s.truthStatus||'')?{probes:true}:{})}}))
}

/** 跑一份样张清单，每页完成后原子写入输出。重复调用验证输入和参数后沿用已有结果。only 给出时只跑这些 id，清单里没有的 id 报错。 */
async function run(group,engine,only) {
  const listed=await loadSamples(group), canRender=renderCheck(), {results,options,revision,mode}=engine
  if(fetched.has(group) && !listed.length) throw Error('公开样张尚未就绪')
  const missing=[...only??[]].filter(id=>!listed.some(s=>s.id===id))
  if(missing.length) throw Error(group+' 组没有这些样张：'+missing.join('、'))
  const samples=only?listed.filter(s=>only.has(s.id)):listed
  await mkdir(results,{recursive:true,mode:0o700})
  const candidate=engine.create(group)
  try {
    for(const s of samples) {
      if(!/^[\w.-]+$/.test(s.id)) throw Error('样张 id 无效')
      const digest=sha(await readFile(s.input))
      if((s.inputSha256 && digest!==s.inputSha256) || (!fetched.has(group) && s.sha256 && digest!==s.sha256)) throw Error('样张 SHA-256 不符：'+s.id)
      const signature=sha(JSON.stringify({digest,options,revision,mode,version:1}))
      const target=join(results,group+'-'+s.id+'.json')
      let old
      try {old=JSON.parse(await readFile(target,'utf8'))} catch(e){if(e.code!=='ENOENT') throw e}
      if(old?.signature===signature && old.output){
        old.output.blocks=engine.blocks(old.output)
        old.metrics=score(s.truth,old.output,canRender);await save(target,old);continue
      }
      const started=performance.now()
      const output=await candidate.recognize(s.input)
      const wallMs=Math.round(performance.now()-started)
      const row={group,id:s.id,signature,sha256:digest,source:s.input,revision,options,wallMs,output,metrics:score(s.truth,output,canRender)}
      await save(target,row)
      if(group==='synthetic' && output.cold){
        const hotStart=performance.now(), hot=await candidate.recognize(s.input)
        await save(join(results,'timing-repeat.json'),{id:s.id,sha256:digest,coldWallMs:wallMs,hotWallMs:Math.round(performance.now()-hotStart),coldTokens:output.tokens,hotTokens:hot.tokens})
      }
      console.log(JSON.stringify({id:s.id,wallMs,cold:output.cold,blocks:output.blocks.length,tokens:output.tokens,truncated:output.truncated}))
    }
  } finally {await candidate.close()}
}
async function lineBaseline(){
  const sharp=createRequire(new URL('../mcp/package.json',import.meta.url))('sharp')
  const out=join(bench,'paddle-line-baseline'), temp=await mkdtemp(join(tmpdir(),'ocr-line-baseline-'))
  await mkdir(out,{recursive:true,mode:0o700})
  const config={cache:{dir:join(temp,'cache'),maxGB:0.5},ocr:{minScore:0.6,lowScoreRatio:0.3,maxInputPixels:16000000,
    local:{python:join(root,'venv','bin','python'),modelsDir:join(root,'paddlex'),engine:'onnxruntime',model:'small',retryModel:'small',idleSeconds:300,timeoutSeconds:120}}}
  const ocr=createLocalOcr({config,logger:{warn:message=>console.error(message)}})
  try{
    for(const s of [...await loadSamples('synthetic'),...await loadSamples('public')]){
      if(!s.truth.text || (!s.lang && s.group==='synthetic')) continue
      const bytes=await readFile(s.input),digest=sha(bytes),target=join(out,s.group+'-'+s.id+'.json')
      if(digest!==(s.inputSha256||s.sha256)) throw Error('基线样张哈希不符 '+s.id)
      let old
      try{old=JSON.parse(await readFile(target,'utf8'))}catch(e){if(e.code!=='ENOENT') throw e}
      if(old?.sha256===digest) continue
      const lang=s.lang||(s.id.startsWith('omni-')?'zh':'en')
      const started=performance.now(),image=join(temp,s.id+'.png')
      await sharp(bytes).rotate().flatten({background:'white'}).resize({width:2048,height:2048,fit:'inside',withoutEnlargement:true}).png().toFile(image)
      const r=await ocr.recognize(image,{lang})
      const wallMs=Math.round(performance.now()-started)
      const output={text:r.lines.map(l=>l.text).join(' '),blocks:[]}
      const {text}=score(s.truth,output,()=>false)
      await save(target,{id:s.id,lang,sha256:digest,wallMs,ms:r.ms,lineCount:r.lines.length,metrics:{text}})
      console.log(JSON.stringify({id:s.id,wallMs,lines:r.lines.length}))
    }
  } finally {await ocr.close();await rm(temp,{recursive:true,force:true})}
}
export function summarize(rows){
  const metrics=rows.map(r=>r.metrics), totals={}, codes={text:['errors','characters'],formula:['count','edits','characters','outputs','rendered'],
    figures:['matched','missed','extra'],table:['correct','count'],chart:['matched','count']}
  for(const [group,keys] of Object.entries(codes)){
    const measured=metrics.map(m=>m[group]).filter(Boolean)
    if(!measured.length) continue
    totals[group]={pages:measured.length}
    for(const k of keys) totals[group][k]=measured.reduce((n,m)=>n+m[k],0)
  }
  const times=rows.filter(r=>r.output?.cold===false && r.wallMs!=null).map(r=>r.wallMs).sort((a,b)=>a-b)
  const measured=rows.filter(r=>r.output)
  const runtime=measured.length?{coldWallMs:measured.filter(r=>r.output.cold).map(r=>r.wallMs),warmPages:times.length,
    warmMedianMs:times.length?(times[Math.floor((times.length-1)/2)]+times[Math.floor(times.length/2)])/2:null,
    warmP95Ms:times.length?times[Math.ceil(times.length*.95)-1]:null,
    peakRssBytes:Math.max(...measured.map(r=>r.output.peakRssBytes)),peakMlxBytes:Math.max(...measured.map(r=>r.output.peakMlxBytes)),
    ...Object.fromEntries(['workerPeakFootprintBytes','serverPeakFootprintBytes'].filter(k=>measured.some(r=>r.output[k])).map(k=>[k,Math.max(...measured.map(r=>r.output[k]||0))])),
    truncated:measured.filter(r=>r.output.truncated===true || (r.output.tokens && r.output.tokens>=r.options.maxTokens)).length}:{}
  return {pages:rows.length,...totals,...runtime,withBoxes:rows.filter(r=>r.output?.blocks?.length || r.boxCount>0 || r.lineCount>0).length}
}
async function pageRows(results,{optional=false}={}){
  let names
  try {names=await readdir(results)}
  catch(error){if(optional && error.code==='ENOENT') return null;throw error}
  const all=[]
  for(const name of names) if(name.endsWith('.json') && Object.hasOwn(sampleDirs,name.slice(0,name.indexOf('-')))) all.push(JSON.parse(await readFile(join(results,name),'utf8')))
  return all
}
function engineSummary(all){
  const groups={},collections={}
  for(const group of Object.keys(sampleDirs))groups[group]=summarize(all.filter(r=>r.group===group))
  for(const prefix of ['olm','omni','lighton','parse','arxiv']) collections[prefix]=summarize(all.filter(r=>r.group==='public' && r.id.startsWith(prefix+'-')))
  return {groups,collections}
}
/** 非 LightOn 引擎的汇总另写一份，并附同一批页上 LightOn 的结果和 OmniDocBench 中文页的逐页指标。 */
async function report(engine){
  const all=await pageRows(engine.results),{groups,collections}=engineSummary(all)
  let line,cloud,shared
  try{const dir=join(bench,'paddle-line-baseline'),rows=await Promise.all((await readdir(dir)).filter(n=>n.endsWith('.json')).map(async n=>JSON.parse(await readFile(join(dir,n),'utf8'))));line=summarize(rows)}catch(e){if(e.code!=='ENOENT') throw e}
  try{
    const rows=JSON.parse(await readFile(join(bench,'cloud-scores.json'),'utf8')).samples
    const ids=new Set(rows.map(r=>r.id)), local=all.filter(r=>r.group!=='x' && ids.has(r.id)), common=new Set(local.map(r=>r.id))
    const timing=rows.map(r=>r.ms).filter(Number.isFinite).sort((a,b)=>a-b)
    cloud={...summarize(rows),medianResponseMs:timing.length?(timing[Math.floor((timing.length-1)/2)]+timing[Math.floor(timing.length/2)])/2:null}
    shared={pages:local.length,local:summarize(local),cloud:summarize(rows.filter(r=>common.has(r.id)))}
  }catch(e){if(e.code!=='ENOENT') throw e}
  const payload={groups,collections,line,cloud,shared}
  if(engine!==engines.lighton){
    const baseline=await pageRows(engines.lighton.results,{optional:true}),pages=rows=>Object.fromEntries(rows.filter(r=>r.id.startsWith('omni-'))
      .map(r=>[r.id,{wallMs:r.wallMs,truncated:!!r.output.truncated,...Object.fromEntries(Object.entries(r.metrics).map(([k,v])=>[k,k==='figures'?{matched:v.matched,missed:v.missed,extra:v.extra}:v]))}]))
    if(!baseline) payload.baselineNote='未找到 LightOn 对照目录，已跳过对比。'
    payload.lighton=baseline && engineSummary(baseline)
    payload.omniPages={engine:pages(all),lighton:baseline && pages(baseline)}
  }
  await save(engine.summary,payload);console.log(JSON.stringify(payload,null,2))
}
/** 第 N 遍的逐页结果放 rounds/<引擎>/rN，与该引擎的常规目录分开，同一页同一设置可以重跑。 */
export const roundResults=(name,round)=>join(bench,'rounds',name,'r'+round)
async function main(){
  const args=process.argv.slice(2),at=args.indexOf('--engine'),name=at<0?'lighton':args.splice(at,2)[1]
  const roundAt=args.indexOf('--round'),round=roundAt<0?undefined:Number(args.splice(roundAt,2)[1])
  const altAt=args.indexOf('--alt-round'),altRound=altAt<0?undefined:Number(args.splice(altAt,2)[1])
  const pagesAt=args.indexOf('--pages'),pages=pagesAt<0?undefined:args.splice(pagesAt,2)[1]
  const pairAt=args.indexOf('--pair'),pair=pairAt<0?undefined:(args.splice(pairAt,2)[1]??'').split(',')
  const labAt=args.indexOf('--lab')
  if(labAt>=0) lab=args.splice(labAt,2)[1]
  if(!engines[name]) throw Error('未知引擎：'+name+'；可选 '+Object.keys(engines).join('、'))
  if(labAt>=0 && !(lab && isAbsolute(lab))) throw Error('--lab 需要实验目录的绝对路径')
  if(engines[name].needsLab && !lab) throw Error(name+' 需要 --lab <实验目录>')
  if(round!==undefined && !(Number.isInteger(round) && round>0)) throw Error('--round 需要正整数')
  if(altRound!==undefined && !(Number.isInteger(altRound) && altRound>0)) throw Error('--alt-round 需要正整数')
  if(pages!==undefined && !/^[\w.-]+(?:,[\w.-]+)*$/.test(pages)) throw Error('--pages 需要逗号分隔的样张 id')
  if(pair!==undefined && !(pair.length===2 && pair[0]!==pair[1] && pair.every(n=>Object.hasOwn(engines,n)))) throw Error('--pair 需要两个不同的引擎名，用逗号分开')
  if(args[0]==='--rounds-summary'){
    const group=args[1]??'zh'
    if(args.length>2 || !['zh','en'].includes(group) || pages!==undefined) throw Error('用法：--rounds-summary [zh|en] [--alt-round N] [--pair base,alt]')
    const {roundsSummary,roundsRouting}=await import('./ocr-bench-rounds.mjs')
    const [base,alt]=pair??[]
    await roundsSummary(group,{altRound,base,alt});await roundsRouting(group,{altRound,base,alt});return
  }
  if(altRound!==undefined || pair!==undefined) throw Error('--alt-round 和 --pair 只用于 --rounds-summary')
  if(pages!==undefined && (args.length!==1 || !Object.hasOwn(sampleDirs,args[0]))) throw Error('--pages 只用于分组推理')
  if(round!==undefined && (args.length!==1 || !Object.hasOwn(sampleDirs,args[0]))) throw Error('--round 只用于分组推理')
  const engine=round===undefined?engines[name]:{...engines[name],results:roundResults(name,round)}
  if(args[0]==='--summary'){await report(engine);return}
  if(args[0]==='--line-baseline'){await lineBaseline();return}
  if(args[0]==='--prepare'){
    const {prepare}=await import('./ocr-bench-synthetic.mjs');await prepare(bench);return
  }
  if(args[0]==='--score-cloud'){
    const rows=JSON.parse(await readFile(args[1],'utf8')).samples
    const local=[...await loadSamples('synthetic'),...await loadSamples('public')]
    const canRender=renderCheck(), scored=[]
    for(const row of rows){
      const s=local.find(x=>x.id===row.id)
      if(!s || s.group==='x' || s.cloudAllowed===false) throw Error('云端结果不在自制/公开清单：'+row.id)
      if(row.sha256 && row.sha256!==(s.inputSha256||s.sha256)) throw Error('云端结果与样张 SHA-256 不同：'+s.id)
      scored.push({id:s.id,group:s.group,ms:row.ms,boxCount:(row.blocks||[]).filter(block=>Array.isArray(block.area) && block.area.length===4).length,
        metrics:score(s.truth,row,canRender)})
    }
    await save(join(bench,'cloud-scores.json'),{samples:scored});return
  }
  if(args.length!==1 || !Object.hasOwn(sampleDirs,args[0])) throw Error('用法：[--engine '+Object.keys(engines).join('|')+'] [--lab <实验目录>] [--round N] [--pages id,id] synthetic | x | public | zh | en | --summary；--rounds-summary [zh|en] [--alt-round N] [--pair base,alt] | --prepare | --score-cloud <file> | --line-baseline')
  await run(args[0],engine,pages===undefined?undefined:new Set(pages.split(',')))
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) main().catch(e=>{console.error(e.message);process.exitCode=1})
