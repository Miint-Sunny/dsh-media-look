/**
 * zh、en 组多遍实测的汇总，比较 base 和 alt 两个引擎：默认 base 是 PaddleOCR-VL 日常设置（paddle-vl-daily），alt 是 LightOn。
 * roundsSummary 写 rounds/summary.json（zh）或 rounds/summary-<组>.json：每页 N 遍的均值和极差、逐页配对比较，
 * 以及按 base 同一遍的版面结果决定是否改用 alt 的路由模拟。
 * roundsRouting 写 rounds/routing-<组>.json：删掉残留分隔符后的公式编辑（一对一和子串两种配对）、每页 KaTeX 通过率、插图和截断的配对比较，
 * 加上「base 正文以拉丁字母为主」条件的路由模拟，以及每页每遍的计数（pages）。
 * 换了 base 或 alt 时两份文件写到 rounds/<alt>/summary-<组>-vs-<base>.json 和 routing-<组>-vs-<base>.json，默认那两份不动。
 * 不给 altRound 时两个引擎按同一遍配对，只计两者都跑完全部页的遍；给了 altRound 时 base 每个跑完全部页的遍都配 alt 的第 altRound 遍，
 * alt 其余遍里跑过的页逐页和第 altRound 遍比对输出。耗时只计两个引擎每一遍都是热页的页。
 * plain 是去掉 $…$、\(…\)、\[…\] 公式后的正文 CER：真值正文里带行内公式，引擎也会把公式写进正文块，两者都去掉才只比文字。
 * cleanFailures 是删掉公式里残留的 \[、\]、\(、\) 分隔符后仍不能被 KaTeX 渲染的条数；反斜杠本身被转义时（如换行加间距 \\[2pt]）不删。
 */
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { bench, distance, formulaEdits, mathExpressions, normalized, renderCheck, roundResults, sampleDirs, save, score, summarize } from './ocr-bench.mjs'

const BASE='paddle-vl-daily', ALT='lighton'
const sum=values=>values.reduce((a,b)=>a+b,0)
const mean=values=>values.length?sum(values)/values.length:null
const median=values=>{const v=[...values].sort((a,b)=>a-b);return v.length?(v[Math.floor((v.length-1)/2)]+v[Math.floor(v.length/2)])/2:null}
const spread=values=>values.length?{mean:mean(values),min:Math.min(...values),max:Math.max(...values),range:Math.max(...values)-Math.min(...values)}:null
const ratio=(a,b)=>b?a/b:null
// 拉丁字母占正文字母的比例超过这个值，算「以拉丁字母为主」。
const LATIN_MAJORITY=0.5

/** 双侧精确符号检验；平局不计。 */
export function signTest(wins,losses) {
  const n=wins+losses
  if(!n) return null
  let tail=0,term=1
  for(let i=0;i<=Math.min(wins,losses);i++){tail+=term;term=term*(n-i)/(i+1)}
  return Math.min(1,2*tail/2**n)
}

/** 一个引擎在某组的各遍结果；没有这组文件的遍不算。 */
async function engineRounds(name,group) {
  let names
  try {names=await readdir(join(bench,'rounds',name))} catch(e) {if(e.code==='ENOENT') return [];throw e}
  const rounds=names.filter(n=>/^r\d+$/.test(n)).map(n=>Number(n.slice(1))).sort((a,b)=>a-b),prefix=group+'-'
  const found=await Promise.all(rounds.map(async round=>{
    const dir=roundResults(name,round),rows=[]
    for(const file of await readdir(dir)) if(file.startsWith(prefix) && file.endsWith('.json')) rows.push(JSON.parse(await readFile(join(dir,file),'utf8')))
    return {round,rows:new Map(rows.map(r=>[r.id,r]))}
  }))
  return found.filter(r=>r.rows.size)
}

const stripDelimiters=s=>s.replace(/(?<!\\)((?:\\\\)*)\\[[\]()]/g,'$1 ')
const stripMath=s=>s.replace(/\$\$[\s\S]+?\$\$|(?<!\\)\$[^$\n]+?\$|\\\[[\s\S]+?\\\]|\\\(.*?\\\)/g,' ')

