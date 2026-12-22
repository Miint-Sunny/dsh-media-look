import test from 'node:test'
import assert from 'node:assert/strict'
import { CloudBudget, createCloudClient } from '../lib/cloud.js'
import { createMimo } from '../lib/asr/mimo.js'
import { createOpenai } from '../lib/asr/openai.js'
import { createMossPro } from '../lib/asr/moss-pro.js'
import { parseGeminiTranscript, createGemini } from '../lib/asr/gemini.js'
import { MemoryStore } from './support/memory-store.js'
import { resolveConfig } from '../lib/dsh-config.js'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../lib/config.js'

const audio = Buffer.alloc(32000)
const json = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
function context(config = resolveConfig({}), fetch = async () => json({}), key = 'test-paid-key') {
  const budget = new CloudBudget({ store: new MemoryStore(), withLock: async (_key, _signal, fn) => fn(), now: () => Date.UTC(2026, 10, 2), config: config.cloud })
  const client = createCloudClient({ config, budget, resolveKey: async (_provider, name) => ({ name, value: key, missing: `未配置凭据：${name}` }), fetch, readAudio: async () => audio })
  return { config, budget, client }
}

test('云端预算从空状态累计，超过分钟或花费上限时不提交请求', async () => {
  let now = Date.UTC(2026, 10, 2), calls = 0
  const budget = new CloudBudget({ store: new MemoryStore(), withLock: async (_key, _signal, fn) => fn(), now: () => now, config: { maxMinutesPerDay: 2, maxCostPerDay: 1, timeZone: 'Asia/Shanghai' } })
  const work = () => { calls++; return { value: true } }
  await budget.run({ minutes: 1, yuan: 0.6 }, work)
  await assert.rejects(budget.run({ minutes: 1, yuan: 0.6 }, work), /费用上限/)
  await assert.rejects(budget.run({ minutes: 2, yuan: 0.1 }, work), /分钟/)
  assert.equal(calls, 1)
  now += 86400000
  await budget.run({ minutes: 1, yuan: 0.6 }, work)
  assert.equal(calls, 2)
})

test('云端每日额度的时区默认跟随系统时区；配置里写了就用配置的', () => {
  const zoneOf = (timeZone, raw = {}) => createConfig(Schema, { timeZone }).resolveConfig(raw).cloud.timeZone
  assert.equal(zoneOf('Asia/Singapore'), 'Asia/Singapore')
  assert.equal(zoneOf('America/New_York'), 'America/New_York')
  assert.equal(zoneOf('America/New_York', { cloud: { timeZone: 'Asia/Tokyo' } }), 'Asia/Tokyo')
  assert.equal(createConfig(Schema).resolveConfig({}).cloud.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone)
})

test('请求失败仍保留可能已经产生的预算用量', async () => {
  const { budget } = context(resolveConfig({ cloud: { maxMinutesPerDay: 1 } }))
  await assert.rejects(budget.run({ minutes: 1, yuan: 0.1 }, async () => { throw Error('网络中断') }))
  await assert.rejects(budget.run({ minutes: 1, yuan: 0.1 }, async () => ({})), /分钟/)
})

test('MiMo 使用 data URI 和语言字段，结果只有分段时间', async () => {
  const { config, client } = context(undefined, async (url, options) => {
    assert.equal(url, 'https://api.xiaomimimo.com/v1/chat/completions')
    const body = JSON.parse(options.body)
    assert.equal(body.model, 'mimo-v2.5-asr')
    assert.equal(body.asr_options.language, 'zh')
    assert.ok(body.messages[0].content[0].input_audio.data.startsWith('data:audio/wav;base64,'))
    return json({ choices: [{ message: { content: '你好' }, finish_reason: 'stop' }], usage: { seconds: 1 } })
  })
  const result = await createMimo(client).transcribe({ audioPath: '/audio', language: 'zh', chunk: { start: 0, end: 1 }, config: config.asr.mimo })
  assert.equal(result.timing, 'chunk')
  assert.equal(result.segments[0].text, '你好')
})

