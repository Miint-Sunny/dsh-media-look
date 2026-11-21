/** 用本机生成的已知文字验证两个隔离环境；任意语言或块框不合格即停止。 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createLocalOcr } from '../lib/look/ocr/local.js'
const exec=promisify(execFile)
/** sharp 在源码仓库里来自 mcp/，插件包由 App 提供，用 App 的 Electron 跑时从 App 包里取。 */
function loadSharp() {
  const bases=[new URL('../mcp/package.json',import.meta.url)]
  if (process.versions.electron) bases.push(pathToFileURL(join(dirname(process.execPath),'..','Resources','app.asar','dsh','package.json')))
  for (const base of bases) {
    try {
      return createRequire(base)('sharp')
    } catch (error) {
      if (error.code!=='MODULE_NOT_FOUND') throw error
    }
  }
  throw Error('找不到 sharp。请用 App 自带的运行时运行，见插件说明')
}
const samples=[
  ['zh','春天的花开了','PingFang SC'], ['en','April rain','Helvetica'],
  ['ja','春の花が咲いた','Hiragino Sans'], ['ko','봄에는 꽃이 핀다','Apple SD Gothic Neo'],
  ['fr','Les élèves étudient à Paris','Helvetica'],
]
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

/** 框是 LightOnOCR 的 0–1000 整页坐标，两个角必须按左上到右下排列。 */
export function hasGrounding(text) {
  for (const m of text.matchAll(/!\[[^\]\n]+\]\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/g)) {
    const [x1,y1,x2,y2]=m.slice(1).map(Number)
    if(x1<x2 && y1<y2 && x2<=1000 && y2<=1000) return true
  }
  return false
}

async function run() {
  const args=process.argv.slice(2)
  const rootIndex=args.indexOf('--root')
  const root=rootIndex===-1?join(homedir(),'.media-look','ocr'):resolve(args[rootIndex+1])
  if(rootIndex!==-1) args.splice(rootIndex,2)
  if (args.some(v=>!['--line','--layout'].includes(v)) || args.length>1) throw Error('用法：node scripts/ocr-smoke.mjs [--line|--layout] [--root OCR目录]')
  const mode=args[0], temp=await mkdtemp(join(tmpdir(),'ocr-smoke-'))
  const dir=join(root,'bench','installation-smoke')
  await mkdir(dir,{recursive:true,mode:0o700})
  const report=[], sharp=loadSharp()
  const config={cache:{dir:join(temp,'cache'),maxGB:0.5},ocr:{minScore:0.6,lowScoreRatio:0.3,maxInputPixels:16000000,
    local:{python:join(root,'venv','bin','python'),modelsDir:join(root,'paddlex'),engine:'onnxruntime',model:'small',retryModel:'small',idleSeconds:300,timeoutSeconds:120}}}
  const ocr=createLocalOcr({config})
  async function record(group, lang, expected, image, text, ms, passed) {
    report.push({group,lang,image,expected,text,ms,passed})
    await writeFile(join(dir,(mode?.slice(2)||'all')+'-results.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600})
    if (!passed) throw Error(group+' '+lang+' 门槛未通过：预期「'+expected+'」，识别「'+text+'」。报告在 '+dir)
  }
  async function generate(lang,image,prompt,expected) {
    const {stdout}=await exec('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network*)',
      join(root,'vlm-venv','bin','python'),'-I','-c',layoutRun,join(root,'models','LightOnOCR-3-0.8B'),image,prompt],
      {env:{HOME:temp,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',DO_NOT_TRACK:'1'},cwd:temp,timeout:240000,maxBuffer:1_000_000})
    const r=JSON.parse(stdout.trim().split(/\r?\n/).at(-1))
    const passed=normalize(r.text).includes(normalize(expected)) && (!prompt || hasGrounding(r.text))
    await record(prompt?'grounding':'layout',lang,expected,image,r.text,r.ms,passed)
  }
  try {
    for(const [lang,text,font] of samples) {
      const image=join(dir,lang+'.png')
      const svg='<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="360"><rect width="100%" height="100%" fill="white"/><text x="80" y="205" font-size="76" font-family="'+font+'" fill="black">'+text+'</text></svg>'
      await sharp(Buffer.from(svg)).png().withMetadata({density:400}).toFile(image)
      if (mode!=='--layout') {
        const r=await ocr.recognize(image,{lang})
        const out=r.lines.map(l=>l.text).join(' ')
        await record('line',lang,text,image,out,r.ms,normalize(out)===normalize(text) && r.lines.every(l=>l.box.some(v=>v>0)))
      }
      if (mode!=='--line' && ['zh','en','ja'].includes(lang)) {
        await generate(lang,image,'',text)
        if (lang==='en') await generate(lang,image,'grounding',text)
      }
    }
  } finally {await ocr.close();await rm(temp,{force:true,recursive:true})}
  console.log(JSON.stringify(report,null,2))
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) run().catch(e=>{console.error(e.message);process.exitCode=1})
