import test from 'node:test'
import assert from 'node:assert/strict'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createEnvironment } from '../../lib/look/environment.js'
import { routeAsr } from '../../lib/look/router.js'

const configOf = raw => createConfig(Schema).resolveConfig(raw)
const BATTERY = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t84%; discharging; 5:12 remaining present: true\n"
const AC = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n"

function fakeEnvironment({ power = 'ac', online = true } = {}) {
  return { power: async () => power, online: async () => online }
}

test('pmset 输出判断电源，结果在缓存期内不重读', async () => {
  let now = 0, calls = 0
  let output = BATTERY
  const run = async () => { calls++; return { stdout: output, stderr: '' } }
  const environment = createEnvironment({ run, fetch: async () => new Response(''), now: () => now, config: configOf({}) })
  assert.equal(await environment.power(), 'battery')
  output = AC
  assert.equal(await environment.power(), 'battery')
  assert.equal(calls, 1)
  now = 31000
  assert.equal(await environment.power(), 'ac')
  assert.equal(calls, 2)
})

test('router.power 固定时不读 pmset', async () => {
  const run = async () => { throw Error('should not run') }
  const environment = createEnvironment({ run, fetch: async () => new Response(''), config: configOf({ router: { power: 'battery' } }) })
  assert.equal(await environment.power(), 'battery')
})

test('收到任何 HTTP 回应都算有网，连不上算没网', async () => {
  const config = configOf({})
  const up = createEnvironment({ run: async () => ({ stdout: AC }), fetch: async () => new Response('', { status: 404 }), config })
  assert.equal(await up.online('https://api.xiaomimimo.com/v1'), true)
  const down = createEnvironment({ run: async () => ({ stdout: AC }), fetch: async () => { throw Error('ENOTFOUND') }, config })
  assert.equal(await down.online('https://api.xiaomimimo.com/v1'), false)
})

test('电源供电且在线时先用本机，配置的备用引擎之后再尝试云端', async () => {
  const config = configOf({ fallback: ['parakeet'] })
  const route = await routeAsr({ config, environment: fakeEnvironment(), language: 'zh' })
  assert.deepEqual(route.args, { prefer: 'moss', fallback: ['parakeet', config.router.cloudAsr] })
  assert.deepEqual(route.notes, [])
})

test('用电池有网：先云端，本地作备用，并提示耗电', async () => {
  const config = configOf({})
  const route = await routeAsr({ config, environment: fakeEnvironment({ power: 'battery' }), language: 'de' })
  assert.deepEqual(route.args, { prefer: 'gemini', fallback: ['parakeet'] })
  assert.match(route.notes.join('\n'), /电池供电/)
  assert.match(route.notes.join('\n'), /耗电/)
})

test('日语自动路由跳过 MiMo，沿用本机或配置过的兼容云端备用', async () => {
  for (const language of ['ja', 'ja-JP']) {
    for (const router of [{}, { runLocation: 'cloud' }]) {
      const config = configOf({ router: {...router,cloudAsr:'mimo'}, fallback: ['mimo'] })
      for (const power of ['battery', 'ac']) {
        const route = await routeAsr({ config, language, platform: 'darwin',
          environment: fakeEnvironment({ power }), durationSeconds: 120,
          speed: { estimate: async () => ({ seconds: 90, notes: [] }) } })
        assert.equal(route.args.prefer, 'moss')
        assert.equal(route.args.fallback.includes('mimo'), false)
        assert.equal(route.args.adaptiveCloud, undefined)
      }
    }
  }
  const config = configOf({ router:{cloudAsr:'mimo'},fallback: ['mimo', 'gemini'] })
  const route = await routeAsr({ config, language: 'ja', platform: 'darwin', environment: fakeEnvironment({ power: 'battery' }) })
  assert.equal(route.args.prefer, 'gemini')
  assert.deepEqual(route.args.fallback, ['moss'])
})

test('日语显式指定兼容引擎可用，指定 MiMo 时在探测网络之前给出修正方法', async () => {
  const config = configOf({})
  const environment = { power: async () => 'ac', online: async () => assert.fail('不应探测网络') }
  await assert.rejects(routeAsr({ config, language: 'ja', engine: 'mimo', environment, platform: 'darwin' }),
    error => error.code === 'unsupported' && /moss|openai|gemini/.test(error.message))
  for (const engine of ['moss', 'openai', 'gemini']) {
    const route = await routeAsr({ config, language: 'ja', engine, platform: 'darwin', environment: fakeEnvironment() })
    assert.equal(route.args.engine, engine)
  }
  const windows = await routeAsr({ config, language: 'ja', platform: 'win32', environment: fakeEnvironment({ power: 'battery' }) })
  assert.equal(windows.args.prefer, 'gemini')
})

