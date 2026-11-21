/** 安装经过批准的 CPython 3.13 arm64 wheels 和模型。无参数只检查锁和远端元数据。 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { homedir, tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { Transform, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const exec = promisify(execFile)
const python = '/opt/homebrew/bin/python3.13', uv = '/opt/homebrew/bin/uv'
const offline = '(version 1)(allow default)(deny network*)'
const approved = { line:141159127, layout:252439115, small:31664364, korean:18347141, vlm:1710000000 }
const repositories = {
  'PaddlePaddle/PP-OCRv6_small_det_onnx':'small', 'PaddlePaddle/PP-OCRv6_small_rec_onnx':'small',
  'PaddlePaddle/PP-OCRv5_mobile_det_onnx':'korean', 'PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx':'korean',
  'lightonai/LightOnOCR-3-0.8B':'vlm',
}
const vlmFiles = ['chat_template.jinja','config.json','generation_config.json','merges.txt','model.safetensors',
  'preprocessor_config.json','processor_config.json','tokenizer.json','tokenizer_config.json','vocab.json']
const roots = {line:['paddleocr==3.7.0','onnxruntime==1.31.1'], layout:['mlx-vlm==0.7.11']}
const pin = w => w.name + '==' + w.version
const origin = m => 'https://huggingface.co/' + m.repo + '/resolve/' + m.revision + '/'
const catalogue = new URL('./ocr-install-lock.json',import.meta.url)
const fingerprint = text => createHash('sha256').update(text).digest('hex')

/** 核对授权的两个环境、仓库、推理文件和每组体积。 */
export function validateLock(lock) {
  const sizes = Object.fromEntries(Object.keys(approved).map(k=>[k,0]))
  function add(group, f) {
    if (!Number.isSafeInteger(f.bytes) || f.bytes < 1) throw Error('文件大小无效')
    sizes[group] += f.bytes
  }
  if (lock.python !== '3.13' || lock.platform !== 'macOS arm64') throw Error('需要 CPython 3.13 macOS arm64')
  for (const [group,count] of [['line',67],['layout',73]]) {
    const files = lock.wheels[group]
    if (files.length !== count || new Set(files.map(f=>f.name)).size !== count) throw Error('批准的 wheel 数量为 '+count)
    for (const w of files) {
      if (!/^[a-z0-9][\w.\-+]*\.whl$/i.test(w.filename) || !/^[a-z0-9-]+$/.test(w.name) ||
          !/^[\da-z.]+$/.test(w.version) || !/^[a-f0-9]{64}$/.test(w.sha256) ||
          new URL(w.url).origin !== 'https://files.pythonhosted.org' || !w.url.endsWith('/'+w.filename) ||
          /^(paddlepaddle|paddle2onnx)/.test(w.name) ||
          (group === 'layout' ? w.name === 'opencv-contrib-python' : w.name === 'opencv-python')) throw Error('未批准的 wheel：'+w.filename)
      add(group,w)
    }
    for (const r of roots[group]) if (!files.some(w=>pin(w)===r)) throw Error('缺少批准的 wheel：'+r)
  }
  if (lock.models.length !== 5 || new Set(lock.models.map(m=>m.repo)).size !== 5) throw Error('模型清单不完整')
  for (const m of lock.models) {
    if (!Object.hasOwn(repositories,m.repo) || repositories[m.repo] !== m.group || !/^[a-f0-9]{40}$/.test(m.revision)) throw Error('未批准的模型：'+m.repo)
    const expected = m.group === 'vlm' ? vlmFiles : ['inference.onnx','inference.yml',...(m.group==='small'?['inference.json']:[])]
    if (m.files.length !== expected.length || !expected.every(n=>m.files.some(f=>f.filename===n))) throw Error('模型文件清单不匹配：'+m.repo)
    for (const f of m.files) {
      if (!(f.sha256 ? /^[a-f0-9]{64}$/.test(f.sha256) : /^[a-f0-9]{40}$/.test(f.gitBlobSha1))) throw Error('模型缺少校验值')
      add(m.group,f)
    }
  }
  for (const [group,bytes] of Object.entries(sizes)) if (bytes > 1.2*approved[group]) throw Error(group+' 下载量超过批准值 20%')
  return sizes
}

