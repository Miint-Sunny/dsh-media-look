/**
 * 按组安装经过批准的 CPython 3.13 arm64 wheels 和模型，默认装到 ~/.media-look/ocr/，--root 换安装目录。
 * 无参数或 --preflight 只联网核对锁和远端元数据；--install 装 line、layout、paddle-vl 三组，加 --with-lighton 再装 LightOn 权重。
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, realpathSync } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { homedir, tmpdir } from 'node:os'
import { join, dirname, relative, resolve } from 'node:path'
import { Transform, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { GATE_VERSIONS } from './ocr-smoke.mjs'

const exec = promisify(execFile)
const python = '/opt/homebrew/bin/python3.13', uv = '/opt/homebrew/bin/uv'
const offline = '(version 1)(allow default)(deny network*)'
/** 批准的下载量（字节），任一项超过 20% 就拒绝：wheel 按环境计，模型按预算组计。 */
const approved = {
  wheels: { line:141159127, layout:252439115, 'paddle-vl':270825478 },
  models: { small:31664364, korean:18347141, vlm:1710000000, 'paddle-vl':2062488102 },
}
/**
 * 每个 Python 环境批准的 wheel 数、根依赖和提供 cv2 的包。opencv-python 和 opencv-contrib-python 都提供 cv2，
 * 一个环境只能装指定的那一个；PaddlePaddle 只放行给 paddle-vl，文字行识别走不装 PaddlePaddle 的 ONNX 路线。
 */
const environments = {
  line: { count:67, roots:['paddleocr==3.7.0','onnxruntime==1.31.1'], cv2:'opencv-contrib-python', paddlepaddle:false },
  layout: { count:73, roots:['mlx-vlm==0.7.11'], cv2:'opencv-python', paddlepaddle:false },
  'paddle-vl': { count:100, roots:['paddlepaddle==3.2.1','paddleocr[doc-parser]==3.7.0'], cv2:'opencv-contrib-python', paddlepaddle:true },
}
const onnxFiles = ['inference.onnx','inference.yml']
const lightonFiles = ['chat_template.jinja','config.json','generation_config.json','merges.txt','model.safetensors',
  'preprocessor_config.json','processor_config.json','tokenizer.json','tokenizer_config.json','vocab.json']
// mlx_vlm.server（mlx-vlm 0.7.11）只读这 7 个文件，PaddleX 不读这个目录。仓库里 auto_map 指向的 .py、processor_config.json、
// inference.yml、added_tokens.json、special_tokens_map.json、tokenizer.model、args.json、README 和评测结果都不下载：去掉它们后
// 在断网沙箱里解析，结果和全部文件时相同（1.6 见计划「实现时的出入」，1.8 见 progress.md 的 feat#276）。1.8 的仓库里没有
// LICENSE 文件（模型卡写 Apache-2.0），所以不下载许可文本。
const paddleVlFiles = ['chat_template.jinja','config.json','generation_config.json','model.safetensors',
  'preprocessor_config.json','tokenizer.json','tokenizer_config.json']
/** 批准的模型仓库：预算组和要下载的文件。 */
const repositories = {
  'PaddlePaddle/PP-OCRv6_small_det_onnx': { group:'small', files:['inference.json',...onnxFiles] },
  'PaddlePaddle/PP-OCRv6_small_rec_onnx': { group:'small', files:['inference.json',...onnxFiles] },
  'PaddlePaddle/PP-OCRv5_mobile_det_onnx': { group:'korean', files:onnxFiles },
  'PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx': { group:'korean', files:onnxFiles },
  'lightonai/LightOnOCR-3-0.8B': { group:'vlm', files:lightonFiles },
  'PaddlePaddle/PaddleOCR-VL-1.8': { group:'paddle-vl', files:paddleVlFiles },
  'PaddlePaddle/PP-DocLayoutV3': { group:'paddle-vl', files:['inference.json','inference.pdiparams','inference.yml'] },
}
/** 模型预算组在安装目录里的上级目录，模型目录名取仓库名的后半段。 */
const modelRoots = { small:'paddlex/official_models', korean:'paddlex/official_models', vlm:'models', 'paddle-vl':'paddle-vl/models' }
const lineCheck = 'import paddleocr,onnxruntime; import importlib.util; assert importlib.util.find_spec("paddle") is None'
const serverCheck = 'import mlx_vlm.server'
const paddleVlCheck = 'import cv2, openai.resources.chat.completions as c; from paddleocr import PaddleOCRVL; '+
  'assert hasattr(cv2, "ximgproc") and callable(c.AsyncCompletions.create)'
/**
 * 安装组。env 是锁里 wheels 的键，venv 是它在安装目录里的位置；models 是模型预算组；checks 是装好后在断网沙箱里
 * 运行的 [venv, Python 代码]；gate 是 ocr-smoke.mjs 的模式，版本见它的 GATE_VERSIONS。lighton 和 paddle-vl 的进程都用 layout 的 vlm-venv。
 */
