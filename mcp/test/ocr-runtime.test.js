import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn,spawnSync } from 'node:child_process'
import { chmod,copyFile,mkdir,mkdtemp,readdir,readFile,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname,join } from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { resolveLookConfig } from '../../lib/look/config.js'
import { createLayoutCandidate } from '../../lib/look/ocr/layout.js'
import { createLocalOcr } from '../../lib/look/ocr/local.js'
import { createOcrRuntime } from '../../lib/look/ocr/runtime.js'
import { createSpeed } from '../../lib/look/speed.js'

const paddleFixtures=fileURLToPath(new URL('./fixtures/paddle-vl/',import.meta.url))

async function fixture(t,{offlineOnly=false,power='ac',online=true,localOk=true}={}){
 const dir=await mkdtemp(join(tmpdir(),'look-ocr-router-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const config=createConfig(Schema).resolveConfig({cache:{dir},offlineOnly,router:{slowSeconds:1},ocr:{maxInputPixels:100}})
 // 两个本机版面引擎的文件都指向这个空目录：测试不注入假引擎时，它们照真的检查按未安装处理。
 Object.assign(config.ocr.layout.lighton,{python:join(dir,'vlm-venv/bin/python'),modelsDir:join(dir,'models/LightOnOCR-3-0.8B')})
 Object.assign(config.ocr.layout['paddle-vl'],{python:join(dir,'paddle-vl/venv/bin/python'),serverPython:join(dir,'vlm-venv/bin/python'),
  modelDir:join(dir,'paddle-vl/models/PaddleOCR-VL-1.8'),layoutModelDir:join(dir,'paddle-vl/models/PP-DocLayoutV3')})
 const cache=new Map(),seen=[],samples=[],warnings=[];let currentPower=power
 const environment={async online(){if(offlineOnly)throw Error('unexpected network probe');return online},async power(){return currentPower}}
 const speed={async estimate(e,m,n){return {seconds:samples.find(s=>s.engine===e&&s.model===m)?2*n:undefined,notes:[]}},async record(s){samples.push(s)}}
 const io={temp:async f=>{const d=await mkdtemp(join(dir,'stage-'));try{return await f(d)}finally{await rm(d,{recursive:true,force:true})}},withLock:async(k,s,f)=>f(s)}
 const makeLocal=({config,recordSpeed})=>({available:async()=>({ok:localOk,reason:'缺本地模型'}),close:async()=>{},async recognize(path,{signal}){
  signal.throwIfAborted();seen.push('local');const {data,info}=await sharp(path).raw().toBuffer({resolveWithObject:true})
  assert.deepEqual([info.width,info.height,info.channels],[10,10,3]);assert.deepEqual([...data.subarray(0,3)],[255,255,255])
  await recordSpeed({engine:config.ocr.local.engine,model:config.ocr.local.model,ms:1400,lang:'auto'})
  return {width:10,height:10,lines:[{text:'本机',score:0.9,box:[1,2,3,2,3,4,1,4]}],ms:1400}
 }})
 const gemini={available:async()=>({ok:true}),async recognize(path,{signal}){
  signal.throwIfAborted();seen.push('gemini');return {engine:'gemini',model:'test',width:10,height:10,lines:[{text:'图'}],
   blocks:[{type:'figure',text:'图',area:[0.1,0.2,0.2,0.2],box:[1,2,3,2,3,4,1,4]}],cost:{estimatedYuan:0.02,pages:1},destination:'test.invalid',ms:50}
 }}
 let pages=0
 /** 每次生成一张新的页面图，内容不同，缓存键也不同。 */
 async function page(){
  const file=join(dir,'page-'+(++pages)+'.png'),inner=await sharp({create:{width:10,height:10,channels:3,background:{r:pages*20%256,g:90,b:160}}}).png().toBuffer()
  await sharp({create:{width:20,height:20,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).composite([{input:inner,left:5,top:5}]).png().toFile(file)
  return file
 }
 const a=await page(),b=await page()
 const options={config,cache:{get:k=>cache.get(k),put:(k,v)=>cache.set(k,v)},io,sharp,environment,speed,gemini,makeLocal,tmpDir:join(dir,'look-tmp'),logger:{warn:message=>warnings.push(message)}}
 const runtime=createOcrRuntime(options);t.after(()=>runtime.close())
 return {runtime,seen,samples,warnings,dir,a,b,page,gemini,setPower:v=>currentPower=v,options}
}

/** 假的本机版面引擎：make 每次建一个新实例（照真引擎，关闭后不再用），recognize 由测试给出；记下每次解析用的实例和关闭的实例。 */
function fakeEngine(recognize,{available=async()=>({ok:true}),close=async()=>{}}={}){
 const made=[],calls=[],closed=[]
 return {made,calls,closed,make(){
  const id=made.length+1
  const instance={available,async recognize(path,options){calls.push(id);return recognize(path,options,id)},async close(){await close(id);closed.push(id)}}
  made.push(instance);return instance
 }}
}
/** 接管版面进程的空闲定时器：记下时长，由用例决定何时到期，结果与两页之间隔多久无关。 */
const HELD_IDLE_SECONDS=617
function holdIdleTimers(t){
 const real=globalThis.setTimeout,timers=[]
 t.mock.method(globalThis,'setTimeout',(callback,ms,...args)=>{
  if(ms!==HELD_IDLE_SECONDS*1000) return real(callback,ms,...args)
  timers.push(callback)
  return real(()=>{},0)
 })
 return {timers,expire(){assert.ok(timers.length,'应已设置空闲定时器');timers.at(-1)()}}
}
const box=[0,0,10,0,10,10,0,10]
const paddleVlPage=(extra={})=>({engine:'PaddleOCR-VL',model:'PaddleOCR-VL-1.8',width:10,height:10,text:'$$x^2$$',ms:1200,truncated:false,cold:false,attempts:1,calls:[{finish:'stop',tokens:7}],
 blocks:[{type:'formula',label:'display_formula',latex:'x^2',area:[0,0,1,1],box,anchor:'p1@0,0,1,1'}],...extra})
// LightOnOCR-3 的候选进程不在结果里写引擎名和模型名，由运行时补上。
const lightOnPage=(extra={})=>({width:10,height:10,text:'light',ms:900,tokens:20,truncated:false,blocks:[{type:'text',label:'text',text:'light',area:[0,0,1,1],box}],...extra})
async function within(promise,ms,message){
 let timer
 try {return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),ms)})])} finally {clearTimeout(timer)}
}

test('首次本地一页后按余页估时直走云，按原尺寸还原坐标，缓存跨识别种类、页号和电源重用',async t=>{
 const f=await fixture(t)
 const a=await f.runtime.readPage(f.a,{kind:'lines',page:1,pages:4})
 assert.deepEqual(a.lines[0].box,[2,4,6,4,6,8,2,8]);assert.deepEqual([a.width,a.height],[20,20]);assert.equal(f.samples.length,1)
 const b=await f.runtime.readPage(f.b,{kind:'lines',page:2,pages:4})
 assert.equal(b.engine,'gemini');assert.equal(b.receipts[0].estimatedYuan,0.02);assert.match(b.notes.join(' '),/超过本机慢任务阈值/)
 f.setPower('battery')
 const again=await f.runtime.readPage(f.b,{kind:'layout',page:7,pages:10,firstFigure:3})
 assert.deepEqual(again.receipts,[]);assert.match(again.blocks[0].anchor,/^p7@/);assert.equal(again.blocks[0].id,'img3')
 assert.deepEqual(f.seen,['local','gemini']);assert.equal(f.samples.length,1)
})

test('M-004 successful cloud OCR does not ask for an unused local engine',async t=>{
 for(const platform of ['darwin','win32']){
  const f=await fixture(t,{localOk:false}),config=structuredClone(f.options.config)
  config.ocr.runLocation='cloud'
  const runtime=createOcrRuntime({...f.options,config,platform});t.after(()=>runtime.close())
  const result=await runtime.readPage(f.a,{kind:'lines'})
  assert.equal(result.engine,'gemini')
  assert.doesNotMatch(result.notes.join(' '),/缺本地模型/)
  const cached=await runtime.readPage(f.a,{kind:'lines'})
  assert.equal(cached.reused,true)
  assert.doesNotMatch(cached.notes.join(' '),/缺本地模型/)
 }
})

