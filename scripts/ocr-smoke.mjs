/** 按组验证已装好的隔离环境：文字行识别、LightOnOCR-3 和 PaddleOCR-VL（PaddleOCR-VL-1.8）都用本机生成的已知文字；PaddleOCR-VL 另查服务的口令和 worker 的沙箱规则。任一项不合格即停止。 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createConfig } from '../lib/config.js'
import { createLocalOcr } from '../lib/look/ocr/local.js'
import { createPaddleVl, workerProfile } from '../lib/look/ocr/paddle-vl-engine.js'
const exec=promisify(execFile)
/** sharp 和 schemastery 在源码仓库里来自 mcp/，插件包由 App 提供，用 App 的 Electron 跑时从 App 包里取。 */
function loadPeer(name) {
  const bases=[new URL('../mcp/package.json',import.meta.url)]
  if (process.versions.electron) bases.push(pathToFileURL(join(dirname(process.execPath),'..','Resources','app.asar','dsh','package.json')))
  for (const base of bases) {
    try {
      return createRequire(base)(name)
    } catch (error) {
      if (error.code!=='MODULE_NOT_FOUND') throw error
    }
  }
  throw Error('未找到 '+name+'。请用 App 自带的运行时运行，见插件说明')
}
const samples=[
  ['zh','春天的花开了','PingFang SC'], ['en','April rain','Helvetica'],
  ['ja','春の花が咲いた','Hiragino Sans'], ['ko','봄에는 꽃이 핀다','Apple SD Gothic Neo'],
  ['fr','Les élèves étudient à Paris','Helvetica'],
]
/**
 * 每种门槛的版本。改了一种门槛检查的内容（样张、合格条件）就把它的版本加一：install-ocr.mjs 记下每组通过的版本，
 * 已装好的组遇到版本不同时只重跑门槛。line 和 lighton 的第 1 版就是前一版脚本的 --line 和 --layout。
 * paddle-vl 的第 1 版只查 worker 的沙箱规则；第 2 版先用中、英、日三张样张跑解析，再查服务的口令和 worker 的沙箱规则。
 */
export const GATE_VERSIONS={line:1,lighton:1,'paddle-vl':2}
const modes=Object.keys(GATE_VERSIONS).map(mode=>'--'+mode)
const usage='用法：node scripts/ocr-smoke.mjs '+modes.join('|')+' [--root OCR目录] [--out 结果目录]'
const normalize=s=>s.normalize('NFC').replace(/\s+/gu,'').toLowerCase()

const layoutRun=String.raw`
import json, sys, time
import mlx.core as mx
from mlx_vlm import load, generate
from mlx_vlm.prompt_utils import apply_chat_template
from mlx_vlm.utils import load_config
from PIL import Image
directory, path, prompt = sys.argv[1:]
started = time.monotonic()
mx.random.seed(42)
model, processor = load(directory)
template = apply_chat_template(processor, load_config(directory), prompt, num_images=1, enable_thinking=False)
with Image.open(path) as img:
    result = generate(model, processor, template, [img.convert("RGB")], max_tokens=384, temperature=0.2, top_p=0.9, verbose=False)
text = result if isinstance(result, str) else result.text
print(json.dumps(dict(text=text, ms=round((time.monotonic()-started)*1000)), ensure_ascii=False))
`

const connectRun=String.raw`
import json, socket, sys
def attempt(target):
    host, port = target.rsplit(":", 1)
    s = socket.socket()
    s.settimeout(5)
    try:
        s.connect((host, int(port)))
        return "connected"
    except PermissionError:
        return "denied"
    except OSError as error:
        return type(error).__name__
    finally:
        s.close()
print(json.dumps([attempt(t) for t in sys.argv[1:]]))
`

/** 框是 LightOnOCR 的 0–1000 整页坐标，两个角必须按左上到右下排列。 */
export function hasGrounding(text) {
  for (const m of text.matchAll(/!\[[^\]\n]+\]\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g)) {
    const [x1,y1,x2,y2]=m.slice(1).map(Number)
    if(x1<x2 && y1<y2 && x2<=1000 && y2<=1000) return true
  }
  return false
}

async function listen(server) {
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)})
  return server.address().port
}

/**
 * 在 PaddleOCR-VL worker 的沙箱规则（引擎实际用的 workerProfile）下用 python 连三个地址：规则放行的本机端口应连上，本机另一个端口和 remote 应被沙箱拒绝。
 * @param {string} python 要放进沙箱的解释器。
 * @param {string} temp 子进程的主目录和工作目录。
 * @param {{remote?:string}} options remote 是应被拒绝的外网地址，默认 1.1.1.1:443。
 * @returns {Promise<{rule:string,targets:object,passed:boolean}>} 每个地址的结果（connected、denied 或错误类型）和是否合格。
 */