const GROUPS = {
  line: { env:'line', venv:'venv', models:['small','korean'], checks:[['venv',lineCheck]], gate:'line' },
  layout: { env:'layout', venv:'vlm-venv', models:[], checks:[['vlm-venv',serverCheck]] },
  'paddle-vl': { env:'paddle-vl', venv:'paddle-vl/venv', models:['paddle-vl'], checks:[['paddle-vl/venv',paddleVlCheck],['vlm-venv',serverCheck]], gate:'paddle-vl' },
  lighton: { models:['vlm'], checks:[], gate:'lighton' },
}
/** --install 默认装的组，按依赖顺序排列。 */
const defaultGroups = ['line','layout','paddle-vl']
/**
 * 前一版脚本的 manifest.json 只记整份锁的 SHA-256。记的是 lockSha256 这一版时，按它各组的哈希换成按组记的格式：
 * 那一版的 layout 组装的是 vlm-venv 和 LightOn 权重，对应这里的 layout 和 lighton。那一版的 --line 和 --layout
 * 门槛是这里 line 和 lighton 门槛的第 1 版，gates 记的就是这个版本。
 */
const legacy = {
  lockSha256:'1d74ba092fcc2d56a181b321cbeef386c094c89d6aa6b3ed0cd5c1668f759783',
  groups:{
    line:'f505d3da3f4ca2e886d65cb99639414b4d9a1255322cfa9668a33b7b279e4276',
    layout:'598a83e7f70aba51b0ed0a7261a3fe8b2a480e9d88e5618e6125f2a1a18262b9',
    lighton:'92495d488dbbeec430a79d4df7ffb8d4a545e8f2db91b0b4ad55c8dfcc37bb72',
  },
  gates:{line:1, lighton:1},
}
/**
 * 换过模型的组在上一版锁里的样子（feat#276 把 paddle-vl 组的 PaddleOCR-VL-1.6 换成 1.8，wheel 和 PP-DocLayoutV3 不变）：
 * lockSha256 是上一版锁里这一组的 groupHash，modelDir 是上一版模型的目录（相对安装目录），repo 是换上的仓库。
 * 按上一版装好的组和没登记、有上一版模型目录的组，再装时只换模型（upgrade），上一版的模型目录留在原处。
 */
export const superseded = {
  'paddle-vl': { lockSha256:'10ba617c7997332e2b3a515803822b173cbd0373cf112a1cf15b0e3c1f81e528',
    modelDir:'paddle-vl/models/PaddleOCR-VL-1.6', repo:'PaddlePaddle/PaddleOCR-VL-1.8' },
}
const pin = w => w.name + '==' + w.version
const origin = m => 'https://huggingface.co/' + m.repo + '/resolve/' + m.revision + '/'
const modelDir = (root, m) => join(root, modelRoots[m.group], m.repo.split('/')[1])
const catalogue = new URL('./ocr-install-lock.json',import.meta.url)
const fingerprint = text => createHash('sha256').update(text).digest('hex')
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const canonical = value => Array.isArray(value) ? '['+value.map(canonical).join(',')+']'
  : plain(value) ? '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}' : JSON.stringify(value)
const groupWheels = (lock, group) => GROUPS[group].env ? lock.wheels[GROUPS[group].env] ?? [] : []
const groupModels = (lock, group) => lock.models.filter(m => GROUPS[group].models.includes(m.group))

/**
 * 一组在锁里的内容（解释器、平台、这组的 wheels 和模型）按键排序后的 SHA-256；锁里别的组改动不影响它。
 * @param {object} lock 安装锁。
 * @param {string} group 安装组名。
 * @returns {string} 十六进制哈希。
 */
export function groupHash(lock, group) {
  return fingerprint(canonical({python:lock.python, platform:lock.platform, wheels:groupWheels(lock,group), models:groupModels(lock,group)}))
}

/**
 * 核对授权的三个环境、仓库、文件清单和每项下载预算。
 * @param {object} lock 安装锁。
 * @returns {{wheels:object,models:object}} 各环境 wheel 和各预算组模型的字节数。
 */