test('M-004 failed cloud OCR still explains why the local fallback is unavailable',async t=>{
 const f=await fixture(t,{localOk:false}),config=structuredClone(f.options.config)
 config.ocr.runLocation='cloud'
 f.gemini.recognize=async()=>{throw Error('fixture cloud failure')}
 const runtime=createOcrRuntime({...f.options,config,platform:'darwin'});t.after(()=>runtime.close())
 const result=await runtime.readPage(f.a,{kind:'lines'})
 assert.equal(result.complete,false)
 assert.match(result.notes.join(' '),/缺本地模型/)
 assert.match(result.notes.join(' '),/fixture cloud failure/)
})
test('付费云失败后回退本机仍保留回执与原因，缓存重放不产生第二笔',async t=>{
 const f=await fixture(t,{power:'battery'})
 f.gemini.recognize=async()=>{f.seen.push('gemini');throw Object.assign(Error('HTTP 429'),{estimatedCost:{estimatedYuan:0.02,pages:1},destination:'test.invalid'})}
 const result=await f.runtime.readPage(f.a,{kind:'lines'})
 assert.equal(result.lines[0].text,'本机');assert.equal(result.receipts[0].estimatedYuan,0.02);assert.match(result.notes.join(' '),/429/);assert.match(result.notes.join(' '),/0.02/)
 assert.deepEqual((await f.runtime.readPage(f.a,{kind:'lines'})).receipts,[]);assert.deepEqual(f.seen,['gemini','local'])
})
test('断网缺版面模型时退回本机行和页图，电池没网时行识别和版面解析都暂停，纯本地不探网',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const r=await f.runtime.readPage(f.a,{kind:'layout'});assert.equal(r.pageImage,f.a);assert.equal(r.lines[0].text,'本机');assert.match(r.notes.join(' '),/版面|公式/);assert.deepEqual(f.seen,['local'])
 const g=await fixture(t,{power:'battery',online:false});await assert.rejects(g.runtime.readPage(g.a,{kind:'lines'}),{code:'no_power_no_network'})
 await assert.rejects(g.runtime.readPage(g.a,{kind:'layout'}),{code:'no_power_no_network'});assert.deepEqual(g.seen,[])
})
test('关闭运行时时取消在途识别，等待引擎释放，然后拒绝新页',async t=>{
 const f=await fixture(t,{power:'battery'});let started,ended=false;const active=new Promise(r=>started=r)
 f.gemini.recognize=async(p,{signal})=>{started();try{await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))}finally{ended=true}}
 const reading=assert.rejects(f.runtime.readPage(f.a,{kind:'lines'}));await active;await f.runtime.close();await reading;assert.ok(ended)
 await assert.rejects(f.runtime.readPage(f.b,{kind:'lines'}));assert.deepEqual(f.seen,[])
})
test('替换本机模型配置仍复用同一 Gemini 结果，不再上传',async t=>{
 const f=await fixture(t,{power:'battery'});await f.runtime.readPage(f.a,{kind:'layout'})
 const config=structuredClone(f.options.config);config.ocr.local.model='medium'
 const other=createOcrRuntime({...f.options,config});t.after(()=>other.close())
 const saved=await other.readPage(f.a,{kind:'lines'});assert.deepEqual(saved.receipts,[]);assert.deepEqual(f.seen,['gemini'])
})

test('默认先用 PaddleOCR-VL；它未安装时改用 LightOnOCR-3，说明写明缺什么；进度、速度记录和结果的模型名按引擎写，模型名不带路径',async t=>{
 const f=await fixture(t,{offlineOnly:true}),engines=[]
 const progress=event=>engines.push(event.engine)
 const paddleVl=fakeEngine(async()=>paddleVlPage()),lightOn=fakeEngine(async()=>lightOnPage())
 const both=createOcrRuntime({...f.options,makePaddleVl:paddleVl.make,makeLightOn:lightOn.make});t.after(()=>both.close())
 const first=await both.readPage(f.a,{kind:'layout',progress})
 assert.deepEqual([first.engine,first.model,first.complete],['PaddleOCR-VL','PaddleOCR-VL-1.8',true])
 assert.deepEqual(first.notes,['已开启「仅本地处理」，使用本机'])
 assert.deepEqual([paddleVl.calls,lightOn.calls],[[1],[]])
 // PaddleOCR-VL 用真的 createPaddleVl 查文件：fixture 的目录是空的。
 const onlyLightOn=createOcrRuntime({...f.options,makeLightOn:lightOn.make});t.after(()=>onlyLightOn.close())
 const second=await onlyLightOn.readPage(f.b,{kind:'layout',progress})
 assert.deepEqual([second.engine,second.model,second.complete],['LightOnOCR','LightOnOCR-3-0.8B',true])
 assert.equal(second.notes.length,2)
 assert.match(second.notes[1],/^PaddleOCR-VL 未安装（缺 .+）。需经用户批准后运行 scripts\/install-ocr\.mjs --install。改用 LightOnOCR-3。$/)
 assert.equal(second.notes[1].includes(f.dir),false,'说明里不写本机路径')
 assert.deepEqual(engines,['PaddleOCR-VL','LightOnOCR'])
 assert.deepEqual(f.samples.map(s=>[s.engine,s.model,s.ms,s.units]),[['PaddleOCR-VL','PaddleOCR-VL-1.8',1200,1],['LightOnOCR','LightOnOCR-3-0.8B',900,1]])
})

