/** 手动单遍 Gemini 基准。--list 只核对本地清单，--run 按页保存提交记录和结果。 */
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { open,readFile,realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { loadLookConfig } from '../lib/look/config.js'
import { createKeyResolver } from '../lib/look/keys.js'
import { CloudBudget,createCloudClient } from '../lib/cloud.js'
import { createGeminiOcr } from '../lib/look/ocr/cloud.js'
import { createIo,FileStore,atomicWrite } from '../lib/io.js'

const limits={synthetic:8,olm:10,parse:4,lighton:6,arxiv:2}
const standardLicenses={olm:'ODC-BY',parse:'Apache-2.0',lighton:'Apache-2.0',arxiv:'CC-BY-4.0'}
const datasets={olm:'allenai/olmOCR-bench',parse:'llamaindex/ParseBench'}
const inside=(parent,file)=>{const path=relative(parent,file);return path!==''&&!path.startsWith('..'+sep)&&path!=='..'&&!isAbsolute(path)}
function publicGroup(row) {
  const group=row.id.split('-')[0]
  if(row.cloudAllowed===false || !Object.hasOwn(standardLicenses,group) || row.license!==standardLicenses[group]) return
  const url=new URL(row.sourceURL)
  if(url.protocol!=='https:'||url.username||url.password) return
  if(datasets[group] && url.host==='huggingface.co' && /^[0-9a-f]{40}$/i.test(row.sourceRevision)
     &&url.pathname.startsWith('/datasets/'+datasets[group]+'/resolve/'+row.sourceRevision+'/')) return group
  if(group==='lighton' && url.host==='datasets-server.huggingface.co' && url.pathname==='/rows' && url.searchParams.get('dataset')==='lightonai/LightOnOCR-bbox-bench') return group
  if(group==='arxiv' && url.host==='arxiv.org' && /^\/pdf\/(?:2601\.14251|2606\.03264)(?:v\d+)?(?:\.pdf)?$/.test(url.pathname)) return group
}
async function canonicalInside(dir,file) {
  const resolved=await realpath(file)
  if(!inside(dir,resolved) || resolved!==file) throw Error('云基准输入不在指定目录或含符号链接')
  return resolved
}
/** 仅接受 8 张自制图和计划列明的可云端使用的公开来源。 */
export async function selectCloudSamples(bench) {
  const root=await realpath(bench), rows=[],seen=new Set(),counts=new Map()
  for(const location of ['synthetic-l3','public-l3']){
    const dir=join(root,location)
    let manifest
    try { manifest=JSON.parse(await readFile(await canonicalInside(dir,join(dir,'manifest.json')),'utf8')) }
    catch(error){if(error.code==='ENOENT') continue;throw error}
    for(const row of manifest.samples){
      if(typeof row.id!=='string'||!/^[-\w.]+$/.test(row.id)||row.cloudAllowed===false) continue
      let path,group,digest
      if(location==='synthetic-l3'){
        group='synthetic';digest=row.sha256
        const suffix=row.id.replace(/^synthetic-/,'')
        if(row.id!=='synthetic-'+suffix) continue
        if(['chart','table','formula'].includes(suffix) && row.origin==='local-docx-pdfkit') path=join(dir,row.id+'.png')
        else if(['zh','en','ja','ko','fr'].includes(suffix) && row.origin==='local-known-text') path=join(root,'installation-smoke',suffix+'.png')
        else continue
        const fromManifest=resolve(dir,row.input)
        if(fromManifest!==path && await realpath(fromManifest)!==path) throw Error('自制样张目录与预定位置不符')
        await canonicalInside(dirname(path),path)
      } else {
        group=publicGroup(row);if(!group) continue
        if(typeof row.input!=='string'||isAbsolute(row.input)) throw Error('公开样张需要清单内的相对路径')
        path=await canonicalInside(dir,resolve(dir,row.input));digest=row.inputSha256
      }
      if(!/\.png$/i.test(path)||!/^[a-f\d]{64}$/i.test(digest)) throw Error('样张缺少 PNG 或对应的 SHA-256')
      if(seen.has(row.id)) throw Error('重复的云端样张编号')
      seen.add(row.id);counts.set(group,(counts.get(group)??0)+1)
      if(counts.get(group)>limits[group]||rows.length>=40) throw Error('样张数量超过获准范围')
      rows.push({id:row.id,group,path,digest,lang:row.lang})
    }
  }
  return rows
}
async function inputBytes(row) {
  // 哈希、格式检查和上传都使用同一份字节，路径后来被替换不会改变请求。
  if(await realpath(row.path)!==row.path) throw Error('样张路径被替换为符号链接')
  const file=await open(row.path,'r')
  try {
    const info=await file.stat()
    if(!info.isFile()||info.nlink!==1||info.size>64e6) throw Error('云基准样张文件不符合限制')
    const bytes=await file.readFile()
    if(createHash('sha256').update(bytes).digest('hex')!==row.digest) throw Error('样张哈希与清单不符：'+row.id)
    if(!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) throw Error('样张不是 PNG：'+row.id)
    return bytes
  } finally {await file.close()}
}
/** 调用方持有云基准专用锁。先保存即将提交的 ID，异常退出后也不会重复付费。 */
export async function runCloudBatch(rows,path,ocr,signal) {
  let state={version:1,attempts:[],samples:[]}
  try {state=JSON.parse(await readFile(path,'utf8'))} catch(error){if(error.code!=='ENOENT')throw error}
  if(state.version!==1||!Array.isArray(state.attempts)||!Array.isArray(state.samples)) throw Error('云基准结果文件版本或记录无效')
  const save=()=>atomicWrite(path,JSON.stringify(state,null,2)+'\n')
  for(const row of rows){
    signal?.throwIfAborted()
    const old=state.attempts.find(a=>a.id===row.id)
    if(old){if(old.sha256!==row.digest) throw Error('相同样张编号对应的图像已改变：'+row.id);continue}
    if(state.attempts.length>=40) throw Error('云基准已达到 40 页总上限')
    const bytes=await inputBytes(row)
    const attempt={id:row.id,sha256:row.digest,status:'submitting'};state.attempts.push(attempt);await save()
    try {
      const result=await ocr.recognize(bytes,{lang:row.lang,reason:'版面解析对比',signal})
      const blocks=result.blocks.map(({box,...block})=>block)
      state.samples.push({id:row.id,sha256:row.digest,text:result.lines.map(l=>l.text).join('\n'),blocks,ms:result.ms})
      Object.assign(attempt,{status:'done',estimatedYuan:result.cost.estimatedYuan})
    } catch(error){
      Object.assign(attempt,{status:'failed',reason:error.message,estimatedYuan:error.estimatedCost?.estimatedYuan??0})
      await save()
      throw error
    }
    await save()
  }
  return state
}
async function main(){
  const mode=process.argv[2]
  if(!['--list','--run'].includes(mode) || process.argv.length!==3) throw Error('用法：node scripts/ocr-cloud-bench.mjs --list 或 --run')
  const home=homedir(),bench=join(home,'.media-look','ocr','bench'),rows=await selectCloudSamples(bench)
  if(mode==='--list'){console.log(JSON.stringify({pages:rows.length,ids:rows.map(r=>r.id)}));return}
  const config=await loadLookConfig({home,env:{},Schema}),settings=config.ocr.cloud.gemini
  if(settings.baseURL.replace(/\/$/,'')!=='https://generativelanguage.googleapis.com/v1beta'||settings.model!=='gemini-3.1-flash-lite') throw Error('云基准仅使用获准的 Google Gemini 3.1 Flash-Lite 官方端点')
  const authorizedFile=join(home,'.media-look','private','keys.env')
  if(config.keysFile!==authorizedFile) throw Error('基准仅使用默认的私有凭据文件')
  try { if(await realpath(authorizedFile)!==authorizedFile) throw Error('基准凭据路径不能重定向') }
  catch(error){if(error.code!=='ENOENT')throw error}
  const io=createIo(config),budget=new CloudBudget({store:new FileStore(join(io.root,'usage')),now:Date.now,withLock:io.withLock,config:config.cloud})
  const client=createCloudClient({config,budget,resolveKey:createKeyResolver(config.keysFile)})
  const sharp=createRequire(new URL('../mcp/package.json',import.meta.url))('sharp')
  const ocr=createGeminiOcr({config,client,sharp}),status=await ocr.available()
  if(!status.ok){console.log(JSON.stringify({status:'skipped',reason:status.reason,pages:0}));return}
  const state=await io.withLock('gemini-ocr-benchmark',undefined,signal=>runCloudBatch(rows,join(bench,'gemini-results.json'),ocr,signal),{waitMs:0})
  console.log(JSON.stringify({completed:state.samples.length,attempted:state.attempts.length,estimatedYuan:state.attempts.reduce((n,a)=>n+(a.estimatedYuan??0),0)}))
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) main().catch(e=>{console.error(e.message);process.exitCode=1})