export function validateLock(lock) {
  const sizes = {wheels:{}, models:{}}
  function add(kind, key, f) {
    if (!Number.isSafeInteger(f.bytes) || f.bytes < 1) throw Error('版本锁定清单中的文件大小无效')
    sizes[kind][key] = (sizes[kind][key] ?? 0) + f.bytes
  }
  if (lock.python !== '3.13' || lock.platform !== 'macOS arm64') throw Error('版本锁定清单应声明 CPython 3.13 和 macOS arm64')
  if (canonical(Object.keys(lock.wheels).sort()) !== canonical(Object.keys(environments).sort())) throw Error('版本锁定清单中的环境应为 '+Object.keys(environments).join('、'))
  for (const [env,rule] of Object.entries(environments)) {
    const files = lock.wheels[env]
    if (files.length !== rule.count || new Set(files.map(f=>f.name)).size !== rule.count) throw Error('版本锁定清单中 '+env+' 的 wheel 数量与批准值不一致，应为 '+rule.count)
    for (const w of files) {
      if (!/^[a-z0-9][\w.\-+]*\.whl$/i.test(w.filename) || !/^[a-z0-9-]+$/.test(w.name) ||
          !/^[\da-z.]+$/.test(w.version) || !/^[a-f0-9]{64}$/.test(w.sha256) ||
          new URL(w.url).origin !== 'https://files.pythonhosted.org' || !w.url.endsWith('/'+w.filename) ||
          (/^paddle(paddle|2onnx)/.test(w.name) && !(rule.paddlepaddle && w.name === 'paddlepaddle')) ||
          (/^opencv-(contrib-)?python(-headless)?$/.test(w.name) && w.name !== rule.cv2)) throw Error('未批准的 wheel：'+env+'/'+w.filename)
      add('wheels',env,w)
    }
    for (const r of [...rule.roots, rule.cv2]) {
      const [, name, version] = r.match(/^([a-z0-9-]+)(?:\[[a-z0-9,-]+\])?(?:==([\da-z.]+))?$/) ?? []
      if (!name || !files.some(w=>w.name===name && (version === undefined || w.version===version))) throw Error(env+' 缺少批准的 wheel：'+r)
    }
  }
  if (lock.models.length !== Object.keys(repositories).length || new Set(lock.models.map(m=>m.repo)).size !== lock.models.length) throw Error('模型清单不完整')
  for (const m of lock.models) {
    const rule = Object.hasOwn(repositories,m.repo) ? repositories[m.repo] : undefined
    if (!rule || rule.group !== m.group || !/^[a-f0-9]{40}$/.test(m.revision)) throw Error('未批准的模型：'+m.repo)
    if (m.files.length !== rule.files.length || !rule.files.every(n=>m.files.some(f=>f.filename===n))) throw Error('模型文件清单不匹配：'+m.repo)
    for (const f of m.files) {
      if (!(f.sha256 ? /^[a-f0-9]{64}$/.test(f.sha256) : /^[a-f0-9]{40}$/.test(f.gitBlobSha1))) throw Error('模型缺少校验值')
      add('models',m.group,f)
    }
  }
  for (const kind of ['wheels','models']) for (const [key,bytes] of Object.entries(sizes[kind]))
    if (bytes > 1.2*approved[kind][key]) throw Error(key+(kind==='wheels'?' 的 wheel':' 的模型')+'下载量超过批准值 20%')
  return sizes
}

/**
 * 每个安装组的下载量。
 * @param {object} lock 安装锁。
 * @returns {object} 组名到字节数。
 */
export function downloadSizes(lock) {
  const total = files => files.reduce((sum,f)=>sum+f.bytes,0)
  return Object.fromEntries(Object.keys(GROUPS).map(g=>[g,total(groupWheels(lock,g))+total(groupModels(lock,g).flatMap(m=>m.files))]))
}

/**
 * 解析命令行。无参数或 --preflight 只做预检；--install 装默认三组，加 --with-lighton 再装 lighton，加 --root 换安装目录。
 * @param {string[]} args 去掉 node 和脚本路径后的参数。
 * @returns {{groups?:string[],root?:string}} 要装的组和 --root 给的安装目录（已转成绝对路径）；只做预检时两者都没有。
 */
export function parseArgs(args) {
  const usage = '用法：node scripts/install-ocr.mjs [选项]，或 media-look-mcp install-ocr [选项]；选项：--preflight | --install [--with-lighton] [--root 安装目录]'
  const rest = [...args], at = rest.indexOf('--root')
  const root = at === -1 ? undefined : rest.splice(at, 2)[1]
  const flags = new Set(rest), badRoot = at !== -1 && (!root || root.startsWith('--'))
  if (badRoot || flags.size !== rest.length || rest.some(a=>!['--preflight','--install','--with-lighton'].includes(a)) ||
      (flags.has('--preflight') && flags.size > 1) || ((flags.has('--with-lighton') || at !== -1) && !flags.has('--install')))
    throw Error(usage)
  if (!flags.has('--install')) return {}
  return {groups:[...defaultGroups, ...(flags.has('--with-lighton') ? ['lighton'] : [])], ...(at !== -1 && {root:resolve(root)})}
}

async function metadata(url,limit=3_000_000) {
  const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000)})
  if (!response.ok) throw Error('元数据请求失败 '+response.status+' '+new URL(url).pathname)
  const chunks=[]; let size=0
  for await (const part of response.body) {
    size += part.length
    if (size>limit) throw Error('元数据超过大小上限')
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}
async function each(items,fn) {
  let next=0, failure
  await Promise.all(Array.from({length:4},async()=>{
    while (!failure && next<items.length) {
      try { await fn(items[next++]) } catch(error) { failure ??= error }
    }
  }))
  if (failure) throw failure
}

async function verifySources(wheelList, models) {
  const wheels=[...new Map(wheelList.map(w=>[w.url,w])).values()]
  await each(wheels,async w=>{
    const release=JSON.parse(await metadata('https://pypi.org/pypi/'+w.name+'/'+w.version+'/json'))
    if (!release.urls.some(f=>!f.yanked && f.filename===w.filename && f.url===w.url && f.size===w.bytes && f.digests.sha256===w.sha256))
      throw Error('PyPI 元数据与版本锁定清单不一致：'+w.filename)
  })
  await each(models,async m=>{
    const list=JSON.parse(await metadata('https://huggingface.co/api/models/'+m.repo+'/tree/'+m.revision))
    for (const f of m.files) {
      const row=list.find(x=>x.type==='file' && x.path===f.filename)
      if (!row || row.size!==f.bytes || (f.sha256 ? row.lfs?.oid!==f.sha256 : row.oid!==f.gitBlobSha1))
        throw Error('模型元数据与版本锁定清单不一致：'+m.repo+'/'+f.filename)
    }
  })
}

