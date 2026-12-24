import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { createAv } from '../lib/look/av.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'

function setup({seconds,localFails=false,cloudFails=false,offlineOnly=false}={}) {
  const config=resolveConfig({offlineOnly,router:{slowSeconds:1,cloudAsr:'mimo'},asr:{moss:{chunkSeconds:60},mimo:{chunkSeconds:20}},audio:{cutSearchSeconds:0}})
  const calls=[],records=[],estimates=[]
  let online=true,power='ac'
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
    if(location==='local' && localFails) throw Error('本机转写超时')
    if(location==='cloud'){
      if(cloudFails)throw Error('未配置凭据')
      assert.ok(chunk.end-chunk.start<=20)
      account({engine:id,destination:'asr.example',audioMinutes:(chunk.end-chunk.start)/60,estimatedCostYuan:0.01,start:chunk.start,end:chunk.end})
    }
    return {timing:'model',destination:location==='cloud'?'asr.example':'本机',segments:[{start:0,end:chunk.end-chunk.start,text:'sample'+chunk.start}]}
  }})
  const env={online:async()=>online,power:async()=>power}
  const av=createAv({media:lens,config,environment:env,speed})
  const file={realPath:'/synthetic.wav',size:12}
  return {records,estimates,calls,lens,setPower:value=>power=value,disconnect:()=>{online=false},look:(engine,language,scope={})=>av.look(file,{target:file.realPath,engine,language},scope),zoom:()=>av.zoom(file,{kind:'time',start:40,end:50},{target:file.realPath},{})}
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

test('电池供电时只转写一段，接通电源后按当前设置用本机补齐，保留已转写的内容',async()=>{
 const f=setup({seconds:90})
 f.lens.config.router.pluggedCloudWhenSlow=false
 f.lens.config.fallback=['mimo']
 f.setPower('battery')
 await f.zoom()
 assert.deepEqual(f.calls,[['mimo',40,50]])
 f.setPower('ac')
 const result=await f.look()
 assert.ok(f.calls.length>1)
 assert.ok(f.calls.slice(1).every(([id,start,end])=>id==='moss'&&(end<=40||start>=50)),JSON.stringify(f.calls))
 assert.match(result.material.join(' '),/sample40/)
})

test('本机曾快速完成转写但本次超时，仅在允许改用云端时使用配置的备用引擎',async()=>{
 for(const mode of ['auto','off','local','offline','explicit']){
  const f=setup({seconds:0,localFails:true,offlineOnly:mode==='offline'})
  if(mode==='off') f.lens.config.router.pluggedCloudWhenSlow=false
  if(mode==='local') f.lens.config.router.runLocation='local'
  const result=await f.look(mode==='explicit'?'moss':undefined)
  assert.equal(f.calls.some(([id])=>id==='mimo'),mode==='auto',mode)
  if(mode==='auto') assert.match(result.material.join(' '),/sample20/)
 }
})

test('自动转写的云端引擎未注册时仍能使用本机，原引擎不再可用也保留已完成区间',async()=>{
 for(const first of ['local','cloud']){
  const f=setup({seconds:0})
  f.setPower('battery')
  if(first==='local') f.lens.asr.delete('mimo')
  await f.zoom()
  assert.deepEqual(f.calls,[[first==='local'?'moss':'mimo',40,50]])
  f.lens.asr.delete('mimo')
  f.setPower('ac')
  const result=await f.look()
  assert.ok(f.calls.length>1)
  assert.ok(f.calls.slice(1).every(([id,start,end])=>id==='moss'&&(end<=40||start>=50)))
  assert.match(result.material.join(' '),/sample40/)
  assert.equal(result.ui.coverage.done,100)
 }
})

test('按当前设置补齐后，自动查看保留各段，指定本机重听只替换原来的云端段',async()=>{
  const f=setup({seconds:90})
  f.setPower('battery')
  await f.zoom()
  assert.deepEqual(f.calls,[['mimo',40,50]])
  f.lens.config.router.pluggedCloudWhenSlow=false
  f.setPower('ac')
  await f.look()
  assert.ok(f.calls.slice(1).every(([id,start,end])=>id==='moss' && (end<=40 || start>=50)))
  f.calls.length=0
  f.setPower('battery')
  await f.look()
  assert.deepEqual(f.calls,[])
  await f.look('moss')
  assert.deepEqual(f.calls,[['moss',40,50]])
})

