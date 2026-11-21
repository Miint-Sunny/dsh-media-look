import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { createAv } from '../lib/look/av.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'

function setup({seconds,cloudFails=false,offlineOnly=false}={}) {
  const config=resolveConfig({offlineOnly,router:{slowSeconds:1},asr:{moss:{chunkSeconds:60},mimo:{chunkSeconds:20}},audio:{cutSearchSeconds:0}})
  const calls=[],records=[],estimates=[]
  let online=true
  const speed={
    async estimate(engine,model,units) {estimates.push(units);return {seconds:seconds??(records.length?units*90:undefined),notes:[]}},
    async record(row){records.push(row)},
  }
  const io={
    withSource:async(path,scope,fn)=>fn({path,localPath:path,sha256:path,sizeBytes:12}),withLock:async(k,s,fn)=>fn(s),
    probe:async()=>({durationSec:100,hasAudio:true,hasVideo:false,audioStreams:[{index:0}],videoStreams:[],subtitleStreams:[]}),
    silence:async()=>[{start:0,end:20}],withAudio:async(p,chunk,fn)=>fn('/synth.wav'),export:async()=>({}),
  }
  const cache=new Cache({store:new MemoryStore(),now:Date.now,ttlMs:1e8,maxBytes:1e8})
  const lens=new MediaLens({config,io,cache,speed})
  for(const [id,location] of [['moss','local'],['mimo','cloud']]) lens.registerAsr({id,location,model:'显示名 '+id,async transcribe({chunk,account}){
    calls.push([id,chunk.start,chunk.end])
    if(location==='cloud'){
      if(cloudFails)throw Error('未配置凭据')
      assert.ok(chunk.end-chunk.start<=20)
      account({engine:id,destination:'asr.example',audioMinutes:(chunk.end-chunk.start)/60,estimatedCostYuan:0.01,start:chunk.start,end:chunk.end})
    }
    return {timing:'model',destination:location==='cloud'?'asr.example':'本机',segments:[{start:0,end:chunk.end-chunk.start,text:'sample'+chunk.start}]}
  }})
  const env={online:async()=>online,power:async()=>'ac'}
  const av=createAv({media:lens,config,environment:env,speed})
  const file={realPath:'/synthetic.wav',size:12}
  return {records,estimates,calls,lens,disconnect:()=>{online=false},look:(engine,language,scope={})=>av.look(file,{target:file.realPath,engine,language},scope),zoom:()=>av.zoom(file,{kind:'time',start:40,end:50},{target:file.realPath},{})}
}
test('ASR 首个有声段在本机实做，经估时后余下分段送云端，缓存复用不记速度或收费',async()=>{
 const f=setup(),result=await f.look()
 assert.deepEqual(f.calls,[['moss',20,40],['mimo',40,60],['mimo',60,80],['mimo',80,100]])
 assert.equal(f.records.length,1);assert.equal(f.records[0].model,'int5');assert.equal(f.records[0].units,1/3);assert.ok(f.records[0].ms>=0);assert.deepEqual(f.estimates,[100/60,1])
 assert.match(result.lines.join('\n'),/1(?:\.00)? 分钟/);assert.match(result.lines.join('\n'),/asr.example/);assert.match(result.lines.join('\n'),/0\.0300/);assert.match(result.lines.join('\n'),/剩余/)
 const second=await f.look();assert.equal(f.calls.length,4);assert.equal(f.records.length,1);assert.doesNotMatch(second.lines.join('\n'),/本次上传/)
})
test('ASR 云端不可用后余段回本地，只记录实际完成的本机音频；zoom 只估窗口长度',async()=>{
 const f=setup({seconds:100,cloudFails:true}),result=await f.look()
 assert.equal(f.calls.filter(x=>x[0]==='mimo').length,1);assert.equal(f.records.length,4);assert.ok(result.lines.some(x=>/本地|本机/.test(x)))
 const zoom=setup({seconds:0});await zoom.zoom();assert.deepEqual(zoom.estimates,[10/60]);assert.equal(zoom.records[0].units,10/60)
})
test('明确本机、offlineOnly 都不因慢速估计上传；本机实做仍积累速度',async()=>{
 for(const [f,engine] of [[setup({seconds:90}),'moss'],[setup({seconds:90,offlineOnly:true}),undefined]]){
   await f.look(engine);assert.ok(f.calls.every(x=>x[0]==='moss'));assert.equal(f.estimates.length,0);assert.ok(f.records.length)
 }
})

test('相同语言再次读取已由慢任务路由完成的云端转写不重跑',async()=>{
 const f=setup({seconds:90});await f.look(undefined,'en')
 const calls=f.calls.length;await f.look(undefined,'en');assert.equal(f.calls.length,calls)
})
test('首次采样后取消，剩余段不发送云端',async()=>{
 const f=setup(),controller=new AbortController()
 await assert.rejects(f.look(undefined,undefined,{signal:controller.signal,progress:e=>{if(e.stage==='transcribe'&&e.done===2)controller.abort()}}))
 assert.deepEqual(f.calls,[['moss',20,40]])
})
test('本机尾段重切按两次实际分段的音频分钟数记样本',async()=>{
 const {runAsrChain}=await import('../lib/asr/index.js')
 const records=[],engine={id:'moss',location:'local',model:'friendly name',async transcribe({chunk}){
   return {timing:'model',segments:[{start:0,end:chunk.start===0?20:40,text:'piece'}]}
 }}
 const config=resolveConfig({}),io={withAudio:async(p,chunk,fn)=>fn(p)}, speed={record:async s=>records.push(s)}
 await runAsrChain([engine],{chunk:{start:0,end:60},audioPath:'/fake'}, {config,io,speed})
 assert.deepEqual(records.map(r=>[r.model,r.units]),[['int5',1],['int5',2/3]])
})

test('断网后保留之前的云端片段，只在本机补缺口',async()=>{
 const f=setup({seconds:90});await f.zoom();assert.deepEqual(f.calls,[['mimo',40,50]])
 f.disconnect();await f.look()
 assert.ok(f.calls.slice(1).every(([id,start,end])=>id==='moss'&&(end<=40||start>=50)))
 assert.ok(f.calls.length>1)
})