function isolated(home) {
  return {HOME:home,PATH:'/opt/homebrew/bin:/usr/bin:/bin',LANG:'en_US.UTF-8',UV_NO_CONFIG:'1',UV_PYTHON_DOWNLOADS:'never',
    HF_HUB_OFFLINE:'1',PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK:'True',TRANSFORMERS_OFFLINE:'1',DO_NOT_TRACK:'1',PYTHONDONTWRITEBYTECODE:'1',
    // uv 只连本机索引；不绕开时它会去连系统代理，被沙箱拒绝。
    NO_PROXY:'127.0.0.1,localhost'}
}
const sandbox = (policy,cmd,args,home) => exec('/usr/bin/sandbox-exec',['-p',policy,cmd,...args],{env:isolated(home),cwd:home,maxBuffer:2_000_000,timeout:300000})

// uv can reach only this loopback index. Wheel content and unlisted names are never served.
async function compile(env, wheels, temp) {
  const byName=new Map(wheels.map(w=>[w.name,w])), byFile=new Map(wheels.map(w=>[w.filename,w]))
  let firstError
  const server=createServer(async(req,res)=>{
    try {
      const path=new URL(req.url,'http://localhost').pathname
      const match=path.match(/^\/simple\/([a-z0-9-]+)\/?$/)
      if (req.method==='GET' && match && byName.has(match[1])) {
        const w=byName.get(match[1])
        res.writeHead(200,{'Content-Type':'text/html'})
        res.end('<!doctype html><html><body><a data-core-metadata="true" data-dist-info-metadata="true" href="/files/'+w.filename+'#sha256='+w.sha256+'">'+w.filename+'</a></body></html>')
      } else if (req.method==='GET' && path.startsWith('/files/') && path.endsWith('.metadata') && byFile.has(path.slice(7,-9))) {
        const w=byFile.get(path.slice(7,-9)), body=await metadata(w.url+'.metadata',1_000_000)
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':body.length});res.end(body)
      } else {res.writeHead(404);res.end()}
    } catch(e) {firstError ??= e; res.writeHead(502);res.end()}
  })
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)})
  try {
    const port=server.address().port, input=join(temp,env+'.in'), output=join(temp,env+'.txt')
    await writeFile(input,environments[env].roots.join('\n')+'\n')
    await sandbox(offline+'(allow network-outbound (remote tcp "localhost:'+port+'"))',uv,
      ['pip','compile','--no-cache','--only-binary',':all:','--no-config','--no-annotate','--no-header','--no-python-downloads',
        '--python',python,'--default-index','http://127.0.0.1:'+port+'/simple','-o',output,input],temp)
    const actual=(await readFile(output,'utf8')).trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean).sort()
    const expected=wheels.map(pin).sort()
    if (JSON.stringify(actual)!==JSON.stringify(expected)) throw Error('uv 依赖闭包与已批准的锁不一致：'+env)
  } catch(e) {throw firstError || e}
  finally {await new Promise(ok=>server.close(ok))}
}

/** 联网预检这些组：PyPI 和 Hugging Face 的元数据与锁一致，uv 在本机回环索引上解出的依赖闭包等于锁。 */
async function preflight(lock, groups, temp) {
  const envs=[...new Set(groups.map(g=>GROUPS[g].env).filter(Boolean))]
  await verifySources(envs.flatMap(e=>lock.wheels[e]),groups.flatMap(g=>groupModels(lock,g)))
  for (const env of envs) await compile(env,lock.wheels[env],temp)
}

function digestCounter(expected,onBytes) {
  const sha=createHash('sha256'), git=expected.gitBlobSha1 ? createHash('sha1').update('blob '+expected.bytes+'\0') : null
  let bytes=0
  const count=new Transform({transform(chunk,_,next){
    bytes+=chunk.length
    onBytes?.(chunk.length)
    if (bytes>expected.bytes) {next(Error('文件大小超过版本锁定清单中记录的值'));return}
    sha.update(chunk);git?.update(chunk);next(null,chunk)
  }})
  const finish=()=>{
    const sha256=sha.digest('hex')
    if (bytes!==expected.bytes || (expected.sha256 && sha256!==expected.sha256) || (git && git.digest('hex')!==expected.gitBlobSha1))
      throw Error('文件的大小或哈希与版本锁定清单不一致：'+expected.filename)
    return {bytes,sha256}
  }
  return {count,finish}
}

/** 对磁盘中的真实文件重算字节与哈希；不能复用下载清单中的旧值。 */
export async function verifyCachedFile(file, expected) {
  if (!(await lstat(file)).isFile()) throw Error('安装目标不是普通文件')
  const {count,finish}=digestCounter(expected)
  await pipeline(createReadStream(file),count,async function (source) {
    for await (const _ of source) { /* the counter consumes the entire cached file */ }
  })
  return finish()
}