test('版面进程按页串行；空闲不到 ocr.layout.idleSeconds 时下一页沿用同一进程，空闲满后关闭，之后的未缓存页新开一个进程',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 // 文字行识别的空闲时间保持默认 300 秒：版面进程只按 ocr.layout.idleSeconds 关闭。PaddleOCR-VL 按真的检查未安装，每页都由 LightOnOCR-3 解析。
 const idleSeconds=HELD_IDLE_SECONDS,idleTimers=holdIdleTimers(t)
 const config=structuredClone(f.options.config);config.ocr.layout={...config.ocr.layout,enabled:true,idleSeconds,lighton:{...config.ocr.layout.lighton,python:process.execPath,modelsDir:config.cache.dir}};await writeFile(join(config.cache.dir,'config.json'),'{}')
 let made=0,active=0,max=0,closed;const idle=new Promise(done=>closed=done)
 let enter,release;const first=new Promise(done=>enter=done),gate=new Promise(done=>release=done)
 const makeLightOn=()=>{made++;return {async available(){return {ok:true}},async recognize(){active++;max=Math.max(max,active);enter();await gate;active--;return {width:10,height:10,blocks:[],text:'',ms:2}},async close(){closed()}}}
 const runtime=createOcrRuntime({...f.options,config,makeLightOn});t.after(()=>runtime.close())
 const r=runtime.readPage(f.a,{kind:'layout'});await first;let queued;const entered=new Promise(done=>queued=done)
 const second=runtime.readPage(f.b,{kind:'layout',progress:queued});await entered;release();await Promise.all([r,second]);assert.equal(max,1)
 // 换 lang 避开缓存：空闲期内的下一页不重新加载模型。
 await runtime.readPage(f.a,{kind:'layout',lang:'de'});assert.equal(made,1)
 idleTimers.expire()
 await within(idle,20000,'版面进程未闲置释放')
 await runtime.readPage(f.b,{kind:'layout',lang:'de'});assert.equal(made,2)
})
test('LightOnOCR-3 用 ocr.layout.lighton 的设置：进程用这一组的解释器和模型目录，每页请求带这一组的生成参数',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const modelsDir=await mkdtemp(join(f.options.config.cache.dir,'lighton-'))
 for(const file of ['config.json','model.safetensors']) await writeFile(join(modelsDir,file),'{}')
 const lighton={python:process.execPath,modelsDir,maxTokens:1234,temperature:0.05,topP:0.5,timeoutSeconds:77}
 const config=createConfig(Schema).resolveConfig({cache:{dir:f.options.config.cache.dir},offlineOnly:true,ocr:{maxInputPixels:100,layout:{engines:['lighton'],lighton}}})
 const received=[],spawned=[],requests=[]
 const fake='require("node:readline").createInterface({input:process.stdin}).on("line",s=>{const r=JSON.parse(s);console.log(JSON.stringify({id:r.id,width:10,height:10,text:"![text](0,0,1000,1000)\\nLightOn",ms:2,tokens:3}))})'
 // 照常经过 createLayoutCandidate（包括它查文件的 available），只把 sandbox-exec 换成直接起假 worker，并记下进程参数和写给 worker 的请求。
 const makeLightOn=settings=>{received.push(settings);return createLayoutCandidate({...settings,spawn:(command,args,options)=>{
  spawned.push({python:args[2],modelsDir:args.at(-1),cwd:options.cwd})
  const child=spawn(process.execPath,['-e',fake],options),write=child.stdin.write.bind(child.stdin)
  child.stdin.write=(line,...rest)=>{const {maxTokens,temperature,topP}=JSON.parse(line);requests.push({maxTokens,temperature,topP});return write(line,...rest)}
  return child
 }})}
 const runtime=createOcrRuntime({...f.options,config,makeLightOn});t.after(()=>runtime.close())
 const page=await runtime.readPage(f.a,{kind:'layout'})
 assert.deepEqual([page.engine,page.complete,page.blocks[0]?.text],['LightOnOCR',true,'LightOn']);assert.deepEqual(f.seen,[])
 assert.deepEqual(received,[{...lighton,logger:f.options.logger}])
 assert.deepEqual(spawned,[{python:process.execPath,modelsDir,cwd:dirname(modelsDir)}])
 assert.deepEqual(requests,[{maxTokens:1234,temperature:0.05,topP:0.5}])
 await runtime.close()
 assert.deepEqual(f.warnings,[],'插件自己结束的进程不写日志')
})
test('LightOnOCR-3 进程自己退出时，说明只写退出码；stderr 末尾里带用户名的路径只进插件日志',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const modelsDir=await mkdtemp(join(f.options.config.cache.dir,'lighton-'))
 for(const file of ['config.json','model.safetensors']) await writeFile(join(modelsDir,file),'{}')
 const config=createConfig(Schema).resolveConfig({cache:{dir:f.options.config.cache.dir},offlineOnly:true,ocr:{maxInputPixels:100,layout:{engines:['lighton'],lighton:{python:process.execPath,modelsDir}}}})
 const leaked='/Users/fixture-user/.media-look/ocr/vlm-venv/lib/python3.13/site-packages/mlx_vlm/utils.py'
 // 假 worker 收到一页就往 stderr 写一段 Python 报错，再以退出码 3 退出。
 const fake=`require("node:readline").createInterface({input:process.stdin}).on("line",()=>{process.stderr.write(${JSON.stringify('Traceback (most recent call last):\n  File "'+leaked+'", line 1\nRuntimeError: [metal] out of memory\n')},()=>process.exit(3))})`
 const makeLightOn=settings=>createLayoutCandidate({...settings,spawn:(command,args,options)=>spawn(process.execPath,['-e',fake],options)})
 const runtime=createOcrRuntime({...f.options,config,makeLightOn});t.after(()=>runtime.close())
 const page=await runtime.readPage(f.a,{kind:'layout'})
 assert.ok(page.notes.includes('LightOnOCR-3 未完成：版面解析进程已退出（退出码 3）。'),page.notes.join('\n'))
 assert.equal(page.notes.some(line=>line.includes('fixture-user') || line.includes('Traceback')),false,'stderr 不进给模型的说明')
 assert.ok(f.warnings.some(line=>line.startsWith('LightOnOCR-3 版面解析进程已退出（退出码 3）。') && line.includes(leaked)),'stderr 末尾写进插件日志：'+f.warnings.join('\n'))
})
test('LightOnOCR-3 的 worker 对某一页回报错时，说明只写异常类型；报错原文里带用户名的路径只进插件日志',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const modelsDir=await mkdtemp(join(f.options.config.cache.dir,'lighton-'))
 for(const file of ['config.json','model.safetensors']) await writeFile(join(modelsDir,file),'{}')
 const config=createConfig(Schema).resolveConfig({cache:{dir:f.options.config.cache.dir},offlineOnly:true,ocr:{maxInputPixels:100,layout:{engines:['lighton'],lighton:{python:process.execPath,modelsDir}}}})
 const error="FileNotFoundError: [Errno 2] No such file or directory: '/Users/fixture-user/.media-look/ocr/models/LightOnOCR-3-0.8B/tokenizer.json'"
 // 假 worker 讲 layout_worker.py 的协议：报错写成「异常类型: 原文」。
 const fake=`require("node:readline").createInterface({input:process.stdin}).on("line",s=>{console.log(JSON.stringify({id:JSON.parse(s).id,error:${JSON.stringify(error)}}))})`
 const makeLightOn=settings=>createLayoutCandidate({...settings,spawn:(command,args,options)=>spawn(process.execPath,['-e',fake],options)})
 const runtime=createOcrRuntime({...f.options,config,makeLightOn});t.after(()=>runtime.close())
 const page=await runtime.readPage(f.a,{kind:'layout'})
 assert.ok(page.notes.includes('LightOnOCR-3 未完成：解析出错（FileNotFoundError）。'),page.notes.join('\n'))
 assert.equal(page.notes.some(line=>line.includes('fixture-user')),false,'报错原文不进给模型的说明')
 assert.ok(f.warnings.some(line=>line==='LightOnOCR-3 解析出错（FileNotFoundError）：'+error),'报错原文写进插件日志：'+f.warnings.join('\n'))
})
test('文字行识别的 worker 对某一页回报错时，说明只写异常类型；报错原文里带用户名的路径只进插件日志',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const modelsDir=await mkdtemp(join(f.options.config.cache.dir,'paddlex-'))
 for(const name of ['PP-OCRv6_small_det_onnx','PP-OCRv6_small_rec_onnx']) {
  await mkdir(join(modelsDir,'official_models',name),{recursive:true})
  for(const file of ['inference.onnx','inference.yml','inference.json']) await writeFile(join(modelsDir,'official_models',name,file),'fixture')
 }
 const config=createConfig(Schema).resolveConfig({cache:{dir:f.options.config.cache.dir},offlineOnly:true,ocr:{maxInputPixels:100,local:{python:process.execPath,modelsDir}}})
 const error="UnidentifiedImageError: cannot identify image file '/Users/fixture-user/.media-look/look-tmp/host-1/stage-1/page.png'"
 // 假 worker 讲 paddle_worker.py 的协议：报错写成「异常类型: 原文」。
 const fake=`require("node:readline").createInterface({input:process.stdin}).on("line",s=>{console.log(JSON.stringify({id:JSON.parse(s).id,error:${JSON.stringify(error)}}))})`
 // 照常经过 createLocalOcr（包括它查文件的 available），只把 sandbox-exec 换成直接起假 worker；logger 由运行时传进来。
 const makeLocal=options=>createLocalOcr({...options,spawn:(command,args,spawnOptions)=>spawn(process.execPath,['-e',fake],spawnOptions)})
 const runtime=createOcrRuntime({...f.options,config,makeLocal});t.after(()=>runtime.close())
 const page=await runtime.readPage(f.a,{kind:'lines'})
 assert.equal(page.complete,false)
 assert.ok(page.notes.includes('本机识别未完成：本地 OCR 解析出错（UnidentifiedImageError）'),page.notes.join('\n'))
 assert.equal(page.notes.some(line=>line.includes('fixture-user')),false,'报错原文不进给模型的说明')
 assert.ok(f.warnings.some(line=>line==='本地 OCR 解析出错（UnidentifiedImageError）：'+error),'报错原文写进插件日志：'+f.warnings.join('\n'))
})

test('两个本机版面引擎都未完成才用云端，云端的回执和原因照旧；说明按引擎写出原因，出错的引擎当场关闭',async t=>{
 const f=await fixture(t)
 const paddleVl=fakeEngine(async()=>{throw Error('服务启动失败（退出码 4）')}),lightOn=fakeEngine(async()=>{throw Error('模型加载失败')})
 const runtime=createOcrRuntime({...f.options,makePaddleVl:paddleVl.make,makeLightOn:lightOn.make});t.after(()=>runtime.close())
 const read=await runtime.readPage(f.a,{kind:'layout'})
 assert.equal(read.engine,'gemini')
 assert.deepEqual(read.receipts.map(r=>r.reason),['本机版面解析未完成，改用云端'])
 assert.deepEqual(read.notes,['版面解析优先使用本机','PaddleOCR-VL 未完成：服务启动失败（退出码 4）。改用 LightOnOCR-3。','LightOnOCR-3 未完成：模型加载失败。',
  '本次向 Gemini（test.invalid）提交 1 页，估算 0.02 元。原因：本机版面解析未完成，改用云端。'])
 assert.deepEqual([paddleVl.closed,lightOn.closed],[[1],[1]])
})

test('只用本机时两个版面引擎都没有结果，退回文字行和页面图；都未安装时各写一句原因',async t=>{
 const f=await fixture(t),config=structuredClone(f.options.config)
 config.ocr.layout.runLocation='local'
 const paddleVl=fakeEngine(async()=>{throw Error('版面解析超时')}),lightOn=fakeEngine(async()=>{throw Error('模型加载失败')})
 const failing=createOcrRuntime({...f.options,config,makePaddleVl:paddleVl.make,makeLightOn:lightOn.make});t.after(()=>failing.close())
 const read=await failing.readPage(f.a,{kind:'layout'})
 assert.deepEqual([read.kind,read.complete,read.linesComplete,read.pageImage,read.lines[0].text],['lines',false,true,f.a,'本机'])
 assert.deepEqual(read.notes,['版面解析的运行位置设置为「只用本机」','PaddleOCR-VL 未完成：版面解析超时。改用 LightOnOCR-3。','LightOnOCR-3 未完成：模型加载失败。','本页未能解析公式和插图，可以查看页面图，或联网后重试。'])
 const missing=createOcrRuntime({...f.options,config});t.after(()=>missing.close())
 const none=await missing.readPage(f.b,{kind:'layout'})
 assert.equal(none.kind,'lines')
 assert.equal(none.notes.length,4)
 assert.match(none.notes[1],/^PaddleOCR-VL 未安装（缺 .+）。需经用户批准后运行 scripts\/install-ocr\.mjs --install。$/)
 // 默认安装不带 LightOnOCR-3，说明写出要加的参数。
 assert.match(none.notes[2],/^LightOnOCR-3 未安装（缺 ocr\.layout\.lighton\.python 指向的 Python、LightOnOCR-3-0\.8B 的 config\.json、LightOnOCR-3-0\.8B 的 model\.safetensors）。需经用户批准后运行 scripts\/install-ocr\.mjs --install --with-lighton。$/)
 assert.deepEqual(f.seen,['local','local'])
})