test('接电没网：只用本地，fallback 去掉云端', async () => {
  const config = configOf({ fallback: ['openai', 'parakeet'] })
  const route = await routeAsr({ config, environment: fakeEnvironment({ online: false }), language: 'zh' })
  assert.deepEqual(route.args, { prefer: 'moss', fallback: ['parakeet'] })
  assert.match(route.notes.join('\n'), /离线/)
})

test('用电池没网：不跑转写', async () => {
  const config = configOf({})
  await assert.rejects(routeAsr({ config, environment: fakeEnvironment({ power: 'battery', online: false }) }), { code: 'no_power_no_network' })
})

test('已有转写时按当前电源和设置选择引擎，关闭改用云端后也排除云端备用', async () => {
  const config = configOf({ fallback: ['openai'] })
  const offline = await routeAsr({ config, environment: fakeEnvironment({ online: false }), hasTranscript: true })
  assert.deepEqual(offline.args, { prefer:'moss', fallback: [] })
  const battery = await routeAsr({ config, environment: fakeEnvironment({ power: 'battery' }), hasTranscript: true })
  assert.equal(battery.args.prefer, config.router.cloudAsr)
  config.router.pluggedCloudWhenSlow=false
  const plugged = await routeAsr({config, environment:fakeEnvironment(), hasTranscript:true, transcriptEngine:'openai'})
  assert.deepEqual(plugged.args, {prefer:'moss',fallback:[]})
})

test('显式指定云端引擎但没网：报错写明没网', async () => {
  const config = configOf({})
  await assert.rejects(routeAsr({ config, environment: fakeEnvironment({ online: false }), engine: 'openai' }), error => error.code === 'offline' && /当前离线/.test(error.message))
  const local = await routeAsr({ config, environment: fakeEnvironment({ online: false }), engine: 'parakeet' })
  assert.deepEqual(local.args, { engine: 'parakeet', fallback: [] })
})

test('offlineOnly 时云端都不进路由，也不去探网', async () => {
  const config = configOf({ offlineOnly: true, fallback: ['mimo', 'parakeet'] })
  let probed = false
  const environment = { power: async () => 'battery', online: async () => { probed = true; return true } }
  const route = await routeAsr({ config, environment, language: 'zh' })
  assert.deepEqual(route.args, { prefer: 'moss', fallback: ['parakeet'] })
  assert.equal(probed, false)
})

test('OCR区分电池、接电、无网和离线设置；慢任务按剩余页数估时',async()=>{
  const {routeOcr}=await import('../../lib/look/router.js')
  const config={offlineOnly:false,ocr:{batteryCloudFirst:true,pluggedCloudWhenSlow:true,layout:{runLocation:'auto'},cloud:{provider:'gemini',gemini:{baseURL:'https://example.test'}}},router:{slowSeconds:40}}
  const decide=(power,online,extra={})=>routeOcr({config,environment:{power:async()=>power,online:async()=>online},pages:3,kind:'lines',localAvailable:true,...extra})
  assert.equal((await decide('battery',true)).order[0],'gemini')
  assert.equal((await decide('ac',true,{estimatedSeconds:55})).order[0],'gemini')
  assert.equal((await decide('ac',true)).order[0],'local')
  assert.deepEqual((await decide('ac',false)).order,['local'])
  await assert.rejects(decide('battery',false),{code:'no_power_no_network'})
  assert.deepEqual((await decide('ac',false,{kind:'layout'})).order,['local'])
  await assert.rejects(decide('battery',false,{kind:'layout'}),{code:'no_power_no_network'})
  config.offlineOnly=true;assert.deepEqual((await decide('battery',true)).order,['local'])
})

test('ASR 按音频分钟估算接电任务，超阈值先云后本地；显式引擎不参与估时，续转写重新估时',async()=>{
 const config=configOf({router:{slowSeconds:40}}), seen=[]
 const speed={estimate:async(engine,model,units)=>{seen.push([engine,model,units]);return {seconds:50,notes:[]}}}
 const opts={config,environment:fakeEnvironment(),speed,durationSeconds:180}
 const slow=await routeAsr(opts);assert.equal(slow.args.prefer,'gemini');assert.ok(slow.args.fallback.includes('moss'));assert.match(slow.notes.join(' '),/50 秒/)
 assert.deepEqual(seen,[['moss',config.asr.moss.model,3]])
 for(const extra of [{engine:'moss'},{hasTranscript:true},{environment:fakeEnvironment({online:false})}]) await routeAsr({...opts,...extra})
 assert.equal(seen.length,2)
 const first=await routeAsr({...opts,speed:{estimate:async()=>({seconds:undefined,notes:['速度记录已损坏']})}})
 assert.equal(first.args.prefer,'moss');assert.match(first.notes.join(' '),/损坏/)
})