/**
 * 一页一遍的可比数字；renderFailures 和 outputs 不依赖真值，没有公式真值的页也计。
 * extended 时另算删掉残留分隔符后的公式编辑（cleanFormulaEdits）和它的子串版本（substringFormulaEdits：每条真值取任一输出里最接近的子串，输出可重复配对，
 * 不计公式块怎么切分，也不计多出的内容），以及正文块去掉公式后的字母数、其中拉丁字母数。
 */
function measure(row,truth,canRender,extended) {
  const {metrics:m,output:o}=row,expressions=mathExpressions(o),formulas=o.blocks.filter(b=>b.type==='formula')
  const prose=stripMath(o.blocks.filter(b=>b.type==='text').map(b=>b.text||'').join(' '))
  const plain=normalized(stripMath(truth.text??'')),read=normalized(prose)
  const result={cold:o.cold===true,wallMs:row.wallMs,truncated:o.truncated===true,
    textErrors:m.text?.errors,textChars:m.text?.characters,plainErrors:distance(plain,read),plainChars:plain.length,
    formulaEdits:m.formula?.edits,formulaChars:m.formula?.characters,
    outputs:expressions.length,renderFailures:expressions.filter(s=>!canRender(s)).length,
    cleanFailures:expressions.filter(s=>!canRender(stripDelimiters(s))).length,
    figures:m.figures?{matched:m.figures.matched,missed:m.figures.missed,extra:m.figures.extra}:undefined,
    formulaBlocks:formulas.length,formulaArea:sum(formulas.map(b=>b.area[2]*b.area[3]))}
  if(!extended) return result
  const letters=prose.match(/\p{L}/gu)??[]
  const cleaned=expressions.map(stripDelimiters),has=Array.isArray(truth.latex)
  return {...result,cleanFormulaEdits:has?formulaEdits(truth.latex,cleaned,truth.probes===true).edits:undefined,
    substringFormulaEdits:has?formulaEdits(truth.latex,cleaned,true).edits:undefined,
    letters:letters.length,latinLetters:letters.filter(c=>/\p{Script=Latin}/u.test(c)).length}
}

function totals(list) {
  const pick=k=>sum(list.map(x=>x[k]??0))
  return {textErrors:pick('textErrors'),textChars:pick('textChars'),cer:ratio(pick('textErrors'),pick('textChars')),
    plainErrors:pick('plainErrors'),plainChars:pick('plainChars'),plainCer:ratio(pick('plainErrors'),pick('plainChars')),
    formulaEdits:pick('formulaEdits'),formulaChars:pick('formulaChars'),formulaRate:ratio(pick('formulaEdits'),pick('formulaChars')),
    outputs:pick('outputs'),renderFailures:pick('renderFailures'),renderRate:ratio(pick('outputs')-pick('renderFailures'),pick('outputs')),
    cleanFailures:pick('cleanFailures'),cleanRenderRate:ratio(pick('outputs')-pick('cleanFailures'),pick('outputs')),
    figures:Object.fromEntries(['matched','missed','extra'].map(k=>[k,sum(list.map(x=>x.figures?.[k]??0))])),
    truncatedPages:list.filter(x=>x.truncated).length}
}
function extendedTotals(list) {
  const t=totals(list),edits=sum(list.map(x=>x.cleanFormulaEdits??0)),substring=sum(list.map(x=>x.substringFormulaEdits??0))
  return {...t,cleanFormulaEdits:edits,cleanFormulaRate:ratio(edits,t.formulaChars),substringFormulaEdits:substring,substringFormulaRate:ratio(substring,t.formulaChars)}
}
const totalKeys=['cer','plainCer','formulaRate','renderRate','cleanRenderRate','textErrors','plainErrors','formulaEdits','renderFailures','cleanFailures','truncatedPages','wallMs','routed']
const extendedKeys=[...totalKeys,'cleanFormulaRate','cleanFormulaEdits','substringFormulaRate','substringFormulaEdits']
/** 每遍一份合计，再给各项的均值和极差。 */
function roundTotals(perRound,keys=totalKeys) {
  return {rounds:perRound,...Object.fromEntries(keys.filter(k=>perRound.every(t=>Number.isFinite(t[k]))).map(k=>[k,spread(perRound.map(t=>t[k]))]))}
}