test('改了首选引擎后不复用旧引擎的结果；旧引擎轮到时先用它自己的缓存，不再解析',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 let lightOnFails=false
 const paddleVl=fakeEngine(async()=>paddleVlPage()),lightOn=fakeEngine(async()=>{if(lightOnFails) throw Error('模型加载失败');return lightOnPage()})
 const make=engines=>{
  const config=structuredClone(f.options.config);config.ocr.layout.engines=engines
  const runtime=createOcrRuntime({...f.options,config,makePaddleVl:paddleVl.make,makeLightOn:lightOn.make});t.after(()=>runtime.close());return runtime
 }
 const before=make(['paddle-vl','lighton'])
 for(const image of [f.a,f.b]) assert.equal((await before.readPage(image,{kind:'layout'})).engine,'PaddleOCR-VL')
 const after=make(['lighton','paddle-vl'])
 const fresh=await after.readPage(f.a,{kind:'layout'})
 assert.deepEqual([fresh.engine,fresh.reused],['LightOnOCR',undefined])
 lightOnFails=true
 const fallback=await after.readPage(f.b,{kind:'layout'})
 assert.deepEqual([fallback.engine,fallback.reused,fallback.blocks[0].latex],['PaddleOCR-VL',true,'x^2'])
 assert.deepEqual(fallback.notes,['已开启「仅本地处理」，使用本机','LightOnOCR-3 未完成：模型加载失败。改用 PaddleOCR-VL。','复用本页已识别的内容。'])
 assert.deepEqual([paddleVl.calls.length,lightOn.calls.length],[2,2])
})

test('PaddleOCR-VL 最后一次仍截断的结果照常返回、不写缓存，下次调用重新解析；不截断的写缓存；LightOnOCR-3 截断的结果照旧写缓存',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 // createPaddleVl 自己按 truncatedRetries 重新解析，运行时只看它最后返回的 truncated。
 let truncated=true
 const paddleVl=fakeEngine(async()=>paddleVlPage({truncated,attempts:2,calls:[{finish:truncated?'length':'stop',tokens:4096}]}))
 const runtime=createOcrRuntime({...f.options,makePaddleVl:paddleVl.make});t.after(()=>runtime.close())
 for(let i=0;i<2;i++) {
  const cut=await runtime.readPage(f.a,{kind:'layout'})
  assert.deepEqual([cut.engine,cut.truncated,cut.complete,cut.reused],['PaddleOCR-VL',true,false,undefined])
  assert.ok(cut.notes.includes('版面解析达到输出上限，本页可能只解析了一部分。'))
 }
 assert.equal(paddleVl.calls.length,2)
 truncated=false
 const whole=await runtime.readPage(f.a,{kind:'layout'})
 assert.deepEqual([whole.truncated,whole.complete],[undefined,true])
 assert.equal((await runtime.readPage(f.a,{kind:'layout'})).reused,true)
 assert.equal(paddleVl.calls.length,3)
 const config=structuredClone(f.options.config);config.ocr.layout.engines=['lighton']
 const lightOn=fakeEngine(async()=>lightOnPage({truncated:true}))
 const fixedSeed=createOcrRuntime({...f.options,config,makeLightOn:lightOn.make});t.after(()=>fixedSeed.close())
 assert.equal((await fixedSeed.readPage(f.b,{kind:'layout'})).complete,false)
 const again=await fixedSeed.readPage(f.b,{kind:'layout'})
 assert.deepEqual([again.reused,again.complete],[true,false])
 assert.equal(lightOn.calls.length,1)
})

test('版面解析最后的结果截断时，速度记录带 truncated: true 并累计进 speed.json；不截断的记录不带，估时照常',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 let truncated=true
 const paddleVl=fakeEngine(async()=>paddleVlPage({truncated}))
 const file=join(f.dir,'speed.json'),speed=createSpeed({file,samples:5})
 const runtime=createOcrRuntime({...f.options,speed,makePaddleVl:paddleVl.make});t.after(()=>runtime.close())
 const key=JSON.stringify(['PaddleOCR-VL','PaddleOCR-VL-1.8'])
 await runtime.readPage(f.a,{kind:'layout'})
 assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{version:1,rows:{[key]:[1200]},runs:{[key]:1},truncated:{[key]:1}})
 truncated=false
 await runtime.readPage(f.b,{kind:'layout'})
 assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{version:1,rows:{[key]:[1200,1200]},runs:{[key]:2},truncated:{[key]:1}})
 assert.equal((await speed.estimate('PaddleOCR-VL','PaddleOCR-VL-1.8',3)).seconds,3.6)
 truncated=true
 await runtime.readPage(await f.page(),{kind:'layout'})
 const last=JSON.parse(await readFile(file,'utf8'))
 assert.deepEqual([last.truncated[key],last.runs[key]],[2,3])
})
test('不截断的版面解析不写 truncated 字段；传给记录器的行只在截断时带 truncated: true',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 let truncated=false
 const paddleVl=fakeEngine(async()=>paddleVlPage({truncated}))
 const runtime=createOcrRuntime({...f.options,makePaddleVl:paddleVl.make});t.after(()=>runtime.close())
 await runtime.readPage(f.a,{kind:'layout'})
 truncated=true
 await runtime.readPage(f.b,{kind:'layout'})
 assert.deepEqual(f.samples,[{engine:'PaddleOCR-VL',model:'PaddleOCR-VL-1.8',ms:1200,units:1},{engine:'PaddleOCR-VL',model:'PaddleOCR-VL-1.8',ms:1200,truncated:true,units:1}])
})

test('status 给出 PaddleOCR、PaddleOCR-VL 和 LightOnOCR-3 各自能不能用，不解析；关闭本机版面解析时两个版面引擎都写未启用',async t=>{
 const f=await fixture(t)
 const lightOn=fakeEngine(async()=>assert.fail('status 不应解析'))
 const runtime=createOcrRuntime({...f.options,makeLightOn:lightOn.make});t.after(()=>runtime.close())
 const status=await runtime.status()
 assert.deepEqual(Object.keys(status).sort(),['lighton','paddle','paddle-vl'])
 assert.deepEqual([status.paddle.ok,status.lighton.ok,status['paddle-vl'].ok],[true,true,false])
 assert.match(status['paddle-vl'].reason,/^PaddleOCR-VL 未安装（缺 /)
 const real=await f.runtime.status()
 assert.match(real.lighton.reason,/^LightOnOCR-3 未安装（缺 /)
 const config=structuredClone(f.options.config);config.ocr.layout.enabled=false
 const off=createOcrRuntime({...f.options,config,makeLightOn:lightOn.make});t.after(()=>off.close())
 const disabled=await off.status()
 assert.deepEqual([disabled['paddle-vl'],disabled.lighton],[{ok:false,reason:'本机版面解析未启用'},{ok:false,reason:'本机版面解析未启用'}])
 assert.deepEqual(lightOn.calls,[])
})

test('status 里能用的 PaddleOCR-VL 带模型目录里的模型名：配置指向 1.6 的目录时写 PaddleOCR-VL-1.6，默认的 1.8 写 PaddleOCR-VL-1.8',async t=>{
 const f=await fixture(t)
 const lightOn=fakeEngine(async()=>assert.fail('status 不应解析'))
 const settings=f.options.config.ocr.layout['paddle-vl']
 // 两个 Python 只查能不能执行，用测试进程自己的 node 代替。
 Object.assign(settings,{python:process.execPath,serverPython:process.execPath})
 for(const file of ['inference.json','inference.pdiparams','inference.yml']){await mkdir(settings.layoutModelDir,{recursive:true});await writeFile(join(settings.layoutModelDir,file),'x')}
 const previous=join(f.dir,'paddle-vl/models/PaddleOCR-VL-1.6')
 for(const [dir,version] of [[settings.modelDir,'1.8'],[previous,'1.6']]){
  await mkdir(dir,{recursive:true});await writeFile(join(dir,'model.safetensors'),'x')
  await copyFile(join(paddleFixtures,'config-'+version+'.json'),join(dir,'config.json'))
 }
 const runtime=createOcrRuntime({...f.options,makeLightOn:lightOn.make});t.after(()=>runtime.close())
 assert.deepEqual((await runtime.status())['paddle-vl'],{ok:true,model:'PaddleOCR-VL-1.8'})
 const config=structuredClone(f.options.config);config.ocr.layout['paddle-vl'].modelDir=previous
 const kept=createOcrRuntime({...f.options,config,makeLightOn:lightOn.make});t.after(()=>kept.close())
 assert.deepEqual((await kept.status())['paddle-vl'],{ok:true,model:'PaddleOCR-VL-1.6'})
 assert.deepEqual(lightOn.calls,[])
})