test('版面解析电源供电且在线时先本机再用所选云端模型，电池供电时先云端；要求云端时只用云端；只用本机和仅本地处理不探网，这时要求云端就报错',async()=>{
 const {routeOcr}=await import('../../lib/look/router.js')
 const config=configOf({ocr:{cloud:{provider:'openai'}}}), visited=[]
 let power='ac'
 const decide=(kind,online=true,cloud=false)=>routeOcr({config,kind,cloud,pages:1,localAvailable:true,estimatedSeconds:0,environment:{power:async()=>power,online:async url=>{visited.push(url);return online}}})
 assert.deepEqual((await decide('layout')).order,['local','openai']);assert.match(visited[0],/^https:\/\/api\.openai\.com\//)
 assert.deepEqual((await decide('layout',true,true)).order,['openai'])
 await assert.rejects(decide('layout',false,true),{code:'offline'})
 assert.deepEqual((await decide('layout',false)).order,['local']);assert.equal((await decide('lines')).order[0],'local')
 power='battery';assert.deepEqual((await decide('layout')).order,['openai','local'])
 config.ocr.batteryCloudFirst=false;assert.deepEqual((await decide('layout')).order,['local','openai'])
 power='ac'
 const before=visited.length
 config.ocr.layout.runLocation='local';assert.deepEqual((await decide('layout')).order,['local']);await assert.rejects(decide('layout',true,true),{code:'unsupported'})
 config.ocr.layout.runLocation='auto';config.offlineOnly=true;assert.deepEqual((await decide('layout')).order,['local']);await assert.rejects(decide('layout',true,true),{code:'unsupported'})
 assert.equal(visited.length,before)
})

test('语音转写的运行位置：云端优先在线就先用云端，离线照常改用本机或暂停；只用本机和仅本地处理不探网，电源供电写明只用本机，电池供电也只有原来那句，指定云端引擎时拒绝',async()=>{
 const visited=[]
 const environment=(power,online)=>({power:async()=>power,online:async url=>{visited.push(url);return online}})
 const cloudFirst=configOf({router:{runLocation:'cloud'}})
 for(const power of ['ac','battery']){
  const routed=await routeAsr({config:cloudFirst,environment:environment(power,true)})
  assert.equal(routed.args.prefer,'gemini',power);assert.ok(routed.args.fallback.includes('moss'),power);assert.match(routed.notes.join(' '),/云端优先/,power)
 }
 assert.equal((await routeAsr({config:cloudFirst,environment:environment('ac',false)})).args.prefer,'moss')
 await assert.rejects(routeAsr({config:cloudFirst,environment:environment('battery',false)}),{code:'no_power_no_network'})
 const localOnly=configOf({router:{runLocation:'local'}}),before=visited.length
 for(const power of ['ac','battery']){
  const routed=await routeAsr({config:localOnly,environment:environment(power,false)})
  assert.equal(routed.args.prefer,'moss',power);assert.ok(routed.args.fallback.every(id=>!localOnly.asr[id]?.baseURL),power)
  if(power==='ac') assert.match(routed.notes.join(' '),/语音转写的运行位置设置为「只用本机」：使用本机 moss/,power)
  else {assert.match(routed.notes.join(' '),/电池供电：语音转写的运行位置设置为「只用本机」，在本机转写，耗电较多/,power);assert.doesNotMatch(routed.notes.join(' '),/：使用本机/,power)}
 }
 assert.match((await routeAsr({config:localOnly,environment:environment('battery',true)})).notes.join(' '),/只用本机.*耗电较多/)
 assert.match((await routeAsr({config:configOf({offlineOnly:true}),environment:environment('ac',false)})).notes.join(' '),/已开启「仅本地处理」：使用本机 moss/)
 await assert.rejects(routeAsr({config:localOnly,environment:environment('ac',true),engine:'mimo'}),{code:'unsupported'})
 assert.equal(visited.length,before)
 assert.doesNotMatch((await routeAsr({config:configOf({}),environment:environment('ac',true)})).notes.join(' '),/只用本机|仅本地处理/)
})

test('文字识别和版面解析的运行位置各管各的：云端优先在线先用云端，离线照常改用本机或暂停；只用本机不探网，要求云端时拒绝',async()=>{
 const {routeOcr}=await import('../../lib/look/router.js')
 const visited=[]
 const decide=(config,kind,power='ac',online=true,cloud=false)=>routeOcr({config,kind,cloud,pages:1,localAvailable:true,estimatedSeconds:0,environment:{power:async()=>power,online:async url=>{visited.push(url);return online}}})
 const cloudFirst=configOf({ocr:{runLocation:'cloud',layout:{runLocation:'cloud'}}})
 for(const kind of ['lines','layout']){
  assert.deepEqual((await decide(cloudFirst,kind)).order,['gemini','local'],kind)
  assert.deepEqual((await decide(cloudFirst,kind,'ac',false)).order,['local'],kind)
  await assert.rejects(decide(cloudFirst,kind,'battery',false),{code:'no_power_no_network'})
 }
 const localOnly=configOf({ocr:{runLocation:'local',layout:{runLocation:'local'}}}),before=visited.length
 for(const kind of ['lines','layout']) assert.deepEqual((await decide(localOnly,kind,'battery',false)).order,['local'],kind)
 await assert.rejects(decide(localOnly,'layout','ac',true,true),{code:'unsupported'})
 assert.equal(visited.length,before)
 const mixed=configOf({ocr:{runLocation:'cloud'}})
 assert.deepEqual((await decide(mixed,'lines')).order,['gemini','local'])
 assert.deepEqual((await decide(mixed,'layout')).order,['local','gemini'])
})

test('显式指定云端转写引擎时，探测该引擎的模型页地址', async () => {
  const config = configOf({ router: { cloudAsr: 'mimo' } })
  const route = await routeAsr({ config, platform: 'darwin', engine: 'openai',
    resolveBaseURL: async id => 'https://' + id + '.example/v1',
    environment: { online: async url => url === 'https://openai.example/v1' },
  })
  assert.equal(route.args.engine, 'openai')
})

test('Intel Mac 的版面解析和 Windows 一样只按运行位置用云端：三种运行位置、仅本地处理、电源、网络、要求云端和两个开关的每种组合，路由、探网和报错都相同，说明写 Intel Mac；文字行识别照旧',async()=>{
 const {routeOcr}=await import('../../lib/look/router.js')
 const configs=new Map()
 const outcome=async(platform,arch,kind,{location,offlineOnly,power,online,cloud,plugged,battery})=>{
  const raw={offlineOnly,ocr:{runLocation:location,pluggedCloudWhenSlow:plugged,batteryCloudFirst:battery,layout:{runLocation:location}}},key=JSON.stringify(raw)
  if(!configs.has(key)) configs.set(key,configOf(raw))
  const config=configs.get(key),probes=[]
  const environment={power:async()=>power,online:async url=>{probes.push(url);return online}}
  try {
   const route=await routeOcr({config,environment,kind,cloud,pages:1,localAvailable:true,estimatedSeconds:0,platform,arch})
   return {order:route.order,reason:route.reason,probes}
  } catch(error){return {code:error.code,message:error.message,probes}}
 }
 let combinations=0
 for(const location of ['auto','local','cloud']) for(const offlineOnly of [false,true]) for(const power of ['ac','battery']) for(const online of [true,false])
  for(const cloud of [false,true]) for(const plugged of [true,false]) for(const battery of [true,false]){
   const situation={location,offlineOnly,power,online,cloud,plugged,battery},label=JSON.stringify(situation)
   const intel=await outcome('darwin','x64','layout',situation),windows=await outcome('win32','x64','layout',situation)
   assert.deepEqual(intel.code?{...intel,message:intel.message.replace(/^Intel Mac /,'Windows 版')}:intel,windows,label)
   if(intel.code) assert.equal(intel.message,'Intel Mac 不支持本机版面解析。请配置云端版面解析并选择允许云端的运行位置。',label)
   else assert.deepEqual(intel.order,['gemini'],label)
   assert.deepEqual(await outcome('darwin','x64','lines',situation),await outcome('darwin','arm64','lines',situation),label)
   combinations++
  }
 assert.equal(combinations,192)
 const plugged={location:'auto',offlineOnly:false,power:'ac',online:true,cloud:false,plugged:true,battery:true}
 assert.deepEqual((await outcome('darwin','arm64','layout',plugged)).order,['local','gemini'])
 assert.deepEqual((await outcome('darwin','arm64','layout',{...plugged,location:'local'})).order,['local'])
})

test('自动转写和备用默认仅使用 Gemini 作为云端引擎，并保留明确配置的提供方',async()=>{
  for(const provider of [undefined,'mimo','moss-pro','openai']){
    const config=configOf(provider?{router:{cloudAsr:provider}}:{})
    for(const [power,seconds] of [['battery',1],['ac',60],['ac',1],['ac',undefined]]){
      const {args}=await routeAsr({config,platform:'darwin',environment:fakeEnvironment({power}),durationSeconds:60,speed:{estimate:async()=>({seconds,notes:[]})}})
      assert.deepEqual([args.prefer,...args.fallback].filter(id=>config.asr[id].baseURL),[provider??'gemini'])
    }
  }
})