/** 逐页配对：差值是 alt 减 base；higher 为真时数值大的算更好。 */
function paired({base,alt},pages,value,higher=false) {
  const diffs=pages.map(p=>({id:p.id,a:value(p,base),b:value(p,alt)})).filter(d=>d.a!=null && d.b!=null).map(d=>d.b-d.a)
  const wins=diffs.filter(d=>higher?d<0:d>0).length,losses=diffs.filter(d=>higher?d>0:d<0).length
  return {pages:diffs.length,better:{[base]:wins,[alt]:losses,tie:diffs.length-wins-losses},medianDiff:median(diffs),signP:signTest(wins,losses)}
}

/** 读样张和两个引擎的各遍结果，按遍配对后逐页算 measure。 */
async function loadRounds({base,alt},group,altRound,extended=false) {
  const canRender=renderCheck(),engines=[base,alt]
  const {samples}=JSON.parse(await readFile(join(bench,sampleDirs[group],'manifest.json'),'utf8'))
  const runs=Object.fromEntries(await Promise.all(engines.map(async name=>[name,await engineRounds(name,group)])))
  // 同一编号可能被换图或重新标注。配对、重复输出和路由统计只使用当前清单对应的结果。
  const manifest=new Map(samples.map(sample=>[sample.id,sample]))
  for(const name of engines) for(const {rows} of runs[name]) {
    for(const [id,row] of rows) {
      const sample=manifest.get(id)
      const digest=sample?.inputSha256??sample?.sha256
      if(!digest || row.sha256!==digest) {rows.delete(id);continue}
      const truth={...sample.truth,...(/selected formula probes/i.test(sample.truthStatus||'')?{probes:true}:{})}
      row.metrics=score(truth,row.output,canRender)
    }
  }
  const at=(name,round,id)=>runs[name].find(r=>r.round===round)?.rows.get(id)
  const complete=(name,round)=>samples.every(s=>at(name,round,s.id))
  const all=[...new Set(engines.flatMap(name=>runs[name].map(r=>r.round)))].sort((a,b)=>a-b)
  if(altRound!==undefined && !complete(alt,altRound)) throw Error(alt+' 第 '+altRound+' 遍没有跑完 '+group+' 组的全部页')
  const shared=altRound===undefined?all.filter(round=>engines.every(name=>complete(name,round))):runs[base].map(r=>r.round).filter(round=>complete(base,round))
  if(!shared.length) throw Error(group+' 组没有可配对的遍：'+(altRound===undefined?'两个引擎同一遍都跑完全部页':base+' 跑完全部页')+'的遍一个也没有')
  const pairs=shared.map(round=>({[base]:round,[alt]:altRound??round}))
  const pages=samples.map(s=>{
    const per=Object.fromEntries(engines.map(name=>[name,pairs.map(pair=>measure(at(name,pair[name],s.id),s.truth,canRender,extended))]))
    return {id:s.id,category:s.pageAttributes.data_source,subset:s.pageAttributes.subset,formulaTruth:s.truth.latex?.length??0,textTruth:Array.from(s.truth.text??'').length,
      warmEverywhere:engines.every(name=>per[name].every(x=>!x.cold)),per}
  })
  const same=(a,b)=>JSON.stringify([a.text??null,a.blocks])===JSON.stringify([b.text??null,b.blocks])
  const altRepeat=altRound===undefined?undefined:runs[alt].filter(r=>r.round!==altRound).map(r=>{
    const ids=samples.map(s=>s.id).filter(id=>r.rows.has(id)),different=ids.filter(id=>!same(r.rows.get(id).output,at(alt,altRound,id).output))
    return {round:r.round,pages:ids.length,identical:ids.length-different.length,different}
  })
  return {base,alt,engines,runs,all,shared,pairs,pages,altRepeat}
}

