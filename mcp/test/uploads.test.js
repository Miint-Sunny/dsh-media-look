import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import Schema from '@deepseek-ai/schemastery'
import sharp from 'sharp'
import { createConfig } from '../../lib/config.js'
import { CloudBudget } from '../../lib/cloud.js'
import { FileStore } from '../../lib/io.js'
import { Cache } from '../../lib/cache.js'
import { MediaLens } from '../../lib/service.js'
import { createSettings } from '../../lib/look/settings.js'
import { createUploads } from '../../lib/look/uploads.js'
import { createCloudOcr } from '../../lib/look/ocr/cloud.js'
import { createGemini } from '../../lib/asr/gemini.js'
import { decideUpload } from '../../lib/look/router.js'
import { MemoryStore } from '../../test/support/memory-store.js'
import { tempDir } from '../../test/support/temp-dir.js'

const reply = (q,label) => ({answers:[{id:q.id,selected:[label]}]})
async function setup({answer = q=>reply(q,'允许'),keySource='models',root,fetch,sleep}={}) {
  root ??= await tempDir('look-permissions-')
  const config = createConfig(Schema).resolveConfig({dsh:{keySource},cache:{dir:root}})
  config.dataDir = root
  let origin='https://api.example'
  const withLock=async(_key,signal,fn)=>fn(signal)
  const usage=new MemoryStore()
  const budget=new CloudBudget({config:config.cloud,store:usage,withLock,now:Date.now})
  const questions=[],sent=[]
  const uploads=createUploads({
    config,io:{root,withLock},resolveBaseURL:async()=>origin,
    questions:()=>answer ? {ask:async request=>{questions.push(request);return answer(request.questions[0],request)}} : undefined,
  })
  const client=uploads.client({
    config,budget,resolveKey:async()=>({value:'fixture',baseURL:origin}),
    resolveOcr:async()=>({baseURL:origin,model:config.ocr.cloud.gemini.model,yuanPerPage:0.02}),
    readAudio:async()=>Buffer.from('audio'),
    ...(sleep?{sleep}:{}),
    fetch:async url=>{
      sent.push(url)
      if(fetch) return fetch(url)
      return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({blocks:[{type:'text',text:'fixture',area:[0,0,1,1]}]})}]}}]})
    },
  })
  const audio=(id='gemini',signal=new AbortController().signal)=>client.audio(id,{config:config.asr[id],audioPath:'fixture',chunk:{start:0,end:30},signal},100,async(_,baseURL)=>{
    sent.push(baseURL)
    return {segments:[{start:0,end:30,text:'fixture'}],timing:'model'}
  })
  const page=async()=>{
    const bytes=await sharp({create:{width:4,height:4,channels:3,background:'white'}}).png().toBuffer()
    return createCloudOcr({config,client,sharp}).recognize('fixture',{signal:new AbortController().signal,preparedImage:{bytes,width:4,height:4},purpose:'ocr'})
  }
  return {config,root,questions,sent,usage,uploads,client,audio,page,move:url=>{origin=url},record:join(root,'private','upload-consent.json')}
}

test('音频和页面图共用接收方的许可，并发时只询问一次，改提供方或地址后重新询问',async()=>{
  const gate=Promise.withResolvers(),entered=Promise.withResolvers()
  const f=await setup({answer:async q=>{entered.resolve();await gate.promise;return reply(q,'允许')}})
  const agent={}
  const work=f.uploads.run(agent,()=>Promise.all([f.audio(),f.audio(),f.page()]))
  await entered.promise
  await new Promise(done=>setTimeout(done,20))
  assert.equal(f.questions.length,1)
  assert.equal(f.sent.length,0)
  assert.equal(f.usage.rows.size,0)
  assert.equal(f.questions[0].agent,agent)
  assert.equal(f.questions[0].timeoutMs,120000)
  assert.equal(f.questions[0].questions[0].intent.kind,'approval')
  gate.resolve()
  await work
  assert.equal(f.questions.length,1)
  assert.equal(f.sent.length,3)
  const next=await setup({root:f.root})
  await next.audio()
  assert.equal(next.questions.length,0)
  await next.audio('openai')
  next.move('https://another.example')
  await next.page()
  assert.equal(next.questions.length,2)
  assert.match(next.questions[1].questions[0].detail,/页面图.*0\.02.*每日/)
  assert.doesNotMatch(await readFile(f.record,'utf8'),/fixture|audioPath/)
})