test('两个版面引擎各自排队、一次一页，各自空闲 ocr.layout.idleSeconds 后关闭，下一页重新建一个',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 // 文字行识别的空闲时间保持默认 300 秒：版面引擎只按 ocr.layout.idleSeconds 关闭。
 const config=structuredClone(f.options.config);config.ocr.layout.idleSeconds=0.05
 let active=0,max=0,enter,open,paddleVlOk=true
 const first=new Promise(done=>enter=done),gate=new Promise(done=>open=done)
 const paddleVl=fakeEngine(async()=>{active++;max=Math.max(max,active);enter();await gate;active--;return paddleVlPage()},
  {available:async()=>paddleVlOk?{ok:true}:{ok:false,reason:'PaddleOCR-VL 未安装（缺 测试用的模型）。'}})
 const lightOn=fakeEngine(async()=>lightOnPage())
 const runtime=createOcrRuntime({...f.options,config,makePaddleVl:paddleVl.make,makeLightOn:lightOn.make});t.after(()=>runtime.close())
 const one=runtime.readPage(f.a,{kind:'layout'});await first
 let queued;const entered=new Promise(done=>queued=done)
 const two=runtime.readPage(f.b,{kind:'layout',progress:queued});await entered
 open();await Promise.all([one,two])
 assert.equal(max,1,'同一个引擎一次只解析一页')
 assert.deepEqual(paddleVl.calls,[1,1])
 const closed=async(engine,id)=>{while(!engine.closed.includes(id)) await new Promise(done=>setTimeout(done,10))}
 await within(closed(paddleVl,1),20000,'PaddleOCR-VL 未在空闲后关闭')
 // 不同的语言是不同的缓存键，同一张图会重新解析。
 await runtime.readPage(f.a,{kind:'layout',lang:'de'})
 assert.deepEqual(paddleVl.calls,[1,1,2],'关闭以后下一页用新建的引擎')
 paddleVlOk=false
 assert.equal((await runtime.readPage(f.b,{kind:'layout',lang:'de'})).engine,'LightOnOCR')
 await within(closed(lightOn,1),20000,'LightOnOCR-3 未在空闲后关闭')
 await runtime.readPage(f.a,{kind:'layout',lang:'fr'})
 assert.deepEqual(lightOn.calls,[1,2],'LightOnOCR-3 关闭以后下一页也用新建的引擎')
})

test('另一个引擎启动前先关闭空闲的这一个，两个版面引擎不同时常驻',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const config=structuredClone(f.options.config);config.ocr.layout.idleSeconds=600
 const log=[];let paddleVlOk=false
 const paddleVl=fakeEngine(async()=>{log.push('PaddleOCR-VL 解析');return paddleVlPage()},{available:async()=>paddleVlOk?{ok:true}:{ok:false,reason:'PaddleOCR-VL 未安装（缺 测试用的模型）。'},close:async id=>log.push('PaddleOCR-VL '+id+' 关闭')})
 const lightOn=fakeEngine(async()=>{log.push('LightOnOCR-3 解析');return lightOnPage()},{close:async id=>log.push('LightOnOCR-3 '+id+' 关闭')})
 const runtime=createOcrRuntime({...f.options,config,makePaddleVl:paddleVl.make,makeLightOn:lightOn.make});t.after(()=>runtime.close())
 assert.equal((await runtime.readPage(f.a,{kind:'layout'})).engine,'LightOnOCR')
 paddleVlOk=true
 assert.equal((await runtime.readPage(f.b,{kind:'layout'})).engine,'PaddleOCR-VL')
 assert.deepEqual(log,['LightOnOCR-3 解析','LightOnOCR-3 1 关闭','PaddleOCR-VL 解析'])
})

test('runtime.close() 取消两个引擎上在途的页，等两个版面引擎都关闭才返回，之后拒绝新页',async t=>{
 const f=await fixture(t,{offlineOnly:true}),log=[]
 const slow=name=>async id=>{await new Promise(done=>setTimeout(done,30));log.push(name+' '+id+' 已关闭')}
 const hang=(started,name)=>(path,{signal})=>{started();return new Promise((_,reject)=>signal.addEventListener('abort',()=>{log.push(name+' 已取消');reject(signal.reason)},{once:true}))}
 let paddleVlStarted,lightOnStarted,checks=0
 const both=[new Promise(done=>paddleVlStarted=done),new Promise(done=>lightOnStarted=done)]
 // 第一页交给 PaddleOCR-VL；第二页时它报未安装，第二页交给 LightOnOCR-3。两页都等到取消。
 const paddleVl=fakeEngine(hang(paddleVlStarted,'PaddleOCR-VL'),{available:async()=>++checks===1?{ok:true}:{ok:false,reason:'PaddleOCR-VL 未安装（缺 测试用的模型）。'},close:slow('PaddleOCR-VL')})
 const lightOn=fakeEngine(hang(lightOnStarted,'LightOnOCR-3'),{close:slow('LightOnOCR-3')})
 const runtime=createOcrRuntime({...f.options,makePaddleVl:paddleVl.make,makeLightOn:lightOn.make})
 const reading=[assert.rejects(runtime.readPage(f.a,{kind:'layout'})),assert.rejects(runtime.readPage(f.b,{kind:'layout'}))]
 await Promise.all(both)
 await runtime.close()
 assert.deepEqual(log.sort(),['LightOnOCR-3 1 已关闭','LightOnOCR-3 已取消','PaddleOCR-VL 1 已关闭','PaddleOCR-VL 已取消'])
 await Promise.all(reading)
 await assert.rejects(runtime.readPage(f.a,{kind:'layout'}))
})

test('LightOnOCR-3 的缓存键和按引擎分组前相同：旧写法和新写法都复用分组前存下的结果，超时和其他版面字段不影响它',async t=>{
 // 两个键由按引擎分组前（aad7b91）的代码算出，页面字节固定为下面 toBuffer 的内容：defaults 用数据目录 /fixture/data 下的默认配置，custom 用扁平写法写在 ocr.layout 下的这组参数。
 const before={defaults:'0039b1f92fd8f19170e100e720d33c44c5ee845d001c392b638b3e0e59d84ace',custom:'d3537d39fac2ba4aeabe5d95e8164b76f5fe95053757e5a4c25d1fc081669a35'}
 const custom={python:'/fixture/vlm/bin/python',modelsDir:'/fixture/models/LightOn',maxTokens:2048,temperature:0,topP:1,timeoutSeconds:400}
 // 页面字节固定，键不随 PNG 编码器的版本变化。
 const fixedPage=()=>{const p={autoOrient:()=>p,flatten:()=>p,removeAlpha:()=>p,resize:()=>p,png:()=>p,metadata:async()=>({width:10,height:10}),toBuffer:async()=>Buffer.from('lighton-cache-key-fixture')};return p}
 const saved={engine:'LightOnOCR',model:'/fixture/models/LightOn',width:10,height:10,lines:[{text:'分组前的结果'}],blocks:[]}
 const stage=await mkdtemp(join(tmpdir(),'look-ocr-key-'));t.after(()=>rm(stage,{recursive:true,force:true}))
 for(const [key,layout] of [
  [before.defaults,undefined],
  [before.defaults,{idleSeconds:60,engines:['lighton','paddle-vl'],'paddle-vl':{maxEdge:1024,chart:true,maxConcurrentBlocks:2,truncatedRetries:0}}],
  [before.custom,custom],
  [before.custom,{lighton:{...custom,timeoutSeconds:60}}],
 ]){
  const config=resolveLookConfig({offlineOnly:true,...(layout?{ocr:{layout}}:{})},{Schema,home:'/fixture',dataDir:'/fixture/data',file:'fixture.json',platform:'darwin'})
  // 默认顺序下 LightOnOCR-3 排在第二：PaddleOCR-VL 按真的检查在 /fixture 下未安装，轮到 LightOnOCR-3 时查它自己的缓存。
  const runtime=createOcrRuntime({config,sharp:fixedPage,platform:'darwin',arch:'arm64',tmpDir:join(stage,'look-tmp'),
   cache:{get:async k=>k===key?saved:undefined,put:async()=>assert.fail('不应写入新结果')},
   io:{withLock:async(k,s,work)=>work(s),temp:async work=>work(stage)},
   environment:{online:async()=>assert.fail('仅本地处理时不应探测网络'),power:async()=>'ac'},speed:{estimate:async()=>({}),record:async()=>{}},
   local:{available:async()=>({ok:false}),close:async()=>{},recognize:async()=>assert.fail('不应调用文字行识别')},
   makeLightOn:()=>({available:async()=>({ok:true}),close:async()=>{},recognize:async()=>assert.fail('不应调用 LightOnOCR-3')})})
  t.after(()=>runtime.close())
  const page=await runtime.readPage('/fixture/page.png',{kind:'layout'})
  assert.equal(page.reused,true,JSON.stringify(layout));assert.equal(page.lines[0].text,'分组前的结果')
 }
})
test('实际共用 CloudBudget 先记已发失败页，限额耗尽的下一页只做本机识别',async t=>{
 const {createServer}=await import('node:http'),{once}=await import('node:events')
 const {createCloudClient,CloudBudget}=await import('../../lib/cloud.js')
 const f=await fixture(t,{power:'battery'}),cfg=structuredClone(f.options.config),ledger=new Map()
 let requests=0
 const server=createServer(async(req,res)=>{requests++;for await(const part of req)void part;res.writeHead(500);res.end('test response')})
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(done=>{server.closeAllConnections();server.close(done)}))
 cfg.cloud.maxCostPerDay=0.02;cfg.ocr.cloud.gemini.baseURL='http://127.0.0.1:'+server.address().port+'/v1beta'
 const budget=new CloudBudget({store:{read:async k=>ledger.get(k),write:async(k,v)=>ledger.set(k,v)},now:Date.now,withLock:(k,s,w)=>w(),config:cfg.cloud})
 const cloud=createCloudClient({config:cfg,budget,resolveKey:async(_provider,name)=>({name,value:'fixture-only'})})
 const runtime=createOcrRuntime({...f.options,config:cfg,gemini:undefined,cloud});t.after(()=>runtime.close())
 const first=await runtime.readPage(f.a,{kind:'lines'});assert.equal(first.receipts[0].estimatedYuan,0.02);assert.equal(first.lines[0].text,'本机');assert.match(first.notes.join(' '),/HTTP 500/)
 const capped=await runtime.readPage(f.b,{kind:'lines'});assert.deepEqual(capped.receipts,[]);assert.match(capped.notes.join(' '),/上限/)
 assert.equal(requests,1);assert.deepEqual(JSON.parse([...ledger.values()][0]),{minutes:0,yuan:0.02})
})
test('本机失败后提交云端的原因与回执一致；缓存写失败不丢本次已付费结果',async t=>{
 const f=await fixture(t);const runtime=createOcrRuntime({...f.options,
   cache:{get:()=>undefined,put:()=>{throw Error('磁盘已满')}},
   local:{available:async()=>({ok:true}),recognize:async()=>{throw Error('本地读取失败')},close:async()=>{}}})
 t.after(()=>runtime.close())
 const r=await runtime.readPage(f.a,{kind:'lines'})
 assert.equal(r.engine,'gemini');assert.equal(r.receipts.length,1);assert.match(r.receipts[0].reason,/本机.*未完成/);assert.match(r.notes.join(' '),/缓存/)
})