export async function checkWorkerRule(python, temp, {remote='1.1.1.1:443'}={}) {
  const allowed=createServer(socket=>socket.end()), closed=createServer()
  try {
    const port=await listen(allowed), other=await listen(closed)
    await new Promise(ok=>closed.close(ok))
    const targets=['127.0.0.1:'+port,'127.0.0.1:'+other,remote]
    const {stdout}=await exec('/usr/bin/sandbox-exec',['-p',workerProfile(port),python,'-I','-B','-c',connectRun,...targets],
      {env:{PATH:'/usr/bin:/bin',HOME:temp,LANG:'en_US.UTF-8'},cwd:temp,timeout:60000,maxBuffer:100_000})
    const results=JSON.parse(stdout.trim().split(/\r?\n/).at(-1))
    return {rule:'worker',targets:Object.fromEntries(targets.map((t,i)=>[t,results[i]])),
      passed:results[0]==='connected' && results[1]==='denied' && results[2]==='denied'}
  } finally {
    if (allowed.listening) await new Promise(ok=>allowed.close(ok))
    if (closed.listening) await new Promise(ok=>closed.close(ok))
  }
}

/**
 * 不带口令请求本进程起的 PaddleOCR-VL 服务：GET /health 和 POST /v1/chat/completions 都应被拒绝（mlx_vlm 0.7.11 回 401），
 * ps 看到的服务参数里也不应有 --api-key。服务是本进程启动的 sandbox-exec 换成的 Python，按父进程号和启动器的文件名找。
 * @returns {Promise<{rule:string,requests:object,keyInArgs:boolean,passed:boolean}>} 两个请求的状态码、参数里有没有口令和是否合格。
 */
async function checkServerKey() {
  const {stdout}=await exec('/bin/ps',['-axo','pid=,ppid=,args='],{maxBuffer:8_000_000})
  const line=stdout.split('\n').find(row=>Number(row.trim().split(/\s+/)[1])===process.pid && row.includes('paddle_vl_server.py'))
  const port=Number(/--port (\d+)/.exec(line??'')?.[1])
  if (!port) throw Error('未找到本次启动的 PaddleOCR-VL 服务进程')
  const status=(method,path)=>new Promise((ok,fail)=>{
    const sent=httpRequest({host:'127.0.0.1',port,path,method,agent:false,headers:{'content-type':'application/json'}},response=>{response.resume();ok(response.statusCode)})
    sent.once('error',fail)
    sent.end(method==='POST'?JSON.stringify({model:'probe',messages:[{role:'user',content:'ping'}]}):undefined)
  })
  const requests={'GET /health':await status('GET','/health'),'POST /v1/chat/completions':await status('POST','/v1/chat/completions')}
  const keyInArgs=line.includes('--api-key')
  return {rule:'server',requests,keyInArgs,passed:Object.values(requests).every(code=>code===401) && !keyInArgs}
}