async function metadata(url,limit=3_000_000) {
  const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000)})
  if (!response.ok) throw Error('元数据请求失败 '+response.status+' '+new URL(url).pathname)
  const chunks=[]; let size=0
  for await (const part of response.body) {
    size += part.length
    if (size>limit) throw Error('元数据超出上限')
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

async function verifySources(lock) {
  const wheels=[...new Map(Object.values(lock.wheels).flat().map(w=>[w.url,w])).values()]
  await each(wheels,async w=>{
    const release=JSON.parse(await metadata('https://pypi.org/pypi/'+w.name+'/'+w.version+'/json'))
    if (!release.urls.some(f=>!f.yanked && f.filename===w.filename && f.url===w.url && f.size===w.bytes && f.digests.sha256===w.sha256))
      throw Error('PyPI 元数据与锁不符：'+w.filename)
  })
  await each(lock.models,async m=>{
    const list=JSON.parse(await metadata('https://huggingface.co/api/models/'+m.repo+'/tree/'+m.revision))
    for (const f of m.files) {
      const row=list.find(x=>x.type==='file' && x.path===f.filename)
      if (!row || row.size!==f.bytes || (f.sha256 ? row.lfs?.oid!==f.sha256 : row.oid!==f.gitBlobSha1))
        throw Error('模型元数据与锁不符：'+m.repo+'/'+f.filename)
    }
  })
}

function isolated(home) {
  return {HOME:home,PATH:'/opt/homebrew/bin:/usr/bin:/bin',LANG:'en_US.UTF-8',UV_NO_CONFIG:'1',UV_PYTHON_DOWNLOADS:'never',
    HF_HUB_OFFLINE:'1',PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK:'True',TRANSFORMERS_OFFLINE:'1',DO_NOT_TRACK:'1',
    // uv 只连本机索引；不绕开时它会去连系统代理，被沙箱拒绝。
    NO_PROXY:'127.0.0.1,localhost'}
}
const sandbox = (policy,cmd,args,home) => exec('/usr/bin/sandbox-exec',['-p',policy,cmd,...args],{env:isolated(home),cwd:home,maxBuffer:2_000_000,timeout:300000})

// uv can reach only this loopback index. Wheel content and unlisted names are never served.
async function compile(group, wheels, temp) {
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
    const port=server.address().port, input=join(temp,group+'.in'), output=join(temp,group+'.txt')
    await writeFile(input,roots[group].join('\n')+'\n')
    await sandbox(offline+'(allow network-outbound (remote tcp "localhost:'+port+'"))',uv,
      ['pip','compile','--no-cache','--only-binary',':all:','--no-config','--no-annotate','--no-header','--no-python-downloads',
        '--python',python,'--default-index','http://127.0.0.1:'+port+'/simple','-o',output,input],temp)
    const actual=(await readFile(output,'utf8')).trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean).sort()
    const expected=wheels.map(pin).sort()
    if (JSON.stringify(actual)!==JSON.stringify(expected)) throw Error('uv 依赖闭包与已批准的锁不一致：'+group)
  } catch(e) {throw firstError || e}
  finally {await new Promise(ok=>server.close(ok))}
}