test('官方地址只显示提供方名称，自定义地址一并显示',async()=>{
  for(const [url,zh,en] of [
    ['https://generativelanguage.googleapis.com/v1beta','允许 media look 向 Google (Gemini) 上传页面图？','Allow media look to send this page image to Google (Gemini)?'],
    ['https://relay.example/v1','允许 media look 向 Google (Gemini) · https://relay.example 上传页面图？','Allow media look to send this page image to Google (Gemini) · https://relay.example?'],
  ]) {
    const f=await setup()
    f.move(url)
    await f.page()
    assert.deepEqual(f.questions[0].questions[0].intent.display.question,{zh,en})
  }
})

test('拒绝按接收方保留，无法提问、超时、取消和无效答案仅影响本次调用，均不扣额',async()=>{
  for(const [answer,reason] of [
    [q=>reply(q,'只用本机'),/未允许/],
    [null,/无法显示/],
    [()=>{throw Object.assign(Error(),{code:'ASK_TIMED_OUT'})},/超时/],
    [()=>{throw Object.assign(Error(),{code:'ASK_CANCELLED'})},/取消/],
    [()=>({answers:[{id:'other',selected:['允许']}]}),/有效/],
    [q=>({answers:[{id:q.id,selected:['允许'],custom:'其他'}]}),/有效/],
    [q=>({answers:[{id:q.id,selected:['允许','只用本机']}]}),/有效/],
  ]){
    const f=await setup({answer})
    await f.uploads.run({},async()=>{
      await assert.rejects(f.audio(),reason)
      await assert.rejects(f.page(),reason)
    })
    assert.equal(f.questions.length,answer?1:0)
    assert.equal(f.sent.length,0)
    assert.equal(f.usage.rows.size,0)
    const again=await setup({root:f.root})
    if (reason.test('未允许')) {
      await assert.rejects(again.audio(),/未允许/)
      assert.equal(again.questions.length,0)
    } else {
      await assert.rejects(readFile(f.record),{code:'ENOENT'})
      await again.audio()
      assert.equal(again.questions.length,1)
    }
  }
})

test('获得许可后，提供方在音频传出之前拒绝请求，额度同样退还',async()=>{
  const f=await setup({fetch:()=>new Response('{}',{status:401})}),accounted=[]
  await assert.rejects(createGemini(f.client).transcribe({config:f.config.asr.gemini,audioPath:'fixture',chunk:{start:0,end:60},account:entry=>accounted.push(entry)}),/HTTP 401/)
  assert.equal(f.questions.length,1)
  assert.equal(f.sent.length,1)
  assert.deepEqual([...f.usage.rows.values()].map(text=>JSON.parse(text)),[{minutes:0,yuan:0}])
  assert.deepEqual(accounted,[])
})

test('已取消的调用不保存迟到的回答，确认期间接收方改变不发送、不扣额',async()=>{
  const controller=new AbortController()
  const cancelled=await setup({answer:q=>{controller.abort();return reply(q,'允许')}})
  await assert.rejects(cancelled.audio('gemini',controller.signal),{name:'AbortError'})
  await assert.rejects(readFile(cancelled.record),{code:'ENOENT'})
  const f=await setup({answer:q=>{f.move('https://new.example');return reply(q,'允许')}})
  await assert.rejects(f.audio(),/地址已更改/)
  assert.equal(f.sent.length,0)
  assert.equal(f.usage.rows.size,0)
})

test('专用密钥文件不询问，费用上限和仅本地处理仍生效',async()=>{
  const f=await setup({keySource:'file'})
  await f.audio()
  await f.page()
  f.config.cloud.maxCostPerDay=0
  await assert.rejects(f.audio(),/上限/)
  f.config.offlineOnly=true
  await assert.rejects(f.page(),/offlineOnly/)
  assert.equal(f.sent.length,2)
  assert.equal(f.questions.length,0)
  await assert.rejects(readFile(f.record),{code:'ENOENT'})
})

test('有同一主机的转写费用记录时仍按接收方询问，并沿用保存的回答',async()=>{
  const f=await setup({answer:q=>reply(q,'只用本机')})
  await new FileStore(join(f.root,'usage')).write('2026-01-01',JSON.stringify({minutes:1,yuan:0.024}))
  const store=new FileStore(join(f.root,'entries'))
  await store.write('a'.repeat(64),JSON.stringify({version:1,createdAt:Date.now(),value:{
    engine:'gemini',location:'cloud',destination:'api.example',cost:{audioMinutes:1,estimatedYuan:0.024,basis:'configured-rate'},
  }}))
  assert.equal((await f.uploads.recipients()).find(row=>row.provider==='gemini').value,'ask')
  await assert.rejects(f.page(),/未允许/)
  assert.equal(f.questions.length,1)
  assert.equal(f.sent.length,0)
  const next=await setup({root:f.root})
  await assert.rejects(next.audio(),/未允许/)
  assert.equal(next.questions.length,0)
  next.move('https://api.example:8443/v1')
  await next.audio()
  assert.equal(next.questions.length,1)
  assert.deepEqual(JSON.parse(await new FileStore(join(f.root,'usage')).read('2026-01-01')),{minutes:1,yuan:0.024})
})