async function artifactResponse(url,model,signal) {
  for (let i=0; i<6; i++) {
    const parsed=new URL(url)
    if (parsed.protocol!=='https:' || parsed.username || parsed.password ||
        !(model ? parsed.hostname==='huggingface.co' || parsed.hostname.endsWith('.huggingface.co') || parsed.hostname.endsWith('.hf.co') :
          parsed.hostname==='files.pythonhosted.org')) throw Error('下载跳转到了未批准的域名')
    const res=await fetch(url,{redirect:'manual',signal,headers:{'accept-encoding':'identity'}})
    if (res.status>=300 && res.status<400 && res.headers.has('location')) {
      url=new URL(res.headers.get('location'),url).href; await res.body?.cancel();continue
    }
    if (!res.ok) {await res.body?.cancel();throw Error('下载失败 HTTP '+res.status)}
    return res
  }
  throw Error('下载重定向过多')
}

async function acquire(out, f, url, model, onBytes) {
  try {return await verifyCachedFile(out,f)}
  catch(e) {if (e.code!=='ENOENT') throw e}
  await mkdir(dirname(out),{recursive:true,mode:0o700})
  const tmp=out+'.'+randomUUID()+'.part', signal=AbortSignal.timeout(600000)
  try {
    const res=await artifactResponse(url,model,signal)
    const length=res.headers.get('content-length')
    if (length!==null && Number(length)!==f.bytes) {await res.body.cancel();throw Error('服务器返回的文件大小与版本锁定清单不一致：'+f.filename)}
    const {count,finish}=digestCounter(f,onBytes)
    await pipeline(Readable.fromWeb(res.body),count,createWriteStream(tmp,{flags:'wx',mode:0o600}),{signal})
    const actual=finish();await rename(tmp,out)
    return actual
  } finally {await rm(tmp,{force:true})}
}

async function writeManifest(path,manifest) {
  const temp=path+'.'+randomUUID()+'.tmp'
  try {await writeFile(temp,JSON.stringify(manifest,null,2)+'\n',{mode:0o600,flag:'wx'});await rename(temp,path)}
  finally {await rm(temp,{force:true})}
}

/**
 * 读安装清单。按组记的（format 2）原样返回；前一版脚本写的、整份锁哈希是 legacy.lockSha256 的，换成按组记的格式，
 * 文件记录和门槛结果原样保留，门槛通过的组记下 legacy.gates 里的门槛版本；其余一律停止。
 * @param {object} manifest manifest.json 的内容。
 * @returns {object} format 2 的清单。
 */
function upgradeManifest(manifest) {
  if (plain(manifest) && manifest.format === 2) {
    if (!plain(manifest.groups) || !plain(manifest.artifacts) || !plain(manifest.gates)) throw Error('manifest.json 的格式无效，安装已停止')
    return manifest
  }
  if (!plain(manifest) || manifest.format !== undefined || manifest.lockSha256 !== legacy.lockSha256) throw Error('安装目录中已有另一版本的安装清单，安装已停止。可用 --root 指定其他目录')
  const gates = plain(manifest.gates) ? manifest.gates : {}, passed = {line:Boolean(gates.line), layout:Boolean(gates.layout), lighton:Boolean(gates.layout)}
  const record = (group, hash) => !passed[group] ? {lockSha256:hash, stage:'installing'}
    : {lockSha256:hash, stage:'complete', ...(Object.hasOwn(legacy.gates,group) && {gate:legacy.gates[group]})}
  return {format:2, python:manifest.python ?? python, upgradedFrom:manifest.lockSha256,
    groups:Object.fromEntries(Object.entries(legacy.groups).map(([g,hash])=>[g,record(g,hash)])),
    artifacts:plain(manifest.artifacts) ? manifest.artifacts : {},
    gates:{...(gates.line && {line:gates.line}), ...(gates.layout && {lighton:gates.layout})},
    ...(manifest.lastRun && {lastRun:manifest.lastRun})}
}

/**
 * 在断网沙箱里核对已有的 venv：解释器是 CPython 3.13 arm64，uv pip freeze 列出的包和版本与锁一一相同，uv pip check 通过。
 * 只读，对不上时抛错并写出缺少、多出和版本不同的包。
 * @param {string} venv venv 目录。
 * @param {object[]} wheels 锁里这个环境的 wheels。
 * @param {string} temp 运行 uv 和 Python 用的临时主目录。
 */
export async function verifyVenv(venv, wheels, temp) {
  const bin=join(venv,'bin','python')
  const {stdout:version}=await sandbox(offline,bin,['-I','-B','-c','import platform,sys;print(str(sys.version_info[:2]),platform.machine())'],temp)
  if (version.trim()!=='(3, 13) arm64') throw Error('venv 的解释器不是 CPython 3.13 arm64')
  const {stdout}=await sandbox(offline,uv,['pip','freeze','--python',bin],temp)
  const installed=new Map(), unknown=[]
  for (const line of stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)) {
    const m=line.match(/^([a-z0-9-]+)==(\S+)$/)
    if (m) installed.set(m[1],m[2]); else unknown.push(line)
  }
  const locked=new Map(wheels.map(w=>[w.name,w.version]))
  const problems=[
    ...[...locked].filter(([n])=>!installed.has(n)).map(([n,v])=>'缺少 '+n+'=='+v),
    ...[...installed].filter(([n])=>!locked.has(n)).map(([n,v])=>'多出 '+n+'=='+v),
    ...[...locked].filter(([n,v])=>installed.has(n) && installed.get(n)!==v).map(([n,v])=>n+' 的已安装版本是 '+installed.get(n)+'，版本锁定清单中是 '+v),
    ...unknown.map(line=>'无法核对的条目 '+line),
  ]
  if (problems.length) throw Error('venv 中的包与版本锁定清单不一致：'+problems.slice(0,10).join('；')+(problems.length>10?'；另有 '+(problems.length-10)+' 项':''))
  await sandbox(offline,uv,['pip','check','--python',bin],temp)
}