test('要求云端时选 OpenAI 就不调用 Gemini，云端失败只退 Paddle 行；切换提供方和模型不复用别家的版面，只用本机或先本机时复用本机版面',async t=>{
 const f=await fixture(t),config=structuredClone(f.options.config)
 let remoteCalls=0,localCalls=0,fail=false
 const openai={available:async()=>({ok:true}),async recognize(){remoteCalls++;if(fail)throw Object.assign(Error('HTTP 429'),{estimatedCost:{estimatedYuan:0.1},destination:'api.openai.com'})
   return {engine:'openai',model:config.ocr.cloud.openai.model,width:10,height:10,lines:[{text:'cloud'}],blocks:[{type:'text',text:'cloud'}],cost:{estimatedYuan:0.1},destination:'api.openai.com'}}}
 const layout={available:async()=>({ok:true}),recognize:async()=>{localCalls++;return {width:10,height:10,ms:2,text:'local',blocks:[{type:'text',text:'local'}]}},close:async()=>{}}
 async function read(image,provider,model,location,engines=['lighton']) {
   // location 为 cloud 表示会话要求用云端（运行位置是自动），其余是配置页的运行位置。
   config.ocr.cloud.provider=provider;config.ocr.cloud.openai.model=model;config.ocr.layout={...config.ocr.layout,enabled:true,engines,runLocation:location==='cloud'?'auto':location}
   const runtime=createOcrRuntime({...f.options,config,makeLightOn:()=>layout,openai});try{return await runtime.readPage(image,{kind:'layout',cloud:location==='cloud'})}finally{await runtime.close()}
 }
 assert.equal((await read(f.a,'gemini','gpt-6.1-terra','cloud')).engine,'gemini')
 const paid=await read(f.a,'openai','gpt-6.1-terra','cloud');assert.equal(paid.engine,'openai');assert.match(paid.notes.join(' '),/OpenAI.*0.1/)
 const cached=await read(f.a,'openai','gpt-6.1-terra','cloud');assert.deepEqual(cached.receipts,[]);assert.equal(cached.reused,true)
 assert.equal((await read(f.a,'openai','gpt-6.1-sol','cloud')).model,'gpt-6.1-sol');assert.equal(remoteCalls,2)
 assert.equal((await read(f.a,'openai','gpt-6.1-sol','local')).engine,'LightOnOCR');assert.equal(localCalls,1)
 assert.equal((await read(f.a,'openai','gpt-6.1-sol','auto')).engine,'LightOnOCR');assert.equal(localCalls,1);assert.equal(remoteCalls,2)
 // 默认顺序首选 PaddleOCR-VL：先本机时先查它的缓存，再按路由查云端；排在后面的 LightOnOCR-3 的结果不顶替云端的结果。
 const preferred=await read(f.a,'openai','gpt-6.1-sol','auto',['paddle-vl','lighton'])
 assert.deepEqual([preferred.engine,preferred.reused],['openai',true]);assert.equal(localCalls,1);assert.equal(remoteCalls,2)
 fail=true
 const fallback=await read(f.b,'openai','gpt-6.1-sol','cloud')
 assert.equal(fallback.kind,'lines');assert.equal(fallback.complete,false);assert.match(fallback.notes.join(' '),/OpenAI 未完成：HTTP 429/);assert.equal(fallback.receipts[0].estimatedYuan,0.1)
 assert.equal(localCalls,1);assert.deepEqual(f.seen,['gemini','local'])
})

test('先本机的版面解析在本机失败时改用云端，回执写明原因',async t=>{
 const f=await fixture(t),config=structuredClone(f.options.config)
 config.ocr.cloud.provider='openai';config.ocr.layout={...config.ocr.layout,enabled:true,runLocation:'auto'}
 const openai={available:async()=>({ok:true}),recognize:async()=>({engine:'openai',model:'m',width:10,height:10,lines:[{text:'cloud'}],blocks:[{type:'text',text:'cloud'}],cost:{estimatedYuan:0.1},destination:'api.openai.com'})}
 const layout={available:async()=>({ok:true}),recognize:async()=>{throw Error('模型加载失败')},close:async()=>{}}
 const runtime=createOcrRuntime({...f.options,config,makeLightOn:()=>layout,openai});t.after(()=>runtime.close())
 const read=await runtime.readPage(f.a,{kind:'layout'})
 assert.equal(read.engine,'openai');assert.ok(read.notes.includes('LightOnOCR-3 未完成：模型加载失败。'),read.notes.join('\n'));assert.match(read.receipts[0].reason,/本机版面解析未完成，改用云端/)
})

test('要求云端的版面解析，原因只在提交说明里写一次；先本机再改用云端时两条原因都留着',async t=>{
 const f=await fixture(t),config=structuredClone(f.options.config)
 config.ocr.layout={...config.ocr.layout,enabled:true}
 let fail=false
 const layout={available:async()=>({ok:true}),recognize:async()=>{if(fail)throw Error('模型加载失败');throw Error('要求云端时不该调用本机')},close:async()=>{}}
 const runtime=createOcrRuntime({...f.options,config,makeLightOn:()=>layout});t.after(()=>runtime.close())
 const cloud=await runtime.readPage(f.a,{kind:'layout',cloud:true})
 assert.equal(cloud.engine,'gemini');assert.equal(cloud.receipts[0].reason,'按调用要求使用云端模型进行版面解析')
 assert.deepEqual(cloud.notes.filter(line=>line.includes('按调用要求使用云端模型进行版面解析')),['本次向 Gemini（test.invalid）提交 1 页，估算 0.02 元。原因：按调用要求使用云端模型进行版面解析。'])
 fail=true
 const fallback=await runtime.readPage(f.b,{kind:'layout'})
 assert.equal(fallback.engine,'gemini');assert.match(fallback.receipts[0].reason,/本机版面解析未完成，改用云端/)
 assert.ok(fallback.notes.some(line=>!line.startsWith('本次向')&&!line.includes('未完成')),'先本机的路由原因还在')
})