test('offlineOnly 在联网前拒绝；MiMo 的 Token Plan 密钥配按量计费的地址时也在联网前报错，并写明要改成 Token Plan 的地址', async () => {
  let calls = 0
  for (const [raw, key, reason] of [[{ offlineOnly: true }, 'test', /offlineOnly/], [{}, 'tp-test', /token-plan-cn\.xiaomimimo\.com/], [{}, 'ttp-test', /token-plan-cn/], [{}, '  tp-test  ', /token-plan-cn/]]) {
    const { config, client } = context(resolveConfig(raw), async () => { calls++; return json({}) }, key)
    await assert.rejects(createMimo(client).transcribe({ audioPath: '/audio', language: 'auto', chunk: { start: 0, end: 1 }, config: config.asr.mimo }), reason)
  }
  assert.equal(calls, 0)
})

test('MiMo 的 Token Plan 密钥配 Token Plan 的接口地址时照常转写', async () => {
  const { config, client } = context(resolveConfig({ asr: { mimo: { baseURL: 'https://token-plan-cn.xiaomimimo.com/v1' } } }), async (url, options) => {
    assert.equal(url, 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions')
    assert.equal(options.headers.Authorization, 'Bearer tp-test')
    return json({ choices: [{ message: { content: '你好' }, finish_reason: 'stop' }] })
  }, 'tp-test')
  const result = await createMimo(client).transcribe({ audioPath: '/audio', language: 'zh', chunk: { start: 0, end: 1 }, config: config.asr.mimo })
  assert.equal(result.segments[0].text, '你好')
})

test('OpenAI gpt-transcribe 用 languages[]；diarize 请求返回原生时间', async () => {
  let diarize = false
  const { config, client } = context(undefined, async (_url, options) => {
    assert.equal(options.body.get('file').name, 'audio.wav')
    if (!diarize) { assert.deepEqual(options.body.getAll('languages[]'), ['en']); assert.equal(options.body.has('language'), false); return json({ text: 'Hello', languages: [{ code: 'en' }] }) }
    assert.equal(options.body.get('response_format'), 'diarized_json')
    assert.equal(options.body.get('chunking_strategy'), 'auto')
    return json({ text: 'Hello', segments: [{ start: 0.1, end: 0.8, speaker: 'A', text: 'Hello' }] })
  })
  const engine = createOpenai(client)
  assert.equal((await engine.transcribe({ audioPath: '/audio', language: 'en', chunk: { start: 0, end: 1 }, config: config.asr.openai })).timing, 'chunk')
  diarize = true
  assert.equal((await engine.transcribe({ audioPath: '/audio', language: 'en', chunk: { start: 0, end: 1 }, config: { ...config.asr.openai, model: 'gpt-4o-transcribe-diarize' } })).timing, 'model')
})

test('MOSS Pro 请求说话人分离并保留原生时间', async () => {
  const { config, client } = context(undefined, async (url, options) => {
    assert.equal(url, 'https://api.mosi.cn/v1/audio/transcriptions')
    assert.equal(options.body.get('diarize'), 'true')
    return json({ task: 'transcribe', duration: 1, text: '你好', segments: [{ start: 0.2, end: 0.9, text: '你好', speaker: 'S01' }] })
  })
  const result = await createMossPro(client).transcribe({ audioPath: '/audio', chunk: { start: 0, end: 1 }, config: config.asr['moss-pro'] })
  assert.equal(result.segments[0].speaker, 'S01')
  assert.equal(result.timing, 'model')
})

test('Gemini 从 word_info 提取时间和说话人，不把模型文字时间冒充原生时间', () => {
  const result = parseGeminiTranscript({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello world', annotations: [{ type: 'word_info', text: 'Hello', speaker: 'spk_1', start_offset: '0.100s', end_offset: '0.400s' }, { type: 'word_info', text: 'world', speaker: 'spk_1', start_offset: '0.500s', end_offset: '0.800s' }] }] }] }, 1)
  assert.equal(result.timing, 'model')
  assert.deepEqual(result.segments, [{ start: 0.1, end: 0.8, speaker: 'spk_1', text: 'Hello world' }])
  assert.throws(() => parseGeminiTranscript({ status: 'completed', steps: [{ content: [{ type: 'text', text: 'Hello' }] }] }, 1), /时间戳/)
})

test('Gemini 原生时间有效但未归属说话人的词仍保留',()=>{
  const result=parseGeminiTranscript({status:'completed',steps:[{content:[{type:'text',text:'Hello',annotations:[{type:'word_info',text:'Hello',start_offset:'0.1s',end_offset:'0.8s'}]}]}]})
  assert.deepEqual(result.segments,[{start:0.1,end:0.8,text:'Hello'}])
})

test('Gemini 合并日语词时保留日文标点和英文词间空格，已有空白只保留一次', () => {
  for (const [texts, expected] of [
    [['こんにちは', '、', '世界', '！'], 'こんにちは、世界！'],
    [['コー', 'ヒー', 'を', 'どうぞ', '。'], 'コーヒーをどうぞ。'],
    [['OpenAI', 'API', 'を', '使い', 'ます', '。'], 'OpenAI APIを使います。'],
    [['Hello ', 'world'], 'Hello world'],
    [['Hello', ' world'], 'Hello world'],
  ]) {
    const annotations = texts.map((text, index) => ({ type: 'word_info', text,
      start_offset: `${index}s`, end_offset: `${index + 1}s`, speaker: 'S1' }))
    const result = parseGeminiTranscript({ status: 'completed', steps: [{ content: [{ annotations }] }] })
    assert.deepEqual(result.segments, [{ start: 0, end: texts.length, speaker: 'S1', text: expected }])
  }
})

test('服务端错误中的 key 和原始响应体不会出现在异常文本', async () => {
  const { config, client } = context(undefined, async () => new Response('secret-value echoed by server', { status: 401 }), 'secret-value')
  await assert.rejects(createMimo(client).transcribe({ audioPath: '/audio', language: 'auto', chunk: { start: 0, end: 1 }, config: config.asr.mimo }), error => error.message.includes('401') && !error.message.includes('secret-value'))
})

test('Gemini 上传、原生标注请求和远端清理走完整接口', async () => {
  const calls = []
  const { config, client } = context(undefined, async (url, options) => {
    calls.push({ url, method: options.method })
    if (url.includes('/upload/')) return new Response('', { status: 200, headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/resumable-test' } })
    if (url.endsWith('/resumable-test')) return json({ file: { name: 'files/test123', state: 'ACTIVE', uri: 'https://generativelanguage.googleapis.com/v1beta/files/test123' } })
    if (url.endsWith('/interactions')) {
      const body = JSON.parse(options.body)
      assert.equal(body.generation_config.transcription_config.mode.diarization_mode, 'speaker')
      assert.deepEqual(body.generation_config.transcription_config.mode.timestamp_granularities, ['word'])
      return json({ status: 'completed', steps: [{ content: [{ text: 'Hello', annotations: [{ type: 'word_info', text: 'Hello', speaker: 'spk_1', start_offset: '0.1s', end_offset: '0.8s' }] }] }] })
    }
    assert.equal(options.method, 'DELETE')
    return new Response(null, { status: 204 })
  })
  assert.equal((await createGemini(client).transcribe({ audioPath: '/a.wav', chunk: { start: 0, end: 1 }, config: config.asr.gemini })).segments[0].text, 'Hello')
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1).method, 'DELETE')
})

test('OpenAI gpt-4o-transcribe-diarize 按模型表每分钟 0.048 元扣费', async () => {
  const { config, budget, client } = context(resolveConfig({ asr: { openai: { model: 'gpt-4o-transcribe-diarize' } } }), async () => json({ text: 'Hi', segments: [{ start: 0, end: 1, speaker: 'A', text: 'Hi' }] }))
  const result = await createOpenai(client).transcribe({ audioPath: '/audio', chunk: { start: 0, end: 60 }, config: config.asr.openai })
  assert.equal(result.cost.estimatedYuan, 0.048)
  assert.equal((await budget.usage(1))[0].yuan, 0.048)
  const mutated = await createOpenai(context(resolveConfig({}), async () => json({ text: 'Hi', segments: [{ start: 0, end: 1, speaker: 'A', text: 'Hi' }] })).client).transcribe({
    audioPath: '/audio', chunk: { start: 0, end: 60 }, config: { ...resolveConfig({}).asr.openai, model: 'gpt-4o-transcribe-diarize' },
  })
  assert.equal(mutated.cost.estimatedYuan, 0.048)
})

test('resolveKey 返回动态 baseURL 时，同一实例下次请求改用新地址与新密钥（含 MiMo Token Plan 切换与 Gemini 上传）', async () => {
  const calls = []
  let active = { name: 'XIAOMI_API_KEY', value: 'payg-1', baseURL: 'https://api.xiaomimimo.com/v1', missing: 'missing' }
  const config = resolveConfig({})
  const budget = new CloudBudget({ store: new MemoryStore(), withLock: async (_k, _s, fn) => fn(), now: () => Date.UTC(2026, 10, 2), config: config.cloud })
  const client = createCloudClient({
    config, budget,
    resolveKey: async () => active,
    fetch: async (url, opts) => {
      calls.push({ url: String(url), auth: opts.headers.Authorization, googKey: opts.headers['x-goog-api-key'], method: opts.method })
      if (String(url).includes('/upload/')) return new Response('', { status: 200, headers: { 'x-goog-upload-url': new URL(url).origin + '/resumable' } })
      if (String(url).endsWith('/resumable')) return json({ file: { name: 'files/f1', state: 'ACTIVE', uri: 'https://proxy.example/v1beta/files/f1' } })
      if (String(url).endsWith('/interactions')) return json({ status: 'completed', steps: [{ content: [{ text: 'ok', annotations: [{ type: 'word_info', text: 'ok', start_offset: '0.1s', end_offset: '0.5s' }] }] }] })
      if (opts.method === 'DELETE') return new Response(null, { status: 204 })
      return json({ text: 'hi', choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], segments: [{ start: 0, end: 1, text: 'hi', speaker: 'S1' }] })
    },
    readAudio: async () => audio,
  })
  const mimo = createMimo(client)
  const r1 = await mimo.transcribe({ audioPath: '/audio', language: 'zh', chunk: { start: 0, end: 1 }, config: config.asr.mimo })
  assert.equal(r1.destination, 'api.xiaomimimo.com')
  assert.equal(calls[0].url, 'https://api.xiaomimimo.com/v1/chat/completions')
  assert.equal(calls[0].auth, 'Bearer payg-1')

  active = { name: 'XIAOMI_TOKEN_PLAN_CN_API_KEY', value: 'tp-switched', baseURL: 'https://token-plan-cn.xiaomimimo.com/v1', missing: 'missing' }
  const r2 = await mimo.transcribe({ audioPath: '/audio', language: 'zh', chunk: { start: 0, end: 1 }, config: config.asr.mimo })
  assert.equal(r2.destination, 'token-plan-cn.xiaomimimo.com')
  assert.equal(calls[1].url, 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions')
  assert.equal(calls[1].auth, 'Bearer tp-switched')

  active = { name: 'XIAOMI_API_KEY', value: 'tp-wrong-url', baseURL: 'https://api.xiaomimimo.com/v1', missing: 'missing' }
  await assert.rejects(mimo.transcribe({ audioPath: '/audio', language: 'zh', chunk: { start: 0, end: 1 }, config: config.asr.mimo }), /token-plan-cn/)
  assert.equal(calls.length, 2)

  active = { name: 'CUSTOM_GEM', value: 'gem-proxy', baseURL: 'https://gem-proxy.example/v1beta', missing: 'missing' }
  const rg = await createGemini(client).transcribe({ audioPath: '/a.wav', chunk: { start: 0, end: 1 }, config: config.asr.gemini })
  assert.equal(rg.destination, 'gem-proxy.example')
  assert.ok(calls.slice(2).every(c => c.url.startsWith('https://gem-proxy.example/')))

  active = { name: 'CUSTOM_OAI', value: 'oai-proxy', baseURL: 'https://oai-proxy.example/v1', missing: 'missing' }
  const ro = await createOpenai(client).transcribe({ audioPath: '/a.wav', chunk: { start: 0, end: 1 }, config: config.asr.openai })
  assert.equal(ro.destination, 'oai-proxy.example')
  assert.equal(calls.at(-1).url, 'https://oai-proxy.example/v1/audio/transcriptions')

  active = { name: 'MOSS_API_KEY', value: 'moss-k', baseURL: 'https://moss-proxy.example/v1', missing: 'missing' }
  const rm = await createMossPro(client).transcribe({ audioPath: '/a.wav', chunk: { start: 0, end: 1 }, config: config.asr['moss-pro'] })
  assert.equal(rm.destination, 'moss-proxy.example')
  assert.equal(calls.at(-1).url, 'https://moss-proxy.example/v1/audio/transcriptions')
})

test('Gemini 识别失败也删除已经上传的文件', async () => {
  let deleted = false
  const { config, client } = context(undefined, async (url, options) => {
    if (url.includes('/upload/')) return new Response('', { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/uploaded' } })
    if (url.endsWith('/uploaded')) return json({ file: { name: 'files/test123', state: 'ACTIVE', uri: 'https://generativelanguage.googleapis.com/v1beta/files/test123' } })
    if (options.method === 'DELETE') { deleted = true; return new Response(null, { status: 204 }) }
    return new Response('server failed', { status: 500 })
  })
  await assert.rejects(createGemini(client).transcribe({ audioPath: '/a.wav', chunk: { start: 0, end: 1 }, config: config.asr.gemini }), /500/)
  assert.equal(deleted, true)
})

test('音频准备时切换提供方地址仍保持请求地址与凭据配对', async () => {
  const { config, budget } = context()
  const original = { value: 'fixture-first', baseURL: 'https://first.example/v1' }
  let active = original, change = false
  const seen = []
  const client = createCloudClient({ config, budget, resolveKey: async () => active,
    readAudio: async () => { if (change) active = { value: 'fixture-next', baseURL: 'https://next.example/v1' }; return audio },
    fetch: async (url, opts) => { seen.push([new URL(url).hostname, opts.headers.Authorization]); return json({ text: 'fixture' }) },
  })
  const request = { audioPath: '/audio', config: config.asr.openai, chunk: { start: 0, end: 1 } }
  await createOpenai(client).transcribe(request)
  change = true
  const usage = await budget.usage(1)
  await assert.rejects(createOpenai(client).transcribe(request), /地址已更改/)
  assert.deepEqual(await budget.usage(1), usage)
  assert.equal(seen.length, 1)
  await createOpenai(client).transcribe(request)
  assert.deepEqual(seen, [['first.example', 'Bearer fixture-first'], ['next.example', 'Bearer fixture-next']])
})

test('DSH 的 MiMo 地址不匹配时指向模型页', async () => {
  const { config, budget } = context()
  const client = createCloudClient({ config, budget, resolveKey: async () => ({
    value: 'tp-fixture', baseURL: config.asr.mimo.baseURL,
  }) })
  await assert.rejects(client.authorize('mimo', config.asr.mimo), /DSH「模型」页/)
})

test('纽约夏令时切换前后的用量按当地日历日逐日列出', async () => {
  for (const [now, dates] of [
    ['2026-11-02T04:30Z', ['2026-11-01', '2026-10-31', '2026-10-30']],
    ['2026-03-09T04:30Z', ['2026-03-09', '2026-03-08', '2026-03-07']],
  ]) {
    const budget = new CloudBudget({ store: new MemoryStore(), now: () => Date.parse(now), config: { timeZone: 'America/New_York' } })
    assert.deepEqual((await budget.usage(3)).map(row => row.date), dates)
  }
})

test('仅转写限定本机时拒绝提交音轨，避免扣费', async () => {
  const { client } = context(resolveConfig({ router: { runLocation: 'local' } }))
  await assert.rejects(client.audio('mimo', { config: client.config.asr.mimo, chunk: { start: 0, end: 1 } },
    100000, async () => ({})), /只用本机/)
})

test('等候预算锁跨午夜时使用取得锁当天的额度', async () => {
  let time = Date.parse('2026-12-11T23:59:59Z')
  const budget = new CloudBudget({ store: new MemoryStore(), now: () => time,
    config: { timeZone: 'UTC', maxMinutesPerDay: 1, maxCostPerDay: 1 },
    withLock: async (_k, _s, work) => { time += 2000; return work() } })
  const submit = () => budget.run({ minutes: 1, yuan: 1 }, () => true)
  await submit()
  await assert.rejects(submit(), /上限/)
  assert.deepEqual((await budget.usage(2)).map(row => row.minutes), [1, 0])
})

for (const stage of ['读取额度', '复核授权', '写入额度']) test('持有预算锁期间' + stage + '跨午夜，音频按新的一天核算', async () => {
  const config = resolveConfig({ cloud: { timeZone: 'Asia/Shanghai', maxMinutesPerDay: 1, maxCostPerDay: 1 } })
  const store = new MemoryStore()
  let time = Date.parse('2026-12-11T15:59:59Z'), sent = 0, keys = 0
  const nextDay = () => { time = Date.parse('2026-12-11T16:00:01Z') }
  const budget = new CloudBudget({ config: config.cloud, now: () => time, withLock: (_k, _s, work) => work(),
    store: {
      async read(day) { if (stage === '读取额度') nextDay(); return store.read(day) },
      async write(day, value) { if (stage === '写入额度') nextDay(); await store.write(day, value) },
    },
  })
  const client = createCloudClient({ config, budget, readAudio: async () => audio,
    resolveKey: async () => { if (++keys === 2 && stage === '复核授权') nextDay(); return { value: 'fixture' } },
  })
  const submit = () => client.audio('openai', { config: { baseURL: 'https://fixture.invalid', yuanPerMinute: 1 }, chunk: { start: 0, end: 60 } }, audio.length,
    async () => { sent++; return {} })
  await submit()
  await assert.rejects(submit(), /上限/)
  assert.equal(sent, 1)
  assert.deepEqual((await budget.usage(2)).map(r => [r.minutes, r.yuan]), [[1, 1], [0, 0]])
})

test('OCR 复核跨日后先检查新日已有用量，余额不足不写入也不提交', async () => {
  const store = new MemoryStore()
  await store.write('2026-12-12', '{"yuan":1,"minutes":0}')
  let time = Date.parse('2026-12-11T23:59:59Z'), sent = false
  const budget = new CloudBudget({ store, now: () => time, withLock: (_k, _s, work) => work(),
    config: { timeZone: 'UTC', maxMinutesPerDay: 1, maxCostPerDay: 1 } })
  await assert.rejects(budget.run({ minutes: 0, yuan: 0.5 }, () => { sent = true }, undefined, async () => { time += 2000 }), /上限/)
  assert.equal(sent, false)
  assert.equal(await store.read('2026-12-11'), undefined)
})