async function runChecks(root, temp, group) {
  for (const [venv,code] of GROUPS[group].checks) await sandbox(offline,join(root,venv,'bin','python'),['-I','-B','-c',code],temp)
}

/** 认领一组已有的文件：模型逐个按锁重算字节数和哈希，venv 用 verifyVenv 核对，再跑这组的检查；只读，对不上就抛错。 */
async function adopt(lock, root, temp, group) {
  const artifacts={}
  try {
    for (const m of groupModels(lock,group)) for (const f of m.files) {
      const path=join(modelDir(root,m),f.filename)
      let actual
      try {actual=await verifyCachedFile(path,f)}
      catch(error) {throw Error(relative(root,path)+(error.code==='ENOENT' ? ' 不存在' : ' 与版本锁定清单不一致（'+error.message+'）'))}
      artifacts[m.repo+'/'+f.filename]={...f,repo:m.repo,revision:m.revision,url:origin(m)+f.filename,sha256:actual.sha256,actualBytes:actual.bytes,adopted:true}
    }
    if (GROUPS[group].env) {
      const venv=join(root,GROUPS[group].venv), bin=join(venv,'bin','python')
      try {await access(bin)}
      catch(error) {throw error.code==='ENOENT' ? Error(relative(root,bin)+' 不存在或指向的解释器不存在') : error}
      await verifyVenv(venv,groupWheels(lock,group),temp)
    }
    await runChecks(root,temp,group)
  } catch(error) {throw Error('沿用 '+group+' 组的已有文件失败，文件未改动：'+error.message)}
  return artifacts
}

/**
 * 只换模型（见 superseded）：这一组已有的模型文件逐个按锁重算字节数和哈希，venv 用 verifyVenv 核对，对不上就停止，不改动；
 * 缺的模型文件先核对 Hugging Face 的元数据再下载，wheel 和 venv 不动；最后跑这组的检查。
 * 返回已有文件的登记；下载的文件每下完一个经 record 登记。
 */
async function upgrade(lock, root, temp, group, {transferred, record}) {
  const artifacts={}, missing=[]
  try {
    for (const m of groupModels(lock,group)) for (const f of m.files) {
      const path=join(modelDir(root,m),f.filename)
      let actual
      try {actual=await verifyCachedFile(path,f)}
      catch(error) {
        if (error.code==='ENOENT') {missing.push([m,f]);continue}
        throw Error(relative(root,path)+' 与版本锁定清单不一致（'+error.message+'）')
      }
      artifacts[m.repo+'/'+f.filename]={...f,repo:m.repo,revision:m.revision,url:origin(m)+f.filename,sha256:actual.sha256,actualBytes:actual.bytes,adopted:true}
    }
    const venv=join(root,GROUPS[group].venv), bin=join(venv,'bin','python')
    try {await access(bin)}
    catch(error) {throw error.code==='ENOENT' ? Error(relative(root,bin)+' 不存在或指向的解释器不存在') : error}
    await verifyVenv(venv,groupWheels(lock,group),temp)
  } catch(error) {throw Error('更换 '+group+' 组的模型失败，这一组的文件未改动：'+error.message)}
  if (missing.length) await verifySources([],[...new Set(missing.map(([m])=>m))])
  for (const [m,f] of missing) {
    const url=origin(m)+f.filename
    await record(m.repo+'/'+f.filename,{...f,repo:m.repo,revision:m.revision,url},await acquire(join(modelDir(root,m),f.filename),f,url,true,transferred))
  }
  await runChecks(root,temp,group)
  return artifacts
}

/** 已登记完成的组是否还在：venv 的解释器在，模型文件都在且字节数和锁相同。只看文件属性，不重算哈希。 */
async function present(lock, root, group) {
  try {
    if (GROUPS[group].env) await access(join(root,GROUPS[group].venv,'bin','python'))
    for (const m of groupModels(lock,group)) for (const f of m.files) {
      const info=await lstat(join(modelDir(root,m),f.filename))
      if (!info.isFile() || info.size!==f.bytes) return false
    }
    return true
  } catch(error) {if (error.code==='ENOENT') return false; throw error}
}

async function exists(path) {
  try {await lstat(path);return true}
  catch(error) {if (error.code==='ENOENT') return false; throw error}
}