test('resolveTarget 返回的模型或接口地址变化时，不复用旧模型或旧地址的识别缓存',async t=>{
 const f=await fixture(t,{power:'battery'})
 const cfg=structuredClone(f.options.config)
 cfg.ocr.layout={...cfg.ocr.layout,enabled:true,runLocation:'cloud'}
 let calls=0, target={model:'gemini-3.5-flash',yuanPerPage:0.24,baseURL:'https://ep-1.example/v1beta',fallback:false}
 const gemini={
  resolveTarget:async()=>target,
  available:async()=>({ok:true}),
  async recognize(){
   calls++
   return {engine:'gemini',model:target.model,width:10,height:10,lines:[{text:'r'+calls}],blocks:[{type:'text',text:'r'+calls}],cost:{estimatedYuan:target.yuanPerPage,pages:1},destination:'ep.example',ms:10}
  },
 }
 const runtime=createOcrRuntime({...f.options,config:cfg,gemini});t.after(()=>runtime.close())
 const first=await runtime.readPage(f.a,{kind:'layout'})
 assert.equal(first.model,'gemini-3.5-flash');assert.equal(first.lines[0].text,'r1')
 target={model:'gemini-3.1-flash-lite',yuanPerPage:0.02,baseURL:'https://ep-2.example/v1beta',fallback:true}
 const second=await runtime.readPage(f.a,{kind:'layout'})
 assert.equal(second.reused,undefined);assert.equal(second.model,'gemini-3.1-flash-lite');assert.equal(second.lines[0].text,'r2');assert.equal(calls,2)
})

test('Intel Mac 不用本机版面引擎：状态写明不支持，版面解析按运行位置只用云端，只用本机时报不支持；文字行识别照旧用本机',async t=>{
 const f=await fixture(t),config=structuredClone(f.options.config)
 config.ocr.layout={...config.ocr.layout,enabled:true}
 const intel='Intel Mac 不支持本机版面解析。请配置云端版面解析并选择允许云端的运行位置。'
 let layoutCalls=0
 const layout={available:async()=>({ok:true}),recognize:async()=>{layoutCalls++;return {width:10,height:10,ms:2,text:'local',blocks:[{type:'text',text:'local'}]}},close:async()=>{}}
 const engines={makePaddleVl:()=>layout,makeLightOn:()=>layout}
 const runtime=createOcrRuntime({...f.options,config,...engines,platform:'darwin',arch:'x64'});t.after(()=>runtime.close())
 const status=await runtime.status()
 assert.deepEqual([status['paddle-vl'],status.lighton],[{ok:false,reason:intel},{ok:false,reason:intel}])
 const page=await runtime.readPage(f.a,{kind:'layout'})
 assert.equal(page.engine,'gemini');assert.equal(page.receipts[0].reason,'使用云端版面解析。')
 const lines=await runtime.readPage(f.b,{kind:'lines'})
 assert.equal(lines.lines[0].text,'本机');assert.deepEqual(f.seen,['gemini','local'])
 config.ocr.layout.runLocation='local'
 const localOnly=createOcrRuntime({...f.options,config,...engines,platform:'darwin',arch:'x64'});t.after(()=>localOnly.close())
 await assert.rejects(localOnly.readPage(f.b,{kind:'layout'}),{code:'unsupported',message:intel})
 assert.equal(layoutCalls,0)
 const apple=createOcrRuntime({...f.options,config,...engines,platform:'darwin',arch:'arm64'});t.after(()=>apple.close())
 assert.equal((await apple.readPage(f.b,{kind:'layout'})).engine,'PaddleOCR-VL');assert.equal(layoutCalls,1)
})

// 下面接上真的 createPaddleVl：服务和版面检测进程换成 fixtures/paddle-vl 里的假进程，经真的 /usr/bin/sandbox-exec 启动。
const sandboxSkip=(()=>{
 if(process.platform!=='darwin') return '只有 macOS 有 /usr/bin/sandbox-exec'
 const probe=spawnSync('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)','/usr/bin/true'],{encoding:'utf8'})
 return probe.status===0?false:'无法运行 /usr/bin/sandbox-exec（'+(probe.error?.code??(probe.stderr.trim()||'退出码 '+probe.status))+'），例如测试本身在沙箱里，sandbox-exec 不能嵌套'
})()
const gone=pid=>{try{process.kill(pid,0);return false}catch(error){return error.code==='ESRCH'}}
// 条件里含启动假进程，慢机器上要几十秒；期限只用于不一直等下去。
async function until(check,ms=60000){
 const deadline=Date.now()+ms
 while(!await check()){
  if(Date.now()>deadline) throw Error('等待超过 '+ms+' 毫秒')
  await new Promise(done=>setTimeout(done,25))
 }
}

test('接上真的 PaddleOCR-VL 引擎：结果和速度记录写 PaddleOCR-VL / PaddleOCR-VL-1.8；重新解析后不截断的写缓存，仍截断的不写；进程报错时改用 LightOnOCR-3，原文只进日志；空闲后两个进程退出、临时目录删除',{skip:sandboxSkip,timeout:120000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),'look-ocr-paddle-vl-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const model=join(dir,'PaddleOCR-VL-1.8'),layout=join(dir,'PP-DocLayoutV3'),report=join(dir,'report'),tmp=join(dir,'look-tmp')
 for(const path of [model,layout,report]) await mkdir(path)
 await copyFile(join(paddleFixtures,'config-1.8.json'),join(model,'config.json'))
 await writeFile(join(model,'model.safetensors'),'x')
 for(const file of ['inference.json','inference.pdiparams','inference.yml']) await writeFile(join(layout,file),'x')
 const control=value=>writeFile(join(model,'fake.json'),JSON.stringify({report,...value}))
 const executable=async name=>{
  const file=join(dir,name+'.cjs')
  await writeFile(file,`#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(join(paddleFixtures,name+'.mjs')).href)})\n`);await chmod(file,0o755)
  return file
 }
 // 空闲定时器由用例触发：前三页的块请求按同一个服务进程的计数取 finish，中途不能因为空闲重启。
 const idleTimers=holdIdleTimers(t)
 const config=createConfig(Schema).resolveConfig({cache:{dir:join(dir,'cache')},offlineOnly:true,process:{killGraceMs:300},ocr:{layout:{idleSeconds:HELD_IDLE_SECONDS}}})
 Object.assign(config.ocr.layout['paddle-vl'],{python:await executable('fake-worker'),serverPython:await executable('fake-server'),modelDir:model,layoutModelDir:layout})
 const events=async()=>(await readFile(join(report,'events.jsonl'),'utf8').catch(()=>'')).split('\n').filter(Boolean).map(line=>JSON.parse(line))
 const completions=async()=>(await events()).filter(e=>e.event==='completion').length
 const cache=new Map(),samples=[],warnings=[]
 const lightOn=fakeEngine(async()=>lightOnPage())
 const runtime=createOcrRuntime({config,sharp,platform:'darwin',arch:'arm64',tmpDir:tmp,logger:{warn:message=>warnings.push(message)},makeLightOn:lightOn.make,
  cache:{get:async k=>cache.get(k),put:async(k,v)=>{cache.set(k,v)}},
  io:{withLock:async(k,s,work)=>work(s),temp:async work=>{const d=await mkdtemp(join(dir,'stage-'));try{return await work(d)}finally{await rm(d,{recursive:true,force:true})}}},
  environment:{online:async()=>assert.fail('仅本地处理时不应探测网络'),power:async()=>'ac'},speed:{estimate:async()=>({}),record:async row=>{samples.push(row)}},
  local:{available:async()=>({ok:false,reason:'未安装'}),close:async()=>{},recognize:async()=>assert.fail('不应调用文字行识别')}})
 t.after(()=>runtime.close())
 let colors=0
 const page=async()=>{const file=join(dir,'page-'+(++colors)+'.png');await sharp({create:{width:300,height:200,channels:3,background:{r:colors*30,g:200,b:120}}}).png().toFile(file);return file}
 // 假服务按收到块请求的先后取 finish：第 2 页先截断、重新解析后不截断；第 3 页两次都截断；之后都不截断。
 await control({contents:['标题'],finish:['stop','length','stop','length','length']})
 const p1=await page(),first=await runtime.readPage(p1,{kind:'layout'})
 assert.deepEqual([first.engine,first.model,first.complete,first.blocks[0].text],['PaddleOCR-VL','PaddleOCR-VL-1.8',true,'标题'])
 assert.deepEqual(samples.map(s=>[s.engine,s.model,s.units]),[['PaddleOCR-VL','PaddleOCR-VL-1.8',1]])
 assert.ok(Number.isFinite(samples[0].ms))
 assert.equal((await runtime.readPage(p1,{kind:'layout'})).reused,true)
 const p2=await page(),retried=await runtime.readPage(p2,{kind:'layout'})
 assert.deepEqual([retried.complete,retried.truncated],[true,undefined])
 assert.equal(await completions(),3)
 assert.equal((await runtime.readPage(p2,{kind:'layout'})).reused,true,'重新解析后不截断的结果写进缓存')
 const p3=await page(),cut=await runtime.readPage(p3,{kind:'layout'})
 assert.deepEqual([cut.complete,cut.truncated],[false,true])
 assert.ok(cut.notes.includes('版面解析达到输出上限，本页可能只解析了一部分。'))
 assert.equal(await completions(),5)
 const reread=await runtime.readPage(p3,{kind:'layout'})
 assert.deepEqual([reread.reused,reread.complete],[undefined,true],'仍截断的结果不写缓存，下次重新解析')
 assert.equal(await completions(),6)
 await control({workerError:"ModuleNotFoundError: No module named 'paddleocr' (/fixture/private/site-packages)"})
 const p4=await page(),failed=await runtime.readPage(p4,{kind:'layout'})
 assert.equal(failed.engine,'LightOnOCR')
 assert.ok(failed.notes.includes('PaddleOCR-VL 未完成：解析出错（ModuleNotFoundError）。改用 LightOnOCR-3。'),failed.notes.join('\n'))
 assert.equal(failed.notes.some(line=>line.includes('site-packages')),false,'进程的原始报错不进说明')
 assert.ok(warnings.some(line=>line.includes('/fixture/private/site-packages')),'原始报错写进插件日志')
 await control({})
 const p5=await page()
 assert.equal((await runtime.readPage(p5,{kind:'layout'})).engine,'PaddleOCR-VL')
 const pids=(await events()).filter(e=>e.event==='start').map(e=>e.pid)
 assert.equal(pids.length,4,'第 1–4 页用同一套服务和版面检测进程，第 4 页报错后关闭，第 5 页新起一套')
 assert.equal(pids.every(gone),false)
 idleTimers.expire()
 await until(async()=>pids.every(gone) && (await readdir(tmp)).length===0)
})