/** 每一遍按 base 同一遍的结果决定这页是否改用 alt 配对那一遍的结果；耗时 = 所有热页的 base 耗时（paddleFirst 时）+ 改用页的 alt 耗时。 */
function route({base,alt,pages,shared},test,paddleFirst=true,total=totals,keys=totalKeys) {
  const warm=pages.filter(p=>p.warmEverywhere)
  return roundTotals(shared.map((round,i)=>{
    const chosen=pages.map(p=>test(p.per[base][i])?p.per[alt][i]:p.per[base][i]),moved=pages.filter(p=>test(p.per[base][i]))
    const wallMs=sum(warm.map(p=>test(p.per[base][i])?(paddleFirst?p.per[base][i].wallMs:0)+p.per[alt][i].wallMs:p.per[base][i].wallMs))
    return {round,routed:moved.length,routedPages:moved.map(p=>p.id),...total(chosen),wallMs}
  }),keys)
}
const observed=({base,pages},k)=>[...new Set(pages.map(p=>p.per[base][0][k]).filter(v=>v>0))].sort((a,b)=>a-b)
function summaryFile(group,kind,{base,alt}) {
  if(base!==BASE || alt!==ALT) return join(bench,'rounds',alt,kind+'-'+group+'-vs-'+base+'.json')
  return join(bench,'rounds',kind==='summary' && group==='zh'?'summary.json':kind+'-'+group+'.json')
}

export async function roundsSummary(group='zh',{altRound,base=BASE,alt=ALT}={}) {
  const data=await loadRounds({base,alt},group,altRound),{engines,runs,all,shared,pairs}=data
  const pages=data.pages.map(({subset,...p})=>({...p,stats:Object.fromEntries(engines.map(name=>{
    const rows=p.per[name],cer=rows.map(x=>ratio(x.textErrors,x.textChars)).filter(Number.isFinite),plainCer=rows.map(x=>ratio(x.plainErrors,x.plainChars)).filter(Number.isFinite)
    const rate=rows.map(x=>ratio(x.formulaEdits,x.formulaChars)).filter(Number.isFinite)
    return [name,{cer:spread(cer),plainCer:spread(plainCer),textErrors:spread(rows.map(x=>x.textErrors).filter(Number.isFinite)),
      formulaRate:spread(rate),formulaEdits:spread(rows.map(x=>x.formulaEdits).filter(Number.isFinite)),
      renderFailures:spread(rows.map(x=>x.renderFailures)),cleanFailures:spread(rows.map(x=>x.cleanFailures)),outputs:spread(rows.map(x=>x.outputs)),
      truncatedRounds:rows.filter(x=>x.truncated).length,warmWallMs:spread(rows.filter(x=>!x.cold).map(x=>x.wallMs)),
      formulaBlocks:spread(rows.map(x=>x.formulaBlocks)),formulaArea:spread(rows.map(x=>x.formulaArea))}]
  }))}))
  const cer=(p,name)=>p.stats[name].cer?.mean, plainCer=(p,name)=>p.stats[name].plainCer?.mean, formula=(p,name)=>p.stats[name].formulaRate?.mean
  const comparison=list=>({text:paired(data,list,cer),plain:paired(data,list,plainCer),textNoFormula:paired(data,list.filter(p=>!p.formulaTruth),cer),
    plainFormulaPages:paired(data,list.filter(p=>p.formulaTruth),plainCer),formula:paired(data,list.filter(p=>p.formulaTruth),formula)})
  const categories=[...new Set(pages.map(p=>p.category))].sort()
  const whole=(list,name)=>roundTotals(pairs.map((pair,i)=>({round:pair[name],...totals(list.map(p=>p.per[name][i]))})))
  const variation=Object.fromEntries(engines.map(name=>[name,Object.fromEntries(['cer','plainCer','textErrors','formulaRate','formulaEdits','renderFailures','warmWallMs'].map(k=>{
    const ranges=pages.map(p=>p.stats[name][k]?.range).filter(Number.isFinite)
    return [k,{pages:ranges.length,median:median(ranges),max:Math.max(...ranges),zero:ranges.filter(r=>r===0).length}]
  }))]))
  const routed=(test,paddleFirst)=>route({base,alt,pages,shared},test,paddleFirst)
  const routing=[
    {rule:'none',...routed(()=>false)},
    {rule:'all-'+alt,...routed(()=>true,false)},
    ...observed({base,pages},'formulaBlocks').map(k=>({rule:'formulaBlocks>='+k,threshold:k,...routed(f=>f.formulaBlocks>=k)})),
    ...observed({base,pages},'formulaArea').map(t=>({rule:'formulaArea>='+t.toFixed(4),threshold:t,...routed(f=>f.formulaArea>=t)})),
    {rule:'renderFailure',...routed(f=>f.renderFailures>0)},
    {rule:'cleanFailure',...routed(f=>f.cleanFailures>0)},
    {rule:'truncated',...routed(f=>f.truncated)},
    {rule:'renderFailure|truncated',...routed(f=>f.renderFailures>0 || f.truncated)},
    {rule:'cleanFailure|truncated',...routed(f=>f.cleanFailures>0 || f.truncated)},
  ]
  const payload={base,alt,rounds:shared,...(altRound===undefined?{}:{altRound,altRepeat:data.altRepeat}),incompleteRounds:all.filter(round=>!shared.includes(round)),
    pages:pages.length,warmPages:pages.filter(p=>p.warmEverywhere).length,
    runtime:Object.fromEntries(engines.map(name=>[name,runs[name].filter(r=>pairs.some(pair=>pair[name]===r.round)).map(r=>({round:r.round,...summarize([...r.rows.values()])}))])),
    totals:Object.fromEntries(engines.map(name=>[name,{all:whole(pages,name),formulaPages:whole(pages.filter(p=>p.formulaTruth),name),
      noFormulaPages:whole(pages.filter(p=>!p.formulaTruth),name)}])),
    comparison:comparison(pages),
    byCategory:Object.fromEntries(categories.map(c=>{
      const list=pages.filter(p=>p.category===c)
      return [c,{pages:list.length,...comparison(list),totals:Object.fromEntries(engines.map(name=>[name,whole(list,name)]))}]
    })),
    variation,routing,
    pageStats:pages.map(({per,...rest})=>rest)}
  await save(summaryFile(group,'summary',data),payload)
  console.log(JSON.stringify({rounds:shared,incompleteRounds:payload.incompleteRounds,pages:pages.length,comparison:payload.comparison},null,2))
}