/**
 * 一组这次怎么处理：keep 已装好；recheck 已装好，但记下的门槛版本不是 GATE_VERSIONS 里现在的版本，只重跑门槛；
 * adopt 认领目录里已有、清单没登记的文件（含接着上次没认领完的，和换完模型后门槛没通过的）；install 下载并安装（含接着上次没装完的、
 * 装好后又缺了文件的）；upgrade 只换模型：按 previous 里上一版锁装好或认领过的组，以及没登记、目录里有上一版模型目录的组
 * （换上的模型目录不在、不全或已齐都算，接着上次没换完的也走这里）。按上一版锁没装完也没认领、或 venv 的解释器已经不在的组，照这一版重装。
 */
async function planGroup(lock, root, manifest, group, previous) {
  const record=manifest.groups[group], mode=GROUPS[group].gate, old=previous[group]
  const added=old && groupModels(lock,group).find(m=>m.repo===old.repo)
  if (!record) {
    if (added && await exists(join(root,old.modelDir))) return 'upgrade'
    const targets=[...(GROUPS[group].env ? [join(root,GROUPS[group].venv)] : []),...groupModels(lock,group).map(m=>modelDir(root,m))]
    for (const path of targets) if (await exists(path)) return 'adopt'
    return 'install'
  }
  if (added && record.lockSha256===old.lockSha256) {
    const runnable=await access(join(root,GROUPS[group].venv,'bin','python')).then(()=>true,error=>{if (error.code==='ENOENT') return false; throw error})
    return (record.stage==='complete' || record.adopted) && runnable ? 'upgrade' : 'install'
  }
  if (record.lockSha256!==groupHash(lock,group)) throw Error(group+' 组是按另一版本的清单安装的，安装已停止。可用 --root 指定其他目录')
  if (record.stage==='complete') {
    if (!await present(lock,root,group)) return 'install'
    return mode && record.gate!==GATE_VERSIONS[mode] ? 'recheck' : 'keep'
  }
  return record.adopted || record.upgradedFrom ? 'adopt' : 'install'
}

async function installGroup(lock, root, temp, group, {transferred, record}) {
  const {env, venv}=GROUPS[group]
  if (env) {
    const wheels=lock.wheels[env], wheelDir=join(root,'wheels',env), bin=join(root,venv,'bin','python')
    for (const w of wheels) await record(env+'/'+w.filename,w,await acquire(join(wheelDir,w.filename),w,w.url,false,transferred))
    const requirements=join(temp,env+'-hashes.txt')
    await writeFile(requirements,wheels.map(w=>pin(w)+' --hash=sha256:'+w.sha256).join('\n')+'\n')
    try {await access(bin)}
    catch(e) {
      if (e.code!=='ENOENT') throw e
      await mkdir(dirname(join(root,venv)),{recursive:true,mode:0o700})
      // 目录在而解释器不在，只会是清单登记过的组（没登记的组目录一在就走认领）：这一组要按锁里的 wheel 重装，
      // --clear 让 uv 换掉这个坏了的 venv，否则 uv 拒绝在已有的 venv 上新建。
      await sandbox(offline,uv,['venv','--clear','--offline','--no-python-downloads','--python',python,join(root,venv)],temp)
    }
    await sandbox(offline,uv,['pip','install','--offline','--no-index','--only-binary',':all:','--no-deps','--require-hashes',
      '--python',bin,'--find-links',wheelDir,'-r',requirements],temp)
    await sandbox(offline,uv,['pip','check','--python',bin],temp)
    await runChecks(root,temp,group)
  }
  for (const m of groupModels(lock,group)) for (const f of m.files) {
    const url=origin(m)+f.filename
    await record(m.repo+'/'+f.filename,{...f,repo:m.repo,revision:m.revision,url},await acquire(join(modelDir(root,m),f.filename),f,url,true,transferred))
  }
}

async function runGate(mode, root, temp) {
  const smoke=fileURLToPath(new URL('./ocr-smoke.mjs',import.meta.url))
  // 用 App 自带的 Electron 跑时，子进程也要留在 Node 模式，否则会打开一个 App。
  const env=process.versions.electron?{...isolated(temp),ELECTRON_RUN_AS_NODE:'1'}:isolated(temp)
  const {stdout}=await exec(process.execPath,[smoke,'--'+mode,'--root',root],{env,cwd:temp,timeout:900000,maxBuffer:2_000_000})
  return JSON.parse(stdout)
}

/**
 * 按顺序处理 groups，写 manifest.json：已装好的保留；目录里已有、清单没登记的先按锁核对再认领，不下载；
 * 其余联网预检后下载安装。按上一版锁装好的组只换模型：核对已有的文件，只下载缺的模型文件，下完才把这一组记成这一版
 * （记下 upgradedFrom），中途失败时这一组的记录不变，再装时接着换。新装、认领或换了模型的组跑一次门槛，通过后在这一组的记录里
 * 写下门槛版本（gate）；已装好、但记下的版本不是现在的组只重跑门槛，不预检也不下载，没通过时记录不变。认领或换模型时对不上、
 * 或锁里一组的内容和装好的不同时停止。
 * @param {object} lock 安装锁；命令行入口先用 validateLock 核对过。
 * @param {string} root 安装目录（真实路径）。
 * @param {string} temp 本次的临时目录。
 * @param {{groups:string[],gate?:Function,log?:Function,previous?:object}} options 要处理的组；gate(mode, root, temp) 跑一组门槛并返回结果，
 *   不合格时抛错；log 收进度说明；previous 是换过模型的组在上一版锁里的样子，格式同 superseded，默认就是它。
 * @returns {Promise<object>} 本次的下载字节数、安装目录占用、各组的处理方式和门槛结果。
 */
