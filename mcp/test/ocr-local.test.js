import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytecodePython, bytecodeVenv, pycache } from './fixtures/bytecode-venv.mjs'

const worker = String.raw`
const readline = require('node:readline')
let busy = false
readline.createInterface({input:process.stdin}).on('line', async line => {
  const {id,image,lang,model} = JSON.parse(line)
  if (busy || image.includes('crash')) process.exit(7)
  busy = true
  if (image.includes('hang')) return
  await new Promise(r => setTimeout(r, 15))
  let lines = [{text:lang+' '+model,score:image.includes('low') && model==='small' ? 0.3 : 0.99,box:[0,1,9,1,9,6,0,6]}]
  if (model==='small' && /empty|blank/.test(image)) lines=[]
  console.log(JSON.stringify({id,width:10,height:8,lines,blank:image.includes('blank'),ms:15}))
  busy = false
})`
async function models(config, names) {
  for (const n of names) {
    const path = join(config.ocr.local.modelsDir, 'official_models', n+'_onnx')
    await mkdir(path,{recursive:true})
    for (const name of ['inference.onnx','inference.yml',...(n.startsWith('PP-OCRv6') ? ['inference.json'] : [])]) await writeFile(join(path,name),'fixture')
  }
}
async function example(t, opts={}) {
  const {createLocalOcr} = await import('../../lib/look/ocr/local.js')
  const dir = await mkdtemp(join(tmpdir(),'ocr-test-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const config = {cache:{dir:join(dir,'cache'),maxGB:1,ttlDays:14},ocr:{minScore:0.6,lowScoreRatio:0.3,maxInputPixels:10000,local:{python:process.execPath,modelsDir:join(dir,'paddlex'),engine:'onnxruntime',model:'small',retryModel:'medium',timeoutSeconds:600,idleSeconds:3,...opts}}}
  await models(config,['PP-OCRv6_small_det','PP-OCRv6_small_rec','PP-OCRv5_mobile_det','korean_PP-OCRv5_mobile_rec'])
  const children=[], speeds=[]
  const make=()=>createLocalOcr({config,recordSpeed:row=>speeds.push(row),spawn:(cmd,args,options)=>{
    assert.equal(cmd,'/usr/bin/sandbox-exec')
    assert.match(args[1],/deny network\*/)
    assert.ok(!Object.keys(options.env).some(n=>/key|token|secret/i.test(n)))
    assert.equal(options.env.HF_HUB_OFFLINE,'1')
    assert.equal(options.env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK,'True')
    const child=process.platform==='darwin' ? spawn(cmd,[...args.slice(0,2),process.execPath,'-e',worker],options) : spawn(process.execPath,['-e',worker],options)
    children.push(child)
    return child
  }})
  const ocr=make()
  t.after(()=>ocr.close())
  async function img(name) { const p=join(dir,name+'.png');await writeFile(p,name);return p }
  return {ocr,config,img,children,speeds,make}
}

test('识别请求串行使用同一个进程，记录像素框和实际用时',async t=>{
  const {ocr,img,children,speeds}=await example(t)
  assert.deepEqual(await ocr.available(),{ok:true})
  const a=await img('a'),b=await img('b')
  const [x,y]=await Promise.all([ocr.recognize(a,{lang:'fr'}),ocr.recognize(b,{lang:'ko'})])
  assert.deepEqual(x.lines,[{text:'fr small',score:0.99,box:[0,1,9,1,9,6,0,6]}])
  assert.equal(y.lines[0].text,'ko small')
  assert.equal(children.length,1)
  assert.deepEqual(speeds.map(r=>[r.lang,r.ms]),[['fr',15],['ko',15]])
})

test('只有非空白零行或低分才升档，同页缓存跨实例复用',async t=>{
  const {ocr,config,img,speeds,children,make}=await example(t)
  await models(config,['PP-OCRv6_medium_det','PP-OCRv6_medium_rec'])
  for(const [page,model] of [['low','medium'],['empty','medium'],['blank',null]]) {
    const result=await ocr.recognize(await img(page),{lang:'en'})
    assert.equal(result.lines[0]?.text??null,model ? 'en '+model : null)
  }
  assert.deepEqual(speeds.map(r=>r.model),['small','medium','small','medium','small'])
  await ocr.close()
  const next=make();t.after(()=>next.close())
  assert.equal((await next.recognize(await img('low'),{lang:'en'})).lines[0].text,'en medium')
  assert.equal(children.length,1)
})

test('未安装升档模型保留已有结果，缺基础模型说明安装方法；说明列出缺的项，不写本机路径',async t=>{
  const {ocr,config,img}=await example(t)
  const r=await ocr.recognize(await img('low'))
  assert.equal(r.lines[0].score,0.3)
  assert.deepEqual(r.notes,['高精度识别模型 medium 不可用。本机 OCR 不可用（缺少 PP-OCRv6_medium_det_onnx 的 inference.yml、PP-OCRv6_medium_det_onnx 的 inference.onnx、PP-OCRv6_medium_det_onnx 的 inference.json、'+
    'PP-OCRv6_medium_rec_onnx 的 inference.yml、PP-OCRv6_medium_rec_onnx 的 inference.onnx、PP-OCRv6_medium_rec_onnx 的 inference.json）。需经用户批准后，按插件 README 的“本机 OCR 和版面解析”一节，在插件目录中运行 scripts/install-ocr.mjs --install'])
  await rm(join(config.ocr.local.modelsDir,'official_models','PP-OCRv6_small_det_onnx'),{recursive:true})
  const missing=(await ocr.available()).reason
  assert.equal(missing,'本机 OCR 不可用（缺少 PP-OCRv6_small_det_onnx 的 inference.yml、PP-OCRv6_small_det_onnx 的 inference.onnx、PP-OCRv6_small_det_onnx 的 inference.json）。需经用户批准后，按插件 README 的“本机 OCR 和版面解析”一节，在插件目录中运行 scripts/install-ocr.mjs --install')
  const {createLocalOcr}=await import('../../lib/look/ocr/local.js')
  const unset=createLocalOcr({config:{...config,ocr:{...config.ocr,local:{...config.ocr.local,python:join(config.ocr.local.modelsDir,'missing','python')}}}})
  t.after(()=>unset.close())
  const python=(await unset.available()).reason
  assert.match(python,/^本机 OCR 不可用（缺少 ocr\.local\.python 指向的 Python、PP-OCRv6_small_det_onnx 的 inference\.yml、/)
  // 说明会进给模型的文字，本机路径里可能有用户名。
  for(const text of [...r.notes,missing,python]) assert.equal(text.includes(config.ocr.local.modelsDir),false,text)
})

test('文字行识别的 worker 找不到模型时说明安装要加 --install，只写模型目录名，不写路径（系统 python3 -I）',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ocr-worker-models-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const script=fileURLToPath(new URL('../../lib/look/ocr/paddle_worker.py',import.meta.url))
  // 只运行 pipeline_for：它在导入 PaddleOCR 之前先查模型文件，系统 Python 不装 PaddleOCR 也能走到这一步。
  const probe=spawnSync('python3',['-I','-c','import runpy,sys\ntry:\n    runpy.run_path(sys.argv[1])["pipeline_for"]("en","small")\nexcept ValueError as error:\n    print(error)',script],
    {encoding:'utf8',env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin',MEDIA_LOOK_OCR_ENGINE:'onnxruntime',PADDLE_PDX_CACHE_HOME:dir}})
  assert.equal(probe.stdout.trim(),'缺少本机模型 PP-OCRv6_small_det_onnx，需经用户批准后，按插件 README 的“本机 OCR 和版面解析”一节，在插件目录中运行 scripts/install-ocr.mjs --install',probe.stderr)
})

test('崩溃只重试一次，失败后下一页仍能识别',async t=>{
  const {ocr,img,children}=await example(t)
  await assert.rejects(ocr.recognize(await img('crash')),/退出|崩溃/)
  assert.equal(children.length,2)
  assert.equal((await ocr.recognize(await img('good'))).lines[0].text,'auto small')
})

test('超时终止当前进程，下一次请求完成后闲置退出',{timeout:120000},async t=>{
  // 接管请求的时限定时器，发出请求后由用例触发，结果与 worker 启动快慢无关。时长取别处没有用到的值。
  const seconds=617,real=globalThis.setTimeout
  let expire
  t.mock.method(globalThis,'setTimeout',(callback,ms,...args)=>{
    if(ms!==seconds*1000) return real(callback,ms,...args)
    expire=callback
    return real(()=>{},0)
  })
  const {ocr,img,children}=await example(t,{timeoutSeconds:seconds,idleSeconds:0.3})
  const hung=assert.rejects(ocr.recognize(await img('hang')),/超时/)
  for(const deadline=Date.now()+20000;!expire;) {
    assert.ok(Date.now()<deadline,'应已设置请求时限')
    await new Promise(resolve=>real(resolve,5))
  }
  expire()
  await hung
  assert.equal(children.length,1)
  await ocr.recognize(await img('good'))
  await once(children[1],'close')
  assert.equal(children.length,2)
})

test('已取消的请求不启动进程',async t=>{
  const {ocr,img,children}=await example(t)
  await assert.rejects(ocr.recognize(await img('aborted'),{signal:AbortSignal.abort()}),/abort/i)
  assert.equal(children.length,0)
})

test('一页卡住时，取消排在后面的请求能立即返回',async t=>{
  const {ocr,img,children}=await example(t)
  const canceled=new AbortController(), active=new AbortController()
  const first=ocr.recognize(await img('hang'),{signal:active.signal})
  const rejected=assert.rejects(first,/abort/i)
  while (!children.length) await new Promise(resolve=>setTimeout(resolve,5))
  const queued=ocr.recognize(await img('good'),{signal:canceled.signal})
  canceled.abort()
  try {
    const outcome=await Promise.race([queued.then(()=>'resolved',()=>'canceled'),new Promise(resolve=>setTimeout(()=>resolve('still waiting'),20000).unref())])
    assert.equal(outcome,'canceled')
  } finally {active.abort(); await rejected}
})

test('grounding 门槛只接受有面积、在页面内的框',async()=>{
  const {hasGrounding}=await import('../../scripts/ocr-smoke.mjs')
  assert.equal(hasGrounding('![text](10,20,900,300)\nApril rain'),true)
  for(const text of ['April rain','![1](30,30,10,60)','![text](10,30,10,60)','![text](10,20,1200,300)']) assert.equal(hasGrounding(text),false)
})

test('Python worker 拒绝远程输入，在逐行报错后继续响应并在 stdin 关闭时退出；报错写成「异常类型: 原文」',async()=>{
  const child=spawn('python3',['-I',fileURLToPath(new URL('../../lib/look/ocr/paddle_worker.py',import.meta.url))],{stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin'}})
  let output=''
  child.stdout.on('data',chunk=>{output+=chunk})
  const closed=once(child,'close')
  child.stdin.end('not json\n'+JSON.stringify({id:'url',image:'https://example.invalid/no.png',lang:'en',model:'small'})+'\n')
  assert.equal((await closed)[0],0)
  const [bad,remote]=output.trim().split('\n').map(JSON.parse)
  assert.equal(bad.id,null)
  assert.match(bad.error,/^JSONDecodeError: /)
  assert.equal(remote.id,'url')
  assert.equal(remote.error,'ValueError: 只接受本地 PNG 文件')
})

// 下面的进程经真的 /usr/bin/sandbox-exec 启动，Python 用会写字节码的那一个；两样缺一样就跳过。
const sandboxed=process.platform==='darwin' && spawnSync('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)','/usr/bin/true']).status===0
const writer=bytecodePython()
const bytecodeSkip=!sandboxed?'无法运行 /usr/bin/sandbox-exec，例如测试本身在沙箱里，sandbox-exec 不能嵌套':!writer?'没有在 -I 下默认写字节码的 Python（macOS 自带的 /usr/bin/python3 不写），测不出 -B':false

test('文字行识别的 Python 带 -B 启动：识别过一页后 venv 里没有 __pycache__',{skip:bytecodeSkip,timeout:60000},async t=>{
  const {createLocalOcr}=await import('../../lib/look/ocr/local.js')
  const dir=await mkdtemp(join(tmpdir(),'ocr-bytecode-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  // worker 先导入 PIL；假的 PIL 是空包，导入 Image 时报错，在这之前 PIL 已经编译过一次。
  const venv=await bytecodeVenv(writer,dir,['PIL'])
  assert.notDeepEqual(await venv.control(),[],'对照：不带 -B 时这个 Python 会往 venv 里写字节码')
  const config={cache:{dir:join(dir,'cache'),maxGB:1,ttlDays:14},ocr:{minScore:0.6,lowScoreRatio:0.3,maxInputPixels:10000,local:{python:venv.python,modelsDir:join(dir,'paddlex'),engine:'onnxruntime',model:'small',retryModel:'small',timeoutSeconds:30,idleSeconds:3}}}
  await models(config,['PP-OCRv6_small_det','PP-OCRv6_small_rec'])
  const warnings=[]
  const ocr=createLocalOcr({config,logger:{warn:message=>warnings.push(message)}})
  t.after(()=>ocr.close())
  const png=join(dir,'page.png');await writeFile(png,'page')
  // 真的 worker 把报错写成「异常类型: 原文」，错误说明只取类型，原文进日志。
  await assert.rejects(ocr.recognize(png,{lang:'en'}),{message:'本机 OCR 解析出错（ImportError）'})
  assert.ok(warnings.some(line=>line.startsWith('本机 OCR 解析出错（ImportError）：ImportError: ') && line.includes('PIL')),warnings.join('\n'))
  await ocr.close()
  assert.deepEqual(await pycache(venv.venv),[])
})

test('本机文字已识别时缓存写入失败仍交付文字，不触发备用引擎', async t => {
  const { Cache } = await import('../../lib/cache.js')
  const { ocr, img } = await example(t)
  t.mock.method(Cache.prototype, 'put', async () => { throw Object.assign(Error('fixture'), { code: 'EIO' }) })
  const result = await ocr.recognize(await img('good'), { lang: 'fr' })
  assert.equal(result.lines[0].text, 'fr small')
  assert.match(result.notes.join(' '), /缓存/)
})
