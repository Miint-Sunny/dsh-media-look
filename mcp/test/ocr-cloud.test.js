import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp,rm,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { fileKeys } from '../../lib/look/keys.js'
import { CloudBudget,createCloudClient } from '../../lib/cloud.js'
import { createGeminiOcr } from '../../lib/look/ocr/cloud.js'

const payload=blocks=>({candidates:[{finishReason:'STOP',content:{parts:[{thought:true,text:'omitted'},{text:JSON.stringify({blocks})}]}}]})
async function fixture(t,respond,{limit=1,offlineOnly=false}={}) {
  const calls=[],usage=new Map()
  const server=createServer(async(req,res)=>{
    const bytes=[];for await(const part of req)bytes.push(part)
    calls.push({url:req.url,key:req.headers['x-goog-api-key'],body:JSON.parse(Buffer.concat(bytes).toString())})
    const [code,body,headers]=respond(calls.length);res.writeHead(code,{'Content-Type':'application/json',...headers});res.end(JSON.stringify(body))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>new Promise(done=>{server.closeAllConnections();server.close(done)}))
  const dir=await mkdtemp(join(tmpdir(),'look-cloud-ocr-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const image=join(dir,'sample.png'),file=join(dir,'keys.env')
  await sharp({create:{width:200,height:100,channels:3,background:'white'}}).png().toFile(image)
  const config=createConfig(Schema).resolveConfig({offlineOnly,cloud:{maxCostPerDay:limit},ocr:{cloud:{gemini:{baseURL:'http://127.0.0.1:'+server.address().port+'/v1beta'}}}})
  const budget=new CloudBudget({config:config.cloud,now:Date.now,withLock:async(k,s,f)=>f(),store:{read:async k=>usage.get(k),write:async(k,v)=>usage.set(k,v)}})
  const client=createCloudClient({config,budget,resolveKey:fileKeys(file)})
  return {ocr:createGeminiOcr({config,client,sharp}),usage,calls,image,key:v=>writeFile(file,'GEMINI_API_KEY='+v)}
}
test('Gemini 收一页高分辨率图并返回归一化块、原图像素区域、无框文本，先扣额度',async t=>{
 const f=await fixture(t,()=>[200,payload([{type:'formula',latex:'x^2',box_2d:[100,200,400,800]},{type:'text',text:'无框正文'},{type:'figure',text:'曲线图'},{type:'table',markdown:'|A|B|'}])],{limit:0.02})
 assert.equal((await f.ocr.available()).ok,false);await f.key('fixture-key');assert.equal((await f.ocr.available()).ok,true)
 const r=await f.ocr.recognize(f.image,{lang:'zh'})
 assert.deepEqual([r.width,r.height],[200,100]);assert.deepEqual(r.blocks[0].area,[0.2,0.1,0.6,0.3]);assert.deepEqual(r.blocks[0].box,[40,10,160,10,160,40,40,40])
 assert.deepEqual(r.lines[0].box,[40,10,160,10,160,40,40,40]);assert.equal(r.lines[1].text,'无框正文');assert.equal(r.lines[1].box,undefined)
 assert.equal(r.cost.estimatedYuan,0.02);assert.equal(r.destination,'127.0.0.1');assert.equal(JSON.stringify(r).includes('fixture-key'),false)
 const req=f.calls[0];assert.equal(req.url,'/v1beta/models/gemini-3.1-flash-lite:generateContent');assert.equal(req.key,'fixture-key')
 assert.equal(req.body.generationConfig.mediaResolution,'MEDIA_RESOLUTION_HIGH');assert.equal(req.body.generationConfig.thinkingConfig.thinkingLevel,'MINIMAL')
 assert.equal(req.body.generationConfig.maxOutputTokens,16384)
 assert.equal(req.body.generationConfig.responseMimeType,'application/json');assert.ok(req.body.generationConfig.responseJsonSchema.properties.blocks)
 assert.ok(req.body.contents[0].parts.some(p=>p.inlineData?.data));assert.deepEqual(JSON.parse([...f.usage.values()][0]),{minutes:0,yuan:0.02})
 await assert.rejects(f.ocr.recognize(f.image),/今日.*0\.02/);assert.equal(f.calls.length,1)
})
test('401、429、500 列出 HTTP 状态且不回显服务器返回的凭据，同一实例下次发送新 key',async t=>{
 const statuses=[401,429,500],f=await fixture(t,n=>[statuses[n-1],{error:'reflected-fixture-secret'},{'Retry-After':'3600'}])
 for(const [i,status] of statuses.entries()){
   await f.key('fixture-rotation-'+i)
   await assert.rejects(f.ocr.recognize(f.image),e=>e.message.includes('HTTP '+status)&&!e.message.includes('fixture')&&e.estimatedCost.estimatedYuan===0.02)
 }
 assert.deepEqual(f.calls.map(c=>c.key),['fixture-rotation-0','fixture-rotation-1','fixture-rotation-2']);assert.equal(JSON.parse([...f.usage.values()][0]).yuan,0.06)
})
test('取消、无 key 和 offlineOnly 不上传、不扣额；截断或越界的提供方结果不伪造成可用框',async t=>{
 const f=await fixture(t,n=>[200,n===1?payload([{type:'text',text:'x',box_2d:[980,-1,30,40]}]):{candidates:[{finishReason:'MAX_TOKENS',content:{parts:[{text:'{"blocks":[]}'}]}}]}])
 await assert.rejects(f.ocr.recognize(f.image),/凭据/);await f.key('fake')
 await assert.rejects(f.ocr.recognize(f.image,{signal:AbortSignal.abort()}));assert.equal(f.usage.size,0)
 await assert.rejects(f.ocr.recognize(f.image),/坐标|位置/);await assert.rejects(f.ocr.recognize(f.image),/完整|截断/)
 const local=await fixture(t,()=>[200,payload([])],{offlineOnly:true});await local.key('offline')
 await assert.rejects(local.ocr.recognize(local.image),/offlineOnly/);assert.equal(local.calls.length,0);assert.equal(local.usage.size,0)
})

test('OpenAI 辅助使用官方 Responses、高细节内联图像、严格 JSON、配置的推理强度和输出上限，与共用凭据账本',async t=>{
  const {createCloudOcr}=await import('../../lib/look/ocr/cloud.js')
  const responses=[
    {status:'completed',output:[{type:'reasoning'},{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify({blocks:[
      {type:'formula',text:null,latex:'x^2',markdown:null,box_2d:[100,200,400,800]},
      {type:'figure',text:'chart',latex:null,markdown:null,box_2d:null},
    ]})}]}]},
    {status:'incomplete',output:[]},
    {status:'completed',output:[{type:'message',role:'assistant',content:[{type:'refusal',refusal:'withheld'}]}]},
  ],calls=[],ledger=new Map()
  const server=createServer(async(req,res)=>{const data=[];for await(const b of req)data.push(b);calls.push({path:req.url,key:req.headers.authorization,body:JSON.parse(Buffer.concat(data))})
    res.setHeader('content-type','application/json');res.end(JSON.stringify(responses[calls.length-1]))})
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(d=>{server.closeAllConnections();server.close(d)}))
  const dir=await mkdtemp(join(tmpdir(),'look-openai-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'fake.env');await writeFile(file,'OPENAI_API_KEY=only-fake-openai\nGEMINI_API_KEY=unrelated-fake')
  const config=createConfig(Schema).resolveConfig({vision:{openai:{baseURL:'https://unrelated.invalid/v1'}},ocr:{cloud:{provider:'openai',openai:{yuanPerPage:0.1}}},cloud:{maxCostPerDay:0.3}})
  const budget=new CloudBudget({config:config.cloud,now:Date.now,withLock:(k,s,fn)=>fn(),store:{read:k=>ledger.get(k),write:(k,v)=>ledger.set(k,v)}})
  const client=createCloudClient({config,budget,resolveKey:fileKeys(file),fetch:(url,opts)=>{
    assert.equal(String(url),'https://api.openai.com/v1/responses')
    return fetch('http://127.0.0.1:'+server.address().port+new URL(url).pathname,opts)
  }})
  const provider=createCloudOcr({config,client,sharp}),image=await sharp({create:{width:200,height:100,channels:3,background:'white'}}).png().toBuffer()
  const result=await provider.recognize(image)
  assert.equal(result.engine,'openai');assert.equal(result.model,'gpt-6.1-terra');assert.equal(result.destination,'api.openai.com');assert.equal(result.cost.estimatedYuan,0.1)
  assert.deepEqual(result.blocks[0].area,[0.2,0.1,0.6,0.3]);assert.equal(result.blocks[1].area,undefined)
  const req=calls[0];assert.equal(req.key,'Bearer only-fake-openai');assert.equal(req.body.model,'gpt-6.1-terra');assert.equal(req.body.store,false)
  assert.deepEqual(req.body.reasoning,{effort:'none'});assert.equal(req.body.max_output_tokens,16384)
  const pic=req.body.input[0].content.find(p=>p.type==='input_image');assert.equal(pic.detail,'high');assert.match(pic.image_url,/^data:image\/png;base64,/)
  const format=req.body.text.format;assert.equal(format.strict,true);assert.equal(format.type,'json_schema');assert.equal(format.schema.additionalProperties,false)
  const block=format.schema.properties.blocks.items;assert.deepEqual(new Set(block.required),new Set(Object.keys(block.properties)));assert.equal(block.additionalProperties,false)
  await assert.rejects(provider.recognize(image),e=>/OpenAI.*完整/.test(e.message)&&e.estimatedCost.estimatedYuan===0.1)
  await assert.rejects(provider.recognize(image),e=>/OpenAI.*拒绝/.test(e.message)&&!e.message.includes('withheld'))
  await assert.rejects(provider.recognize(image),/上限/);assert.equal(calls.length,3)
})

test('未传 resolveOcr 时按选中模型查单价表；有 resolveOcr（DSH 模型页）时用模型页地址、实时模型单价与回退推荐模型计费', async t => {
  const { createCloudOcr } = await import('../../lib/look/ocr/cloud.js')
  const calls = [], ledger = new Map()
  const server = createServer(async (req, res) => {
    const data = []; for await (const b of req) data.push(b)
    calls.push({ url: req.url, key: req.headers['x-goog-api-key'], body: JSON.parse(Buffer.concat(data)) })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(payload([{ type: 'text', text: 'ok' }])))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(d => { server.closeAllConnections(); server.close(d) }))
  const port = server.address().port
  const image = await sharp({ create: { width: 100, height: 100, channels: 3, background: 'white' } }).png().toBuffer()

  const cfg = createConfig(Schema).resolveConfig({
    cloud: { maxCostPerDay: 1 },
    ocr: { cloud: { gemini: { model: 'gemini-3.5-flash', baseURL: 'https://unused.invalid/v1beta' } } },
  })
  const budget = new CloudBudget({ config: cfg.cloud, now: Date.now, withLock: (_k, _s, fn) => fn(), store: { read: k => ledger.get(k), write: (k, v) => ledger.set(k, v) } })
  // 未传 resolveOcr（MCP 入口）：按选中模型从 prices 单价表计费（gpt-6.1-sol -> 0.36）
  let sentEffort
  const solCfg = createConfig(Schema).resolveConfig({
    cloud: { maxCostPerDay: 1 },
    ocr: { cloud: { provider: 'openai', openai: { baseURL: `http://127.0.0.1:${port}/v1`, model: 'gpt-6.1-sol' } } },
  })
  const solLedger = new Map()
  const solBudget = new CloudBudget({ config: solCfg.cloud, now: Date.now, withLock: (_k, _s, fn) => fn(), store: { read: k => solLedger.get(k), write: (k, v) => solLedger.set(k, v) } })
  const mcpClient = createCloudClient({
    config: solCfg,
    budget: solBudget,
    resolveKey: async (_p, name) => ({ name, value: 'oai-mcp-key', missing: 'missing' }),
    fetch: async (_url, options) => {
      sentEffort = JSON.parse(options.body).reasoning.effort
      return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"blocks":[]}' }] }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const solOcr = createCloudOcr({ config: solCfg, client: mcpClient, sharp }, 'openai')
  assert.equal((await solOcr.recognize(image)).cost.estimatedYuan, 0.36)
  assert.equal(sentEffort, 'low')
  assert.equal(solCfg.ocr.cloud.openai.reasoningEffort, 'low')
  assert.throws(() => createConfig(Schema).resolveConfig({ ocr: { cloud: { openai: { model: 'gpt-6.1-sol', reasoningEffort: 'none' } } } }), /reasoningEffort.*low/)

  let currentTarget = { model: 'gemini-3.5-flash', yuanPerPage: 0.24, baseURL: `http://127.0.0.1:${port}/page-a/v1beta`, fallback: false }
  const client = createCloudClient({
    config: cfg,
    budget,
    resolveKey: async () => ({ name: 'GOOGLE_API_KEY', value: 'gem-page-key', baseURL: currentTarget.baseURL, missing: 'missing' }),
    resolveOcr: async () => currentTarget,
  })
  const ocr = createCloudOcr({ config: cfg, client, sharp }, 'gemini')
  const r1 = await ocr.recognize(image)
  assert.equal(r1.model, 'gemini-3.5-flash')
  assert.equal(r1.cost.estimatedYuan, 0.24)
  assert.equal(calls[0].url, '/page-a/v1beta/models/gemini-3.5-flash:generateContent')
  assert.equal(calls[0].key, 'gem-page-key')

  // 模型被从模型页删除 → resolveOcr 回退到推荐模型，按推荐价 0.02 扣费
  currentTarget = { model: 'gemini-3.1-flash-lite', yuanPerPage: 0.02, baseURL: `http://127.0.0.1:${port}/page-b/v1beta`, fallback: true }
  await assert.rejects(ocr.recognize(image, { expectedTarget: { model: r1.model, baseURL: `http://127.0.0.1:${port}/page-a/v1beta` } }), /模型/)
  assert.equal(calls.length, 1)
  const r2 = await ocr.recognize(image)
  assert.equal(r2.model, 'gemini-3.1-flash-lite')
  assert.equal(r2.cost.estimatedYuan, 0.02)
  assert.equal(calls[1].url, '/page-b/v1beta/models/gemini-3.1-flash-lite:generateContent')
  assert.ok(Math.abs(JSON.parse([...ledger.values()][0]).yuan - 0.26) < 1e-9)
})

test('OCR 目录与凭据地址不一致时，识别在扣费前停止', async () => {
  const config = createConfig(Schema).resolveConfig({})
  let charged = false
  const client = createCloudClient({ config, budget: { run: async () => { charged = true } },
    resolveOcr: async () => ({ model: 'gemini-3.1-flash-lite', yuanPerPage: 0.02, baseURL: 'https://first.example/v1beta' }),
    resolveKey: async () => ({ value: 'fixture', baseURL: 'https://next.example/v1beta' }),
  })
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } }).png().toBuffer()
  await assert.rejects(createGeminiOcr({ config, client, sharp }).recognize(image), /地址/)
  assert.equal(charged, false)
})

for (const change of ['撤销', '地址', '模型', '音频撤销', '音频地址']) {
  test('额度锁排队期间' + change + '，取得锁后不记账也不提交', async t => {
    const { createIo } = await import('../../lib/io.js')
    const dir = await mkdtemp(join(tmpdir(), 'look-budget-queue-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const config = createConfig(Schema).resolveConfig({ cache: { dir } })
    const io = createIo(config)
    await io.initialize()
    const entered = Promise.withResolvers(), unlock = Promise.withResolvers(), waiting = Promise.withResolvers()
    const holder = io.withLock('cloud-budget', undefined, async () => { entered.resolve(); await unlock.promise })
    await entered.promise
    let writes = 0, sent = 0, revoked = false
    let target = { model: 'model-a', baseURL: 'https://first.invalid', yuanPerPage: 0.02 }
    const budget = new CloudBudget({
      config: config.cloud, now: Date.now, store: { read: async () => undefined, write: async () => { writes++ } },
      withLock(...args) { waiting.resolve(); return io.withLock(...args) },
    })
    const client = createCloudClient({
      config, budget, resolveOcr: async () => target,
      resolveKey: async () => ({ baseURL: target.baseURL, value: revoked ? undefined : 'fixture', missing: '已撤销' }),
      fetch: async () => { sent++; return Response.json(payload([])) }, readAudio: async () => Buffer.alloc(2),
    })
    const run = change.startsWith('音频')
      ? client.audio('openai', { chunk: { start: 0, end: 3 }, config: config.asr.openai }, 10, async () => { sent++; return {} })
      : createGeminiOcr({ config, client, sharp }).recognize(undefined, { preparedImage: { bytes: Buffer.alloc(2), width: 1, height: 1 } })
    try {
      await Promise.race([waiting.promise, run])
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.deepEqual([writes, sent], [0, 0])
      if (change.endsWith('撤销')) revoked = true
      else if (change.endsWith('地址')) target = { ...target, baseURL: 'https://next.invalid' }
      else target = { ...target, model: 'model-b' }
    } finally { unlock.resolve(); await holder }
    const error = await run.catch(e => e)
    assert.deepEqual([writes, sent], [0, 0])
    assert.match(error.message, /撤销|更改/)
  })
}

for (const dynamic of [false, true]) test('从 JSON 读入 null 档位时 sol 至少使用 low，模型来自' + (dynamic ? '模型页' : '文件'), async t => {
  const { loadLookConfig } = await import('../../lib/look/config.js')
  const { createCloudOcr } = await import('../../lib/look/ocr/cloud.js')
  const dir = await mkdtemp(join(tmpdir(), 'look-ocr-effort-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const openai = { model: dynamic ? 'gpt-6.1-terra' : 'gpt-6.1-sol', reasoningEffort: null }
  await writeFile(join(dir, 'config.json'), JSON.stringify({ ocr: { cloud: { provider: 'openai', openai } } }))
  const config = await loadLookConfig({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema })
  const settings = config.ocr.cloud.openai
  let body
  const client = createCloudClient({
    config, budget: { run: (_cost, work) => work() },
    resolveOcr: dynamic ? async () => ({ model: 'gpt-6.1-sol', yuanPerPage: 0.36, baseURL: settings.baseURL }) : undefined,
    resolveKey: async () => ({ value: 'fixture' }),
    fetch: async (_url, options) => {
      body = JSON.parse(options.body)
      return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"blocks":[]}' }] }] })
    },
  })
  await createCloudOcr({ config, client, sharp }).recognize(undefined, { preparedImage: { bytes: Buffer.alloc(2), width: 1, height: 1 } })
  assert.equal(body.model, 'gpt-6.1-sol')
  assert.equal(body.reasoning.effort, 'low')
  assert.equal(settings.reasoningEffort, dynamic ? 'none' : 'low')
})