test('明确要求云端也不能代替用户回答，无法提问时按本机分段转写并说明原因',async()=>{
  const f=await setup({answer:null})
  const io={
    withSource:async(path,scope,fn)=>fn({path,localPath:path,sha256:'abc',sizeBytes:12}),withLock:async(k,s,fn)=>fn(s),
    probe:async()=>({durationSec:30,hasAudio:true,hasVideo:false,audioStreams:[{index:0}],videoStreams:[],subtitleStreams:[]}),
    silence:async()=>[],withAudio:async(p,chunk,fn)=>fn('/fixture.wav'),export:async()=>({}),
  }
  const cache=new Cache({store:new MemoryStore(),now:Date.now,ttlMs:1e8,maxBytes:1e8})
  const lens=new MediaLens({config:f.config,io,cache,uploadBlock:f.uploads.blocked})
  lens.registerAsr({id:'moss',location:'local',transcribe:async()=>({timing:'model',segments:[{start:0,end:30,text:'local'}]})})
  lens.registerAsr({id:'gemini',location:'cloud',transcribe:()=>f.audio()})
  const result=await f.uploads.run({},()=>lens.transcribe({path:'test.wav',engine:'gemini'}))
  assert.deepEqual(result.manifest.transcript.enginesUsed,['moss'])
  assert.match(result.asrRouteNotes.join(' '),/无法显示上传确认/)
  assert.equal(f.sent.length,0)
})

test('上传判断表覆盖用途、电源、网络、运行位置、可用性、开关和许可',()=>{
  const config=createConfig(Schema).resolveConfig({})
  const defaults={config,power:'ac',online:true,consent:true,cloud:'gemini',localId:'moss'}
  for(const [purpose,extra,expected] of [
    ['asr',{},['local','gemini']],['asr',{estimatedSeconds:50},['gemini','local']],
    ['asr',{online:false},['local']],['asr',{power:'battery',consent:false},['local']],
    ['ocr',{localAvailable:false},['gemini','local']],['ocr',{power:'battery'},['gemini','local']],
    ['layout',{location:'local'},['local']],['layout',{location:'cloud'},['gemini','local']],
    ['layout',{plugged:false},['local']],['layout',{explicit:true,consent:false},['local']],
    ['layout',{screenshot:true,location:'cloud'},['local']],['ocr',{screenshot:true,power:'battery'},['local']],
    ['layout',{screenshot:true,explicit:true},['gemini']],['layout',{screenshot:true,explicit:true,consent:false},['local']],
    ['archive',{enabled:true},['archive.org']],['archive',{enabled:true,archiveReason:'unsupported_failure'},[]],
    ['archive',{enabled:false},[]],['archive',{enabled:true,offlineOnly:true},[]],
  ]){
    config.ocr.layout.runLocation=extra.location??'auto'
    config.ocr.pluggedCloudWhenSlow=extra.plugged??true
    config.web.archive.enabled=extra.enabled??false
    config.offlineOnly=extra.offlineOnly??false
    const route=decideUpload({...defaults,purpose,...extra})
    assert.deepEqual(route.order,expected,JSON.stringify({purpose,extra}))
  }
})

test('扣费前重新核对上传许可，等待期间改为只用本机就不再提交',async()=>{
  const f=await setup()
  const [row]=await f.uploads.recipients()
  const settings=f.uploads.settings(createSettings({home:f.root,env:{MEDIA_LOOK_HOME:f.root},Schema}))
  const {version}=await settings.read()
  const change=(expected,value)=>settings.save({version,changes:{uploadConsent:{[row.key]:{expected,value}}}})
  await change('ask','allow')
  const client=f.uploads.client({config:f.config,resolveKey:async()=>({value:'fixture',baseURL:row.origin}),readAudio:async()=>Buffer.from('audio'),
    budget:{async run(cost,send,signal,authorize){
      await change('allow','local')
      await authorize()
      return send()
    }}})
  await assert.rejects(client.audio('gemini',{config:f.config.asr.gemini,signal:new AbortController().signal,chunk:{start:0,end:10}},50,()=>assert.fail('未获许可')),/未允许/)
  assert.equal(f.questions.length,0)
  await assert.rejects(change('allow','allow'),{code:'conflict'})
  assert.equal((await f.uploads.recipients())[0].value,'local')
})