async function run() {
  const args=process.argv.slice(2)
  const option=name=>{
    const at=args.indexOf(name)
    if(at===-1) return
    if(!args[at+1] || args[at+1].startsWith('--')) throw Error(usage)
    return resolve(args.splice(at,2)[1])
  }
  const root=option('--root')??join(homedir(),'.media-look','ocr'), dir=option('--out')??join(root,'bench','installation-smoke')
  if (args.length!==1 || !modes.includes(args[0])) throw Error(usage)
  const mode=args[0].slice(2)
  await mkdir(dir,{recursive:true,mode:0o700})
  const report=[]
  let ocr, paddle, paddleSettings
  async function record(row, failure) {
    report.push(row)
    await writeFile(join(dir,mode+'-results.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600})
    if (!row.passed) throw Error(failure+'。报告在 '+dir)
  }
  async function sample(group, lang, expected, image, text, ms, passed) {
    await record({group,lang,image,expected,text,ms,passed},group+' '+lang+' 验收检查未通过：预期“'+expected+'”，识别“'+text+'”')
  }
  async function generate(lang,image,prompt,expected) {
    const {stdout}=await exec('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network*)',
      join(root,'vlm-venv','bin','python'),'-I','-c',layoutRun,join(root,'models','LightOnOCR-3-0.8B'),image,prompt],
      {env:{HOME:temp,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',DO_NOT_TRACK:'1'},cwd:temp,timeout:240000,maxBuffer:1_000_000})
    const r=JSON.parse(stdout.trim().split(/\r?\n/).at(-1))
    const passed=normalize(r.text).includes(normalize(expected)) && (!prompt || hasGrounding(r.text))
    await sample(prompt?'grounding':'layout',lang,expected,image,r.text,r.ms,passed)
  }
  /** 一张样张走插件的 PaddleOCR-VL 引擎：要出字、有块框，每个块请求都带配置的输出上限，且没有一个因达到上限结束。 */
  async function parse(lang,image,expected) {
    const r=await paddle.recognize(image,{page:1})
    const boxed=r.blocks.some(b=>b.box[2]>b.box[0] && b.box[5]>b.box[1])
    const calls=r.calls.length>0 && r.calls.every(c=>c.finish!=='length' && c.maxTokens===paddleSettings.maxBlockTokens)
    await record({group:'paddle-vl',lang,image,expected,text:r.text,model:r.model,ms:r.ms,cold:r.cold,...(r.startup?{startup:r.startup}:{}),attempts:r.attempts,
      blocks:r.blocks.length,calls:r.calls,passed:normalize(r.text).includes(normalize(expected)) && boxed && calls},
    'paddle-vl '+lang+' 验收检查未通过：预期“'+expected+'”，识别“'+r.text+'”，块 '+r.blocks.length+' 个，块请求 '+JSON.stringify(r.calls))
  }
  const temp=await mkdtemp(join(tmpdir(),'ocr-smoke-'))
  try {
    if (mode==='line') ocr=createLocalOcr({config:{cache:{dir:join(temp,'cache'),maxGB:0.5},ocr:{minScore:0.6,lowScoreRatio:0.3,maxInputPixels:16000000,
      local:{python:join(root,'venv','bin','python'),modelsDir:join(root,'paddlex'),engine:'onnxruntime',model:'small',retryModel:'small',idleSeconds:300,timeoutSeconds:120}}},
      logger:{warn:message=>console.error(message)}})
    if (mode==='paddle-vl') {
      // 门槛和插件用同一组默认值：从配置定义里取，只把四个路径换到 --root 下。
      const defaults=createConfig(loadPeer('@deepseek-ai/schemastery')).resolveConfig({})
      paddleSettings={...defaults.ocr.layout['paddle-vl'],python:join(root,'paddle-vl','venv','bin','python'),serverPython:join(root,'vlm-venv','bin','python'),
        modelDir:join(root,'paddle-vl','models','PaddleOCR-VL-1.8'),layoutModelDir:join(root,'paddle-vl','models','PP-DocLayoutV3')}
      paddle=createPaddleVl({settings:paddleSettings,killGraceMs:defaults.process.killGraceMs,tmpDir:join(temp,'paddle-vl'),logger:{warn:message=>console.error(message)}})
    }
    if (paddle) {
      const check=await paddle.available()
      if (!check.ok) throw Error(check.reason)
    }
    const sharp=loadPeer('sharp')
    for(const [lang,text,font] of samples) {
      if (mode!=='line' && !['zh','en','ja'].includes(lang)) continue
      const image=join(dir,lang+'.png')
      const svg='<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="360"><rect width="100%" height="100%" fill="white"/><text x="80" y="205" font-size="76" font-family="'+font+'" fill="black">'+text+'</text></svg>'
      await sharp(Buffer.from(svg)).png().withMetadata({density:400}).toFile(image)
      if (mode==='line') {
        const r=await ocr.recognize(image,{lang})
        const out=r.lines.map(l=>l.text).join(' ')
        await sample('line',lang,text,image,out,r.ms,normalize(out)===normalize(text) && r.lines.every(l=>l.box.some(v=>v>0)))
      } else if (mode==='lighton') {
        await generate(lang,image,'',text)
        if (lang==='en') await generate(lang,image,'grounding',text)
      } else await parse(lang,image,text)
    }
    if (paddle) {
      const key=await checkServerKey()
      await record({group:'auth',...key},'PaddleOCR-VL 服务的鉴权检查未通过：'+JSON.stringify({requests:key.requests,keyInArgs:key.keyInArgs}))
      const check=await checkWorkerRule(paddleSettings.python,temp)
      await record({group:'sandbox',...check},'PaddleOCR-VL worker 的沙箱规则检查未通过：'+JSON.stringify(check.targets))
    }
  } finally {
    try { await ocr?.close() }
    finally {
      try { await paddle?.close() }
      finally { await rm(temp,{force:true,recursive:true}) }
    }
  }
  console.log(JSON.stringify(report,null,2))
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)) run().catch(e=>{console.error(e.message);process.exitCode=1})