function recording({ duration = 1200, labelled = true } = {}) {
  const f = setup(), { lens } = f
  const { config, io } = lens
  config.router.slowSeconds = 40
  config.router.cloudAsr = 'gemini'
  config.asr.moss.chunkSeconds = 600
  io.silence = async () => []
  io.probe = async () => ({ durationSec: duration, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] })
  const calls = [], estimates = []
  for (const id of ['moss', 'parakeet', 'gemini']) lens.asr.set(id, {
    id, location: id === 'gemini' ? 'cloud' : 'local', speakers: () => id !== 'parakeet',
    async transcribe({ chunk, language }) {
      calls.push([id, chunk.start, chunk.end, language])
      return { timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text: 'speech', ...(labelled ? { speaker: 'S1' } : {}) }] }
    },
  })
  const speed = { async estimate(engine, model, minutes) {
    estimates.push([engine, minutes])
    return { seconds: minutes * 6, notes: [] }
  } }
  let power = 'ac'
  const av = createAv({ media: lens, config, platform: 'darwin', speed, environment: { power: async () => power, online: async () => true } })
  const target = '/synthetic.wav', file = { realPath: target }
  return { lens, calls, estimates, setPower: value => { power = value },
    look: (args = {}) => av.look(file, { target, ...args }, {}),
    find: (args = {}) => av.find(file, 'speech', { target, ...args }, {}),
    zoom: (start, end, args = {}) => av.zoom(file, { kind: 'time', start, end }, { target, ...args }, {}) }
}

test('续转写只估算缺失区间和实际需要的说话人重叠，全部复用时跳过估算', async () => {
  for (const [op, labelled, seconds] of [['look', true, 70], ['find', true, 70], ['zoom', true, 10], ['look', false, 10]]) {
    const f = recording({ labelled })
    await f.zoom(0, 1190, { engine: 'moss' })
    f.calls.length = 0
    const read = () => op === 'zoom' ? f.zoom(1190, 1200) : f[op]()
    await read()
    assert.deepEqual(f.estimates, [['moss', seconds / 60]], op)
    assert.deepEqual(f.calls, [['moss', 1200 - seconds, 1200, 'auto']], op)
    await read()
    assert.equal(f.estimates.length, 1)
    assert.equal(f.calls.length, 1)
  }
})

test('估时合并多个缺口的用时，按请求起点限制重叠，计入新分段之间的重叠', async () => {
  const f = recording()
  await f.zoom(0, 100, { engine: 'moss' })
  await f.zoom(110, 200, { engine: 'moss' })
  await f.zoom(75, 800)
  assert.deepEqual(f.estimates, [['moss', (25 + 10 + 60 + 600 + 60) / 60]])
})

test('续转写先按本次语言或已有转写语言选择和估算引擎', async () => {
  for (const op of ['look', 'zoom', 'find']) {
    const f = recording({ duration: 60 })
    await f.zoom(0, 30, { language: 'de' })
    f.estimates.length = 0
    assert.match((await f.look({ dryRun: true })).lines.join(' '), /parakeet（language=de）/)
    if (op === 'zoom') await f.zoom(30, 60)
    else await f[op]()
    assert.deepEqual(f.calls, [['parakeet', 0, 30, 'de'], ['parakeet', 30, 60, 'de']], op)
    assert.deepEqual(f.estimates, [['parakeet', 0.5]])
  }
  const f = recording({ duration: 60 })
  await f.zoom(0, 30, { language: 'de' })
  await f.zoom(30, 45, { language: 'en' })
  await f.zoom(45, 60, { engine: 'gemini' })
  assert.deepEqual(f.calls.slice(1), [['moss', 30, 45, 'en'], ['gemini', 45, 60, 'de']])
  await f.look()
  assert.equal(f.calls.length, 3)
})

test('未重复语言提示时，续转写同样排除不支持日语的 MiMo', async () => {
  const f = recording({ duration: 60, labelled: false })
  f.lens.config.router.cloudAsr = 'mimo'
  await f.zoom(0, 30, { engine: 'moss', language: 'ja' })
  f.setPower('battery')
  await assert.rejects(f.zoom(30, 60, { engine: 'mimo' }), /不支持日语/)
  await f.find()
  assert.deepEqual(f.calls.at(-1), ['moss', 30, 60, 'ja'])
})

test('电源切换后完全复用转写时，查看和搜索均不报告改用备用引擎', async () => {
  const f = recording({ duration: 60 })
  await f.look({ engine: 'moss' })
  f.setPower('battery')
  for (const result of [await f.find(), await f.look(), await f.zoom(10, 20), await f.look({ language: 'auto' })]) {
    for (const text of [result.lines, result.ui.notes]) {
      assert.doesNotMatch(text.join(' '), /未成功|改用|优先使用云端/)
      assert.match(text.join(' '), /复用.*转写/)
    }
  }
  assert.deepEqual(f.calls, [['moss', 0, 60, 'auto']])
})

test('云端引擎确实失败时说明改用本机，复用同一份结果时不重复报告', async () => {
  const f = setup({ cloudFails: true, seconds: 100 })
  assert.match((await f.look()).lines.join(' '), /mimo 未成功，已改用 moss.*耗电/)
  assert.doesNotMatch((await f.look()).lines.join(' '), /未成功，已改用/)
})