/**
 * 补充比较和按语言加条件的路由，写 rounds/routing-<组>.json。latin 是 base 正文块（去掉公式）里拉丁字母占全部字母的比例，没有字母的页不算拉丁字母为主。
 * 配对比较里 KaTeX 通过率只计两个引擎都输出了公式的页，插图命中只计真值有插图的页；通过率和命中数大的算更好，其余小的算更好。
 */
export async function roundsRouting(group='zh',{altRound,base=BASE,alt=ALT}={}) {
  const data=await loadRounds({base,alt},group,altRound,true),{engines,shared,pairs,pages}=data
  const latin=f=>f.letters?f.latinLetters/f.letters:null, isLatin=f=>latin(f)>LATIN_MAJORITY
  const per=fn=>(p,name)=>mean(p.per[name].map(fn).filter(Number.isFinite))
  const metrics={
    text:[per(x=>ratio(x.textErrors,x.textChars))],
    plain:[per(x=>ratio(x.plainErrors,x.plainChars))],
    formula:[per(x=>ratio(x.formulaEdits,x.formulaChars))],
    cleanFormula:[per(x=>ratio(x.cleanFormulaEdits,x.formulaChars))],
    substringFormula:[per(x=>ratio(x.substringFormulaEdits,x.formulaChars))],
    render:[per(x=>ratio(x.outputs-x.renderFailures,x.outputs)),true],
    cleanRender:[per(x=>ratio(x.outputs-x.cleanFailures,x.outputs)),true],
    figuresMatched:[per(x=>x.figures?.matched),true,p=>(p.per[base][0].figures?.matched??0)+(p.per[base][0].figures?.missed??0)>0],
    figuresExtra:[per(x=>x.figures?.extra)],
    truncated:[per(x=>Number(x.truncated))],
    warmWallMs:[per(x=>x.wallMs),false,p=>p.warmEverywhere],
  }
  const compare=list=>Object.fromEntries(Object.entries(metrics).map(([k,[value,higher=false,keep=()=>true]])=>[k,paired(data,list.filter(keep),value,higher)]))
  const sets=list=>({all:compare(list),formulaPages:compare(list.filter(p=>p.formulaTruth)),noFormulaPages:compare(list.filter(p=>!p.formulaTruth))})
  const by=k=>Object.fromEntries([...new Set(pages.map(p=>p[k]))].sort().map(v=>{const list=pages.filter(p=>p[k]===v);return [v,{pages:list.length,...compare(list)}]}))
  const whole=(list,name)=>roundTotals(pairs.map((pair,i)=>({round:pair[name],...extendedTotals(list.map(p=>p.per[name][i]))})),extendedKeys)
  const ranges=k=>{const r=pages.map(p=>spread(p.per[base].map(k).filter(Number.isFinite))?.range).filter(Number.isFinite);return {pages:r.length,median:median(r),max:Math.max(...r),zero:r.filter(x=>x===0).length}}
  const routed=(test,paddleFirst)=>route({base,alt,pages,shared},test,paddleFirst,extendedTotals,extendedKeys)
  const routing=[
    {rule:'none',...routed(()=>false)},
    {rule:'all-'+alt,...routed(()=>true,false)},
    {rule:'latin',...routed(isLatin)},
    ...observed({base,pages},'formulaBlocks').map(k=>({rule:'latin&formulaBlocks>='+k,threshold:k,...routed(f=>isLatin(f) && f.formulaBlocks>=k)})),
    ...observed({base,pages},'formulaArea').map(t=>({rule:'latin&formulaArea>='+t.toFixed(4),threshold:t,...routed(f=>isLatin(f) && f.formulaArea>=t)})),
  ]
  const rows=list=>Object.fromEntries(['textErrors','plainErrors','formulaEdits','cleanFormulaEdits','substringFormulaEdits','outputs','renderFailures','cleanFailures','truncated','formulaBlocks','formulaArea','letters','latinLetters']
    .map(k=>[k,list.map(x=>x[k]??null)]).concat([['warmWallMs',list.map(x=>x.cold?null:x.wallMs)],['figures',list.map(x=>x.figures??null)]]))
  const payload={base,alt,rounds:shared,...(altRound===undefined?{}:{altRound}),latinMajority:LATIN_MAJORITY,
    latin:{latinPages:shared.map((round,i)=>pages.filter(p=>isLatin(p.per[base][i])).length),
      pages:pages.map(p=>({id:p.id,share:spread(p.per[base].map(latin).filter(Number.isFinite)),letters:spread(p.per[base].map(x=>x.letters)),
        altShare:spread(p.per[alt].map(latin).filter(Number.isFinite))}))},
    pages:pages.map(p=>({id:p.id,category:p.category,subset:p.subset,formulaTruth:p.formulaTruth,warmEverywhere:p.warmEverywhere,
      textChars:p.per[base][0].textChars??null,plainChars:p.per[base][0].plainChars,formulaChars:p.per[base][0].formulaChars??null,
      ...Object.fromEntries(engines.map(name=>[name,rows(p.per[name])]))})),
    totals:Object.fromEntries(engines.map(name=>[name,{all:whole(pages,name),formulaPages:whole(pages.filter(p=>p.formulaTruth),name),
      noFormulaPages:whole(pages.filter(p=>!p.formulaTruth),name)}])),
    comparison:sets(pages),byCategory:by('category'),bySubset:by('subset'),
    variation:{[base]:{cleanFormulaRate:ranges(x=>ratio(x.cleanFormulaEdits,x.formulaChars)),cleanFormulaEdits:ranges(x=>x.cleanFormulaEdits)}},
    routing}
  await save(summaryFile(group,'routing',data),payload)
  console.log(JSON.stringify({rounds:shared,latinPages:payload.latin.latinPages,comparison:payload.comparison.all},null,2))
}