test('取消排队的最后一页后版面进程仍按空闲时间退出',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const config=structuredClone(f.options.config);config.ocr.layout.idleSeconds=0.05
 const first=Promise.withResolvers(),gate=Promise.withResolvers(),queued=Promise.withResolvers(),idle=Promise.withResolvers()
 const engine=fakeEngine(async()=>{first.resolve();await gate.promise;return paddleVlPage()},{close:idle.resolve})
 const runtime=createOcrRuntime({...f.options,config,makePaddleVl:engine.make});t.after(()=>runtime.close())
 const one=runtime.readPage(f.a,{kind:'layout'})
 await first.promise
 const cancel=new AbortController()
 const two=runtime.readPage(f.b,{kind:'layout',progress:queued.resolve,signal:cancel.signal})
 await queued.promise
 cancel.abort(Error('取消排队'))
 const cancelled=assert.rejects(two,/取消排队/)
 const prompt=await Promise.race([cancelled.then(()=>true),new Promise(done=>setTimeout(()=>done(false),20000).unref())])
 gate.resolve();await one;await cancelled
 await within(idle.promise,20000,'空闲进程未关闭')
 assert.ok(prompt,'取消的页仍在排队')
 assert.deepEqual(engine.calls,[1])
})

test('云端版面失败后保留原因和费用，不再建议同一页提交云端',async t=>{
 const {createDocs}=await import('../../lib/look/doc/index.js')
 const {parseAnchor}=await import('../../lib/look/anchor.js')
 const f=await fixture(t)
 f.gemini.recognize=async()=>{throw Object.assign(Error('HTTP 429'),{estimatedCost:{estimatedYuan:0.1},destination:'test.invalid'})}
 const docs=createDocs({...f.options,tmpDir:f.dir,ocr:f.runtime,entry:'mcp'})
 const file={realPath:f.a,originalPath:f.a,identity:f.a,size:(await readFile(f.a)).length}
 for(const assist of ['cloud','layout']) {
  const args={target:f.a,assist,images:false}
  const result=assist==='cloud'?await docs.zoom(file,parseAnchor('@0,0,1,1'),args,{}):await docs.look(file,args,{})
  assert.match(result.lines.join(' '),/HTTP 429/)
  assert.match(result.lines.join(' '),/0.1 元/)
  assert.match(result.material.join(' '),/本机/)
  assert.ok(!result.next.some(step=>step.includes('assist="cloud"')),result.next.join(' '))
  assert.match(result.next.at(-1),/子智能体/)
 }
})

for(const change of ['切换模型地址','撤销凭据']) {
 test('OCR 可用性检查后'+change+'不提交也不计费',async t=>{
  const {createCloudClient}=await import('../../lib/cloud.js')
  const f=await fixture(t)
  let target={model:'model-a',baseURL:'https://first.invalid',yuanPerPage:0.02}
  let charged=0,sent=0,revoked=false
  const cloud=createCloudClient({
   config:f.options.config,resolveOcr:async()=>target,
   resolveKey:async()=>{
    const baseURL=target.baseURL
    if(change==='切换模型地址') target={...target,model:'model-b',baseURL:'https://next.invalid'}
    return {baseURL,value:revoked?undefined:'fixture',missing:'凭据已撤销'}
   },
   budget:{run:async(_cost,work)=>{charged++;return work()}},
   fetch:async()=>{sent++;return new Response('',{status:503})},
  })
  const runtime=createOcrRuntime({...f.options,gemini:undefined,cloud});t.after(()=>runtime.close())
  const record=await runtime.readPage(f.a,{kind:'layout',cloud:true,progress:()=>{if(change==='撤销凭据') revoked=true}})
  assert.deepEqual([sent,charged],[0,0])
  assert.match(record.notes.join(' '),change==='撤销凭据'?/撤销/:/更改/)
 })
}

for (const stage of ['进度回调', '可用性检查']) test('版面排队前在' + stage + '取消，无须等待前页且仍空闲回收', async t => {
  const f = await fixture(t, { offlineOnly: true })
  const config = structuredClone(f.options.config)
  config.ocr.layout.idleSeconds = 0.05
  const first = Promise.withResolvers(), gate = Promise.withResolvers(), idle = Promise.withResolvers()
  const cancel = new AbortController()
  let second = false
  const engine = fakeEngine(async () => { first.resolve(); await gate.promise; return paddleVlPage() }, {
    async available() {
      if (second && stage === '可用性检查') cancel.abort(Error('取消第二页'))
      return { ok: true }
    },
    close: idle.resolve,
  })
  const runtime = createOcrRuntime({ ...f.options, config, makePaddleVl: engine.make })
  t.after(() => runtime.close())
  const one = runtime.readPage(f.a, { kind: 'layout' })
  await first.promise
  second = true
  const two = runtime.readPage(f.b, { kind: 'layout', signal: cancel.signal,
    progress() { if (stage === '进度回调') cancel.abort(Error('取消第二页')) },
  })
  const cancelled = assert.rejects(two, /取消第二页/)
  try { await within(cancelled, 20000, '仍在等待第一页') }
  finally { gate.resolve(); await one; await cancelled }
  await within(idle.promise, 20000, '未回收')
  assert.deepEqual(engine.calls, [1])
})

test('电源供电时关闭改用云端，文字识别和版面解析在本机不可用时都不提交页面图',async t=>{
 const f=await fixture(t,{localOk:false})
 f.options.config.ocr.pluggedCloudWhenSlow=false
 for(const [kind,image] of [['lines',f.a],['layout',f.b]]){
  const page=await f.runtime.readPage(image,{kind})
  assert.deepEqual(f.seen,[])
  assert.equal(page.complete,false)
  assert.equal(page.pageImage,image)
  assert.deepEqual(page.receipts,[])
 }
 await f.runtime.readPage(f.b,{kind:'layout',cloud:true})
 assert.deepEqual(f.seen,['gemini'])
})

test('截图的搜索、自动解析、区域识别默认留在本机，明确要求云端时才提交',async t=>{
 const {createDocumentRuntime}=await import('../../lib/look/doc/runtime.js')
 const {createScreenStore}=await import('../../lib/look/screen.js')
 const {realpath}=await import('node:fs/promises')
 const {parseAnchor}=await import('../../lib/look/anchor.js')
 const f=await fixture(t,{power:'battery'})
 const root=await realpath(f.dir)
 const config=f.options.config
 config.ocr.runLocation=config.ocr.layout.runLocation='cloud'
 config.ocr.local.python=join(root,'missing')
 config.ocr.local.modelsDir=join(root,'missing-models')
 const docs=createDocumentRuntime({...f.options,entry:'mcp',makeLocal:undefined,io:{...f.options.io,root}})
 t.after(()=>docs.close())
 for (const dir of [root,join(root,'previous')]) {
   const screen=createScreenStore({dir:join(dir,'screens'),ttlMs:3600000})
   const target=await screen.path()
   await copyFile(f.a,target)
   const file={realPath:target}
   const result=await docs.imageFind(file,'关键词',{target})
   assert.deepEqual(f.seen,[])
   assert.match(result.lines.join(' '),/install-ocr\.mjs --install/)
   await docs.look(file,{target,images:false})
   await docs.zoom(file,parseAnchor('@0,0,0.5,0.5'),{target,assist:'ocr'})
   await docs.look(file,{target,assist:'layout'})
   assert.deepEqual(f.seen,[])
   if (dir!==root) await docs.look(file,{target,assist:'cloud'})
 }
 assert.deepEqual(f.seen,['gemini'])
 const ordinary=join(root,'screenshot.png')
 await copyFile(f.b,ordinary)
 await docs.imageFind({realPath:ordinary},'关键词',{})
 assert.deepEqual(f.seen,['gemini','gemini'])
})
