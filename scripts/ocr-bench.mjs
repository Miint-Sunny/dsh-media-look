/** 本机逐页对比。输出与样张留在 bench 目录，云端结果只接受自制/已授权公开样张的 id。 */
import { createHash } from 'node:crypto'
import { readFile, mkdir, writeFile, rename, readdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { parseHTML } from 'linkedom'
import { createLocalOcr } from '../lib/look/ocr/local.js'
import { createLayoutCandidate, mathSpans, parseGrounding } from '../lib/look/ocr/layout.js'
const root=join(homedir(),'.media-look','ocr'), bench=join(root,'bench')
const results=join(bench,'lighton-08b-results')
const options={maxTokens:3072,temperature:0.2,topP:0.9}
const revision='36d8636925327c671bd8e479c517a004f7566bd9'
const normalized=s=>Array.from(s.normalize('NFKC').replace(/^\s*#{1,6}\s+/gm,'').replace(/\s+/gu,''))
const latex=s=>s.trim().replace(/^\$+|\$+$/g,'').replace(/\\(?:left|right)\s*/g,'').replace(/\s+/g,'').replace(/([_^])\{([\w\d])\}/g,'$1$2')
function distance(a,b,substring=false){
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
function mathExpressions(output) {
  const formulas=[]
  for(const b of output.blocks?.length?output.blocks:[{type:'text',text:output.text||''}]) {
    if(b.type==='formula') {
      if(b.markdown) formulas.push(...mathSpans(b.markdown))
      else if(b.latex) formulas.push(...(mathSpans(b.latex).length?mathSpans(b.latex):[b.latex]))
    } else if(b.type==='text' || b.type==='table') formulas.push(...mathSpans(b.text||b.markdown||''))
  }
  return formulas
}
/** 缺少真值的项目省略分母；公式按最接近的未匹配输出配对，未检出计完整删除。 */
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
    const expressions=mathExpressions(output),remaining=expressions.map(latex)
    let edits=0,length=0
    for(const raw of truth.latex){
      const ref=latex(raw);length+=Array.from(ref).length
      const candidates=remaining.map(s=>distance(Array.from(ref),Array.from(s),truth.probes===true))
      if(!candidates.length){edits+=Array.from(ref).length;continue}
      const best=Math.min(...candidates);edits+=best;if(!truth.probes) remaining.splice(candidates.indexOf(best),1)
    }
    result.formula={count:truth.latex.length,edits,characters:length,outputs:expressions.length,rendered:expressions.filter(canRender).length}
  }
  return result
}
function renderCheck(){
  const katex=createRequire(join(bench,'tools','package.json'))('katex')
  if(katex.version!=='0.19.1') throw Error('需要已批准的 KaTeX 0.19.1')
  return s=>{try{katex.renderToString(s,{throwOnError:true,trust:false});return true}catch{return false}}
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
async function save(file,row){const tmp=file+'.'+process.pid+'.tmp';await writeFile(tmp,JSON.stringify(row,null,2)+'\n',{mode:0o600});await rename(tmp,file)}
async function loadSamples(group) {
  const dir=join(bench,group==='x'?'x':group==='public'?'public-l3':'synthetic-l3')
  const {samples}=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'))
  return samples.map(s=>({...s,id:s.id,group,input:resolve(dir,s.input||s.file),
    truth:group==='x'?{}:{...s.truth,...(/selected formula probes/i.test(s.truthStatus||'')?{probes:true}:{})}}))
}

/** 跑一份样张清单，每页完成后原子写入输出。重复调用验证输入和参数后沿用已有结果。 */
async function run(group) {
  const samples=await loadSamples(group), canRender=renderCheck()
  if(group==='public' && !samples.length) throw Error('公开样张尚未就绪')
  const candidate=createLayoutCandidate({python:join(root,'vlm-venv','bin','python'),modelsDir:join(root,'models','LightOnOCR-3-0.8B'),...options})
  await mkdir(results,{recursive:true,mode:0o700})
  try {
    for(const s of samples) {
      if(!/^[\w.-]+$/.test(s.id)) throw Error('样张 id 无效')
      const digest=sha(await readFile(s.input))
      if((s.inputSha256 && digest!==s.inputSha256) || (group!=='public' && s.sha256 && digest!==s.sha256)) throw Error('样张 SHA-256 不符：'+s.id)
      const signature=sha(JSON.stringify({digest,options,revision,mode:'grounding',version:1}))
      const target=join(results,group+'-'+s.id+'.json')
      let old
      try {old=JSON.parse(await readFile(target,'utf8'))} catch(e){if(e.code!=='ENOENT') throw e}
      if(old?.signature===signature && old.output){
        old.output.blocks=parseGrounding(old.output.text,{width:old.output.width,height:old.output.height})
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
      console.log(JSON.stringify({id:s.id,wallMs,cold:output.cold,blocks:output.blocks.length,tokens:output.tokens}))
    }
  } finally {await candidate.close()}
}
async function lineBaseline(){
  const sharp=createRequire(new URL('../mcp/package.json',import.meta.url))('sharp')
  const out=join(bench,'paddle-line-baseline'), temp=await mkdtemp(join(tmpdir(),'ocr-line-baseline-'))
  await mkdir(out,{recursive:true,mode:0o700})
  const config={cache:{dir:join(temp,'cache'),maxGB:0.5},ocr:{minScore:0.6,lowScoreRatio:0.3,maxInputPixels:16000000,
    local:{python:join(root,'venv','bin','python'),modelsDir:join(root,'paddlex'),engine:'onnxruntime',model:'small',retryModel:'small',idleSeconds:300,timeoutSeconds:120}}}
  const ocr=createLocalOcr({config})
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
function summarize(rows){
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
    truncated:measured.filter(r=>r.output.tokens && r.output.tokens>=r.options.maxTokens).length}:{}
  return {pages:rows.length,...totals,...runtime,withBoxes:rows.filter(r=>r.output?.blocks?.length || r.boxCount>0 || r.lineCount>0).length}
}
async function report(){
  const all=[]
  for(const name of await readdir(results)) if(/^(x|synthetic|public)-.*\.json$/.test(name)) all.push(JSON.parse(await readFile(join(results,name),'utf8')))
  const groups={}
  for(const group of ['synthetic','x','public'])groups[group]=summarize(all.filter(r=>r.group===group))
  let line,cloud,shared
  try{const dir=join(bench,'paddle-line-baseline'),rows=await Promise.all((await readdir(dir)).filter(n=>n.endsWith('.json')).map(async n=>JSON.parse(await readFile(join(dir,n),'utf8'))));line=summarize(rows)}catch(e){if(e.code!=='ENOENT') throw e}
  try{
    const rows=JSON.parse(await readFile(join(bench,'cloud-scores.json'),'utf8')).samples
    const ids=new Set(rows.map(r=>r.id)), local=all.filter(r=>r.group!=='x' && ids.has(r.id)), common=new Set(local.map(r=>r.id))
    const timing=rows.map(r=>r.ms).filter(Number.isFinite).sort((a,b)=>a-b)
    cloud={...summarize(rows),medianResponseMs:timing.length?(timing[Math.floor((timing.length-1)/2)]+timing[Math.floor(timing.length/2)])/2:null}
    shared={pages:local.length,local:summarize(local),cloud:summarize(rows.filter(r=>common.has(r.id)))}
  }catch(e){if(e.code!=='ENOENT') throw e}
  const collections={}
  for(const prefix of ['olm','omni','lighton','parse','arxiv']) collections[prefix]=summarize(all.filter(r=>r.group==='public' && r.id.startsWith(prefix+'-')))
  const payload={groups,collections,line,cloud,shared}
  await save(join(bench,'benchmark-summary.json'),payload);console.log(JSON.stringify(payload,null,2))
}
async function main(){
  const args=process.argv.slice(2)
  if(args[0]==='--summary'){await report();return}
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
  if(args.length!==1 || !['x','synthetic','public'].includes(args[0])) throw Error('用法：--prepare | synthetic | x | public | --score-cloud <file> | --line-baseline | --summary')
  await run(args[0])
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) main().catch(e=>{console.error(e.message);process.exitCode=1})