export async function install(lock, root, temp, {groups, gate=runGate, log=()=>{}, previous=superseded}) {
  await mkdir(root,{recursive:true,mode:0o700})
  if (await realpath(root)!==root) throw Error('安装目录不能经过符号链接')
  const claim=new DatabaseSync(join(root,'.install-lock.sqlite'))
  try {claim.exec('BEGIN IMMEDIATE')}
  catch(error) {claim.close();throw Error('无法取得安装锁，可能有另一个安装进程正在运行：'+error.message)}
  const receipt=join(root,'manifest.json'), actions={}
  let manifest, written=false, failure, downloaded=0
  const save=async()=>{await writeManifest(receipt,manifest);written=true}
  try {
    try {manifest=upgradeManifest(JSON.parse(await readFile(receipt,'utf8')))}
    catch(e) {if (e.code!=='ENOENT') throw e;manifest={format:2,python,groups:{},artifacts:{},gates:{}}}
    delete manifest.failure
    for (const group of groups) actions[group]=await planGroup(lock,root,manifest,group,previous)
    log('各组的处理方式：'+JSON.stringify(actions))
    const downloads=groups.filter(g=>actions[g]==='install')
    if (downloads.length) {
      await preflight(lock,downloads,temp)
      log('已核对 '+downloads.join('、')+' 的元数据和 uv 闭包，开始下载')
    }
    const transferred=bytes=>{downloaded+=bytes}
    const record=async(key,entry,actual)=>{
      manifest.artifacts[key]={...entry,sha256:actual.sha256,actualBytes:actual.bytes}
      await save()
    }
    for (const group of groups) {
      if (actions[group]==='keep') continue
      manifest.stage=group
      if (actions[group]==='adopt') {
        const artifacts=await adopt(lock,root,temp,group)
        manifest.groups[group]={lockSha256:groupHash(lock,group),stage:'installing',adopted:true}
        Object.assign(manifest.artifacts,artifacts)
        await save()
      } else if (actions[group]==='install') {
        manifest.groups[group]={lockSha256:groupHash(lock,group),stage:'installing'}
        await save()
        await installGroup(lock,root,temp,group,{transferred,record})
      } else if (actions[group]==='upgrade') {
        Object.assign(manifest.artifacts,await upgrade(lock,root,temp,group,{transferred,record}))
        manifest.groups[group]={lockSha256:groupHash(lock,group),stage:'installing',upgradedFrom:previous[group].lockSha256}
        await save()
      }
      const mode=GROUPS[group].gate
      if (mode) {
        manifest.gates[group]=await gate(mode,root,temp)
        manifest.groups[group].gate=GATE_VERSIONS[mode]
      }
      manifest.groups[group].stage='complete'
      await save()
      log(group+' 已完成'+(actions[group]==='upgrade' ? '：模型已更换为 '+previous[group].repo+'，'+previous[group].modelDir+' 不再使用，配置中没有指向它时可以删除' : ''))
    }
    manifest.stage='complete'
  } catch(error) {
    failure=error
    throw error
  } finally {
    try {
      if (written || !failure) {
        if (failure) manifest.failure=failure.message
        const {stdout}=await exec('/usr/bin/du',['-sk',root])
        manifest.lastRun={downloadedBytes:downloaded,installedKiB:Number(stdout.split(/\s+/)[0]),groups:actions}
        await writeManifest(receipt,manifest)
      }
    } finally {claim.close()}
  }
  return {...manifest.lastRun,stage:manifest.stage,receipt,gates:manifest.gates}
}

async function main() {
  const {groups,root=join(homedir(),'.media-look','ocr')}=parseArgs(process.argv.slice(2))
  const lock=JSON.parse(await readFile(catalogue))
  validateLock(lock)
  if (process.platform!=='darwin' || process.arch!=='arm64') throw Error('只支持 macOS arm64')
  if (![python,uv].every(file=>existsSync(file))) throw Error('需要 Homebrew 的 Python 3.13 和 uv。请先运行 brew install python@3.13 uv')
  const temp=await mkdtemp(join(tmpdir(),'ocr-lock-'))
  try {
    const {stdout}=await sandbox(offline,python,['-I','-c','import platform,sys;print(str(sys.version_info[:2]),platform.machine())'],temp)
    if(stdout.trim()!=='(3, 13) arm64') throw Error('Homebrew 的 Python 不是 3.13 arm64。请运行 brew reinstall python@3.13 后重试')
    if (!groups) {
      await preflight(lock,Object.keys(GROUPS),temp)
      console.error('已核对元数据、uv 闭包和批准的下载量。各组下载量（字节）：'+JSON.stringify(downloadSizes(lock))+
        '。使用 --install 安装 '+defaultGroups.join('、')+'，加 --with-lighton 同时安装 lighton')
      return
    }
    console.log(JSON.stringify(await install(lock,root,temp,{groups,log:text=>console.error(text)}),null,2))
  } finally {await rm(temp,{recursive:true,force:true})}
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)) main().catch(e=>{console.error(e.message);process.exitCode=1})
