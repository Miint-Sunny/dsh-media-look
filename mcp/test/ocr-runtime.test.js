import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createOcrRuntime } from '../../lib/look/ocr/runtime.js'

async function fixture(t,{offlineOnly=false,power='ac',online=true,localOk=true,layout=false}={}){
 const dir=await mkdtemp(join(tmpdir(),'look-ocr-router-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const config=createConfig(Schema).resolveConfig({cache:{dir},offlineOnly,router:{slowSeconds:1},ocr:{maxInputPixels:100}})
 const cache=new Map(),seen=[],samples=[];let currentPower=power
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
 const a=join(dir,'a.png'),b=join(dir,'b.png')
 for(const [file,color] of [[a,'red'],[b,'blue']]) {const inner=await sharp({create:{width:10,height:10,channels:3,background:color}}).png().toBuffer()
  await sharp({create:{width:20,height:20,channels:4,background:{r:0,g:0,b:0,alpha:0}}}).composite([{input:inner,left:5,top:5}]).png().toFile(file)}
 const options={config,cache:{get:k=>cache.get(k),put:(k,v)=>cache.set(k,v)},io,sharp,environment,speed,gemini,makeLocal}
 if(layout) options.layout=layout
 const runtime=createOcrRuntime(options);t.after(()=>runtime.close())
 return {runtime,seen,samples,a,b,gemini,setPower:v=>currentPower=v,options}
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
test('版面进程按页串行，闲置到期关闭，下一次未缓存页新开一个进程',async t=>{
 const f=await fixture(t,{offlineOnly:true})
 const config=structuredClone(f.options.config);config.ocr.layout={enabled:true,python:process.execPath,modelsDir:config.cache.dir};await writeFile(join(config.cache.dir,'config.json'),'{}');config.ocr.local.idleSeconds=0.02
 let made=0,active=0,max=0,closed;const idle=new Promise(done=>closed=done)
 let enter,release;const first=new Promise(done=>enter=done),gate=new Promise(done=>release=done)
 const makeLayout=()=>{made++;return {async recognize(){active++;max=Math.max(max,active);enter();await gate;active--;return {width:10,height:10,blocks:[],text:'',ms:2}},async close(){closed()}}}
 const runtime=createOcrRuntime({...f.options,config,makeLayout});t.after(()=>runtime.close())
 const r=runtime.readPage(f.a,{kind:'layout'});await first;let queued;const entered=new Promise(done=>queued=done)
 const second=runtime.readPage(f.b,{kind:'layout',progress:queued});await entered;release();await Promise.all([r,second]);assert.equal(max,1)
 await Promise.race([idle,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('版面进程未闲置释放')),1500);t.after(()=>clearTimeout(timer))})])
 await runtime.readPage(f.a,{kind:'layout',lang:'de'});assert.equal(made,2)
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
 async function read(image,provider,model,location) {
   // location 为 cloud 表示会话要求用云端（运行位置是自动），其余是配置页的运行位置。
   config.ocr.cloud.provider=provider;config.ocr.cloud.openai.model=model;config.ocr.layout={...config.ocr.layout,enabled:true,runLocation:location==='cloud'?'auto':location}
   const runtime=createOcrRuntime({...f.options,config,layout,openai});try{return await runtime.readPage(image,{kind:'layout',cloud:location==='cloud'})}finally{await runtime.close()}
 }
 assert.equal((await read(f.a,'gemini','gpt-6.1-terra','cloud')).engine,'gemini')
 const paid=await read(f.a,'openai','gpt-6.1-terra','cloud');assert.equal(paid.engine,'openai');assert.match(paid.notes.join(' '),/OpenAI.*0.1/)
 const cached=await read(f.a,'openai','gpt-6.1-terra','cloud');assert.deepEqual(cached.receipts,[]);assert.equal(cached.reused,true)
 assert.equal((await read(f.a,'openai','gpt-6.1-sol','cloud')).model,'gpt-6.1-sol');assert.equal(remoteCalls,2)
 assert.equal((await read(f.a,'openai','gpt-6.1-sol','local')).engine,'LightOnOCR');assert.equal(localCalls,1)
 assert.equal((await read(f.a,'openai','gpt-6.1-sol','auto')).engine,'LightOnOCR');assert.equal(localCalls,1);assert.equal(remoteCalls,2)
 fail=true
 const fallback=await read(f.b,'openai','gpt-6.1-sol','cloud')
 assert.equal(fallback.kind,'lines');assert.equal(fallback.complete,false);assert.match(fallback.notes.join(' '),/OpenAI.*429/);assert.equal(fallback.receipts[0].estimatedYuan,0.1)
 assert.equal(localCalls,1);assert.deepEqual(f.seen,['gemini','local'])
})

test('先本机的版面解析在本机失败时改用云端，回执写明原因',async t=>{
 const f=await fixture(t),config=structuredClone(f.options.config)
 config.ocr.cloud.provider='openai';config.ocr.layout={...config.ocr.layout,enabled:true,runLocation:'auto'}
 const openai={available:async()=>({ok:true}),recognize:async()=>({engine:'openai',model:'m',width:10,height:10,lines:[{text:'cloud'}],blocks:[{type:'text',text:'cloud'}],cost:{estimatedYuan:0.1},destination:'api.openai.com'})}
 const layout={available:async()=>({ok:true}),recognize:async()=>{throw Error('模型加载失败')},close:async()=>{}}
 const runtime=createOcrRuntime({...f.options,config,layout,openai});t.after(()=>runtime.close())
 const read=await runtime.readPage(f.a,{kind:'layout'})
 assert.equal(read.engine,'openai');assert.match(read.notes.join(' '),/本机识别未完成：模型加载失败/);assert.match(read.receipts[0].reason,/本机版面解析未完成，改用云端/)
})

test('要求云端的版面解析，原因只在提交说明里写一次；先本机再改用云端时两条原因都留着',async t=>{
 const f=await fixture(t),config=structuredClone(f.options.config)
 config.ocr.layout={...config.ocr.layout,enabled:true}
 let fail=false
 const layout={available:async()=>({ok:true}),recognize:async()=>{if(fail)throw Error('模型加载失败');throw Error('要求云端时不该调用本机')},close:async()=>{}}
 const runtime=createOcrRuntime({...f.options,config,layout});t.after(()=>runtime.close())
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