test('被限流等待期间改为只用本机，音频和页面图都不再重发',async()=>{
  for(const kind of ['audio','page']) {
    let f
    f=await setup({fetch:async()=>new Response('',{status:429}),
      sleep:async()=>writeFile(f.record,JSON.stringify({version:1,choices:{'gemini https://api.example':'local'}}))})
    const audio=()=>f.client.audio('gemini',{config:f.config.asr.gemini,audioPath:'fixture',chunk:{start:0,end:30}},100,
      (_,baseURL,request)=>request.json('gemini',{...f.config.asr.gemini,baseURL},baseURL+'/interactions',{method:'POST'}))
    await assert.rejects(f.uploads.run({},kind==='audio' ? audio : f.page),{code:'upload_declined'})
    assert.equal(f.sent.length,1,kind)
    assert.equal(f.questions.length,1)
  }
})

test('上传许可记录损坏时不从旧费用或工具参数推断同意',async()=>{
  const f=await setup()
  await new FileStore(join(f.root,'private')).write('upload-consent','{')
  await assert.rejects(f.audio(),/无法核对/)
  assert.equal(f.sent.length,0)
  assert.equal(f.usage.rows.size,0)
  assert.equal(await readFile(f.record,'utf8'),'{')
})

for (const changed of ['permission', 'config', 'backup', 'none']) test('保存期间重新核对上传许可、配置和备份，冲突时不写入本次修改：'+changed, async () => {
  const f = await setup()
  const file = join(f.root,'config.json'), backup = file+'.prev'
  const initial = '{"router":{"runLocation":"auto"}}', other = '{"offlineOnly":true}'
  await writeFile(file,initial)
  await writeFile(backup,'{}')
  let duringRead
  const settings = f.uploads.settings(createSettings({
    home:f.root, env:{MEDIA_LOOK_HOME:f.root}, Schema,
    readCloud: async () => { await duringRead?.() },
  }))
  const {version} = await settings.read()
  const [row] = await f.uploads.recipients()
  duringRead = async () => {
    duringRead = undefined
    if (changed==='permission') await f.audio()
    if (changed==='config') await writeFile(file,other)
    if (changed==='backup') await writeFile(backup,other)
  }
  let published = 0
  const changes = {'router.runLocation':'local',uploadConsent:{[row.key]:{expected:'ask',value:'local'}}}
  const saved = settings.save({version,changes},()=>published++)
  if (changed==='none') {
    assert.equal((await saved).values['router.runLocation'],'local')
    assert.equal((await f.uploads.recipients())[0].value,'local')
    assert.equal(await readFile(backup,'utf8'),initial)
    assert.equal(published,1)
  } else {
    await assert.rejects(saved,{code:'conflict'})
    assert.equal(await readFile(file,'utf8'),changed==='config' ? other : initial)
    assert.equal(await readFile(backup,'utf8'),changed==='backup' ? other : '{}')
    assert.equal((await f.uploads.recipients())[0].value,changed==='permission' ? 'allow' : 'ask')
    assert.equal(published,0)
  }
})

// 配置和许可要么都保存，要么许可不比原来宽松。
for (const [from, to, blocked, after] of [
  ['local', 'allow', '.', 'local'], ['local', 'allow', 'private', 'local'],
  ['allow', 'local', '.', 'local'], ['allow', 'local', 'private', 'allow'],
]) test(`配置或许可无法写入时不单独放宽上传许可：${from} 改为 ${to}，${blocked === '.' ? '数据目录' : '许可目录'}只读`, async () => {
  const f = await setup()
  const file = join(f.root, 'config.json'), initial = '{"router":{"runLocation":"auto"}}'
  await writeFile(file, initial)
  const [row] = await f.uploads.recipients()
  await new FileStore(join(f.root, 'private')).write('upload-consent', JSON.stringify({ version: 1, choices: { [row.key]: from } }))
  await mkdir(join(f.root, 'locks'), { recursive: true })
  const settings = f.uploads.settings(createSettings({ home: f.root, env: { MEDIA_LOOK_HOME: f.root }, Schema }))
  const { version } = await settings.read()
  const changes = { 'router.slowSeconds': 41, uploadConsent: { [row.key]: { expected: from, value: to } } }
  let published = 0
  await chmod(join(f.root, blocked), 0o500)
  try { await assert.rejects(settings.save({ version, changes }, () => published++)) }
  finally { await chmod(join(f.root, blocked), 0o700) }
  assert.equal((await f.uploads.recipients())[0].value, after)
  assert.equal(await readFile(file, 'utf8'), initial)
  assert.equal(published, 0)
  // 目录恢复可写以后，同样的修改可以保存。
  const again = await settings.read()
  changes.uploadConsent[row.key].expected = after
  await settings.save({ version: again.version, changes }, () => published++)
  assert.equal((await f.uploads.recipients())[0].value, to)
  assert.equal(published, 1)
})