function digestCounter(expected,onBytes) {
  const sha=createHash('sha256'), git=expected.gitBlobSha1 ? createHash('sha1').update('blob '+expected.bytes+'\0') : null
  let bytes=0
  const count=new Transform({transform(chunk,_,next){
    bytes+=chunk.length
    onBytes?.(chunk.length)
    if (bytes>expected.bytes) {next(Error('文件超过锁定大小'));return}
    sha.update(chunk);git?.update(chunk);next(null,chunk)
  }})
  const finish=()=>{
    const sha256=sha.digest('hex')
    if (bytes!==expected.bytes || (expected.sha256 && sha256!==expected.sha256) || (git && git.digest('hex')!==expected.gitBlobSha1))
      throw Error('下载大小或哈希不符：'+expected.filename)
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
    if (length!==null && Number(length)!==f.bytes) {await res.body.cancel();throw Error('下载前响应体积与锁定值不符：'+f.filename)}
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

async function install(lock,root,temp,lockHash) {
  await mkdir(root,{recursive:true,mode:0o700})
  if (await realpath(root)!==root) throw Error('安装目录不能经过符号链接')
  const claim=new DatabaseSync(join(root,'.install-lock.sqlite'))
  try {claim.exec('BEGIN IMMEDIATE')}
  catch(error) {claim.close();throw Error('不能取得 OCR 安装锁：'+error.message)}
  const receipt=join(root,'manifest.json')
  let manifest, owned=false, downloaded=0
  try {
    try {manifest=JSON.parse(await readFile(receipt,'utf8'))} catch(e){if(e.code!=='ENOENT') throw e}
    if (manifest && manifest.lockSha256!==lockHash) throw Error('安装目录已有不同的清单，停止')
    if (!manifest) {
      for (const name of ['venv','vlm-venv','wheels','models','paddlex']) {
        try {await lstat(join(root,name)); throw Error('安装目录已有未登记的内容：'+name)}
        catch(e){if(e.code!=='ENOENT') throw e}
      }
      manifest={lockSha256:lockHash,python,artifacts:{},gates:{}}
      await writeManifest(receipt,manifest)
    }
    owned=true
    const transferred=bytes=>{downloaded+=bytes}
    delete manifest.failure
    for (const group of ['line','layout']) {
      manifest.stage=group
      const wheels=lock.wheels[group], wheelDir=join(root,'wheels',group)
      const venv=join(root,group==='line'?'venv':'vlm-venv')
      const models=lock.models.filter(m=>(m.group==='vlm')===(group==='layout'))
      for (const w of wheels) {
        const actual=await acquire(join(wheelDir,w.filename),w,w.url,false,transferred)
        manifest.artifacts[group+'/'+w.filename]={...w,sha256:actual.sha256,actualBytes:actual.bytes}
        await writeManifest(receipt,manifest)
      }
      const requirements=join(temp,group+'-hashes.txt')
      await writeFile(requirements,wheels.map(w=>pin(w)+' --hash=sha256:'+w.sha256).join('\n')+'\n')
      try {await access(join(venv,'bin','python'))}
      catch(e){if(e.code!=='ENOENT') throw e;await sandbox(offline,uv,['venv','--offline','--no-python-downloads','--python',python,venv],temp)}
      await sandbox(offline,uv,['pip','install','--offline','--no-index','--only-binary',':all:','--no-deps','--require-hashes',
        '--python',join(venv,'bin','python'),'--find-links',wheelDir,'-r',requirements],temp)
      await sandbox(offline,uv,['pip','check','--python',join(venv,'bin','python')],temp)
      if (group==='line') await sandbox(offline,join(venv,'bin','python'),['-I','-c','import paddleocr,onnxruntime; import importlib.util; assert importlib.util.find_spec("paddle") is None'],temp)
      for (const m of models) {
        const dir=m.group==='vlm'?join(root,'models',m.repo.split('/')[1]):join(root,'paddlex','official_models',m.repo.split('/')[1])
        for (const f of m.files) {
          const url=origin(m)+f.filename, actual=await acquire(join(dir,f.filename),f,url,true,transferred)
          manifest.artifacts[m.repo+'/'+f.filename]={...f,repo:m.repo,revision:m.revision,url,sha256:actual.sha256,actualBytes:actual.bytes}
          await writeManifest(receipt,manifest)
        }
      }
      await writeManifest(receipt,manifest)
      const smoke=fileURLToPath(new URL('./ocr-smoke.mjs',import.meta.url))
      // 用 App 自带的 Electron 跑时，子进程也要留在 Node 模式，否则会打开一个 App。
      const env=process.versions.electron?{...isolated(temp),ELECTRON_RUN_AS_NODE:'1'}:isolated(temp)
      const {stdout}=await exec(process.execPath,[smoke,'--'+group,'--root',root],{env,cwd:temp,timeout:900000,maxBuffer:2_000_000})
      manifest.gates[group]=JSON.parse(stdout)
      await writeManifest(receipt,manifest)
    }
    manifest.stage='complete'
  } catch (error) {
    if (owned) manifest.failure=error.message
    throw error
  } finally {
    try {
      if (owned) {
        const {stdout}=await exec('/usr/bin/du',['-sk',root])
        manifest.lastRun={downloadedBytes:downloaded,installedKiB:Number(stdout.split(/\s+/)[0])}
        await writeManifest(receipt,manifest)
        console.log(JSON.stringify({...manifest.lastRun,stage:manifest.stage,receipt,gates:manifest.gates},null,2))
      }
    } finally {claim.close()}
  }
}

async function main() {
  const args=process.argv.slice(2)
  if (args.length>1 || (args.length && !['--preflight','--install'].includes(args[0]))) throw Error('用法：node scripts/install-ocr.mjs [--preflight|--install]')
  const source=await readFile(catalogue), lock=JSON.parse(source), sizes=validateLock(lock)
  if (process.platform!=='darwin' || process.arch!=='arm64') throw Error('只支持 macOS arm64')
  const temp=await mkdtemp(join(tmpdir(),'ocr-lock-'))
  try {
    const {stdout}=await sandbox(offline,python,['-I','-c','import platform,sys;print(str(sys.version_info[:2]),platform.machine())'],temp)
    if(stdout.trim()!=='(3, 13) arm64') throw Error('需要本机已有的 Homebrew Python 3.13 arm64')
    await verifySources(lock)
    for (const [group,wheels] of Object.entries(lock.wheels)) await compile(group,wheels,temp)
    console.error('已核对元数据、uv 闭包和各组下载预算',JSON.stringify(sizes))
    if (args[0]==='--install') await install(lock,join(homedir(),'.media-look','ocr'),temp,fingerprint(source))
  } finally {await rm(temp,{recursive:true,force:true})}
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) main().catch(e=>{console.error(e.message);process.exitCode=1})
