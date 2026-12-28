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
  await assert.rejects(budget.run({ minutes: 2, yuan: 0.1 }, work), /音视频上传上限/)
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
  await assert.rejects(budget.run({ minutes: 1, yuan: 0.1 }, async () => ({})), /音视频上传上限/)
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
  for (const [raw, key, reason] of [[{ offlineOnly: true }, 'test', /仅本地处理/], [{}, 'tp-test', /token-plan-cn\.xiaomimimo\.com/], [{}, 'ttp-test', /token-plan-cn/], [{}, '  tp-test  ', /token-plan-cn/]]) {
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

/** 每个词 0.5 秒、中间没有停顿的 Gemini 返回，合并后只取文字。 */
const sentencesOf = texts => parseGeminiTranscript({ status: 'completed', steps: [{ content: [{ annotations: texts.map((text, i) => ({ type: 'word_info', text, speaker: 'spk:0', start_offset: `${i * 0.5}s`, end_offset: `${i * 0.5 + 0.5}s` })) }] }] }).segments.map(s => s.text)
const split = text => text.split(' ')

test('Gemini 连续说话没有停顿时按句末标点断句，每句的时间取自己的词', () => {
  const annotations = ['今天', '下雨。', '明天', '放晴！', '后天呢？'].map((text, i) => ({ type: 'word_info', text, speaker: 'spk:0', start_offset: `${i}s`, end_offset: `${i + 1}s` }))
  assert.deepEqual(parseGeminiTranscript({ status: 'completed', steps: [{ content: [{ annotations }] }] }).segments, [
    { start: 0, end: 2, speaker: 'spk:0', text: '今天下雨。' }, { start: 2, end: 4, speaker: 'spk:0', text: '明天放晴！' }, { start: 4, end: 5, speaker: 'spk:0', text: '后天呢？' },
  ])
  for (const [texts, expected] of [
    [split('The oven is hot. Flour covers the table! Is it ready? Yes.'), ['The oven is hot.', 'Flour covers the table!', 'Is it ready?', 'Yes.']],
    [['안녕하세요.', '반갑습니다.'], ['안녕하세요.', '반갑습니다.']],
    [['こんにちは', '。', '元気', 'です', 'か？'], ['こんにちは。', '元気ですか？']],
    [['مرحبا؟', 'نعم'], ['مرحبا؟', 'نعم']],
  ]) assert.deepEqual(sentencesOf(texts), expected)
})

test('Gemini 断句时，后引号和后括号归入上一句，前引号和前括号归入下一句', () => {
  for (const [texts, expected] of [
    [['他说：“', '走吧。”', '大家', '都', '起来了。'], ['他说：“走吧。”', '大家都起来了。']],
    [['他说：“', '走吧。', '”', '大家', '都', '起来了。'], ['他说：“走吧。”', '大家都起来了。']],
    [['他说：“', '走吧。', '”大家', '都', '起来了。'], ['他说：“走吧。”', '大家都起来了。']],
    [['（', '完。', '）', '下', '一', '章。'], ['（完。）', '下一章。']],
    [['「', 'はい。', '」', '「', 'いいえ。', '」'], ['「はい。」', '「いいえ。」']],
    [['开始吧。', '“', '好。”'], ['开始吧。', '“好。”']],
    [split('She said "Go." "Why?" I asked.'), ['She said "Go."', '"Why?"', 'I asked.']],
    [split('He agreed. ’Tis true.'), ['He agreed.', '’Tis true.']],
  ]) assert.deepEqual(sentencesOf(texts), expected, texts.join('|'))
})

test('Gemini 断句时，省略号、英文缩写、小数、序号和网址不断开', () => {
  for (const text of [
    'Dr. Smith met Mr. Lee and Mrs. Wong in St. Louis',
    'The U.S. Army and J. K. Rowling met at 9 a.m. Monday',
    'Bring fruit, e.g. apples, i.e. Anything sweet', 'It was Ali vs. Frazier', 'Apple Inc. CEO spoke', 'She has a Ph.D. In physics',
    'It costs 3.5 dollars', 'It costs 3. 5 dollars', 'Open example.com or www.example.org/a.b today', 'See No. 5 and Fig. 2 and Dec. 25',
    'am 3. Oktober', 'Well... Maybe not', 'So… Then what', '"Stop!" he said', 'Yahoo! is old',
  ]) assert.deepEqual(sentencesOf(split(text)), [text])
  assert.deepEqual(sentencesOf(['嗯……', '我', '再', '想想。']), ['嗯…… 我再想想。'.replace(' ', '')])
  assert.deepEqual(sentencesOf(['等等。。。', '不对。']), ['等等。。。不对。'])
  // 同样的字面，确实说完的仍然断开。
  assert.deepEqual(sentencesOf(split('No. That was in 1999. Visit example.com. Bring cups, plates, etc. Then rest.')), ['No.', 'That was in 1999.', 'Visit example.com.', 'Bring cups, plates, etc.', 'Then rest.'])
})

test('Gemini 很长的一段没有句末标点时仍合成一句，处理时间不随长度急剧增加', () => {
  const timed = length => {
    const started = performance.now(), [text] = sentencesOf(Array.from({ length }, () => '啊'))
    assert.equal(text.length, length)
    return performance.now() - started
  }
  // 长度是 10 倍时，线性处理的用时约为 10 倍，平方级约为 100 倍。慢机器上按本机的短段用时放宽上限。
  const short = timed(2000), long = timed(20_000)
  assert.ok(long < Math.max(3000, short * 40), `2000 字用时 ${Math.round(short)} 毫秒，20000 字用时 ${Math.round(long)} 毫秒`)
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
  await assert.rejects(client.authorize('mimo', config.asr.mimo), /DSH“模型”页/)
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

/** 按 replies 依次应答的 OpenAI 转写；onWait 在每次限流等待时调用。 */
function limited(replies, onWait = () => {}) {
  const config = resolveConfig({}), waits = [], state = { sent: 0, accounted: 0, key: 'sk-one' }
  const budget = new CloudBudget({ store: new MemoryStore(), withLock: async (_k, _s, fn) => fn(), now: () => Date.UTC(2026, 10, 2), config: config.cloud })
  const client = createCloudClient({
    config, budget, readAudio: async () => audio, sleep: async ms => { waits.push(ms); onWait(state) },
    resolveKey: async () => ({ name: 'OPENAI_API_KEY', value: state.key, baseURL: config.asr.openai.baseURL, missing: '未配置凭据' }),
    fetch: async () => { const { status, after } = replies[state.sent++]; return status === 200 ? json({ text: '你好' }) : new Response('', { status, headers: after ? { 'retry-after': after } : {} }) },
  })
  return { waits, state, budget, run: () => createOpenai(client).transcribe({ audioPath: '/audio', chunk: { start: 0, end: 60 }, config: config.asr.openai, account: () => { state.accounted++ } }) }
}

test('云端限流时等待后重发同一次提交，最多重发两次，额度只记一次', async () => {
  const f = limited([{ status: 429, after: '4' }, { status: 429 }, { status: 200 }])
  assert.equal((await f.run()).segments[0].text, '你好')
  assert.deepEqual(f.waits, [4000, 6000], '先按 Retry-After，没有给时按默认间隔')
  assert.equal(f.state.accounted, 1)
  assert.equal((await f.budget.usage(1))[0].minutes, 1)
  const busy = limited([{ status: 429 }, { status: 429 }, { status: 429 }, { status: 200 }])
  await assert.rejects(busy.run(), /HTTP 429/)
  assert.equal(busy.state.sent, 3)
})

test('限流的等待要求写成日期时，按到那一刻的时间计算，同样不超过半分钟', async () => {
  const at = seconds => new Date(Date.now() + seconds * 1000).toUTCString()
  const near = limited([{ status: 429, after: at(20) }, { status: 200 }])
  assert.equal((await near.run()).segments[0].text, '你好')
  assert.ok(near.waits[0] > 17_000 && near.waits[0] <= 20_000, String(near.waits))
  const far = limited([{ status: 429, after: at(90) }, { status: 200 }])
  await assert.rejects(far.run(), /HTTP 429/)
  assert.deepEqual([far.state.sent, far.waits], [1, []])
  for (const after of [at(-60), 'soon']) {
    const f = limited([{ status: 429, after }, { status: 200 }])
    await f.run()
    assert.deepEqual(f.waits, [2000], '日期已过或无法识别时按默认间隔')
  }
})

test('限流要求等待超过半分钟时直接报错；其他错误和等待期间移除的密钥都不重发', async () => {
  for (const [replies, onWait, message] of [
    [[{ status: 429, after: '3600' }, { status: 200 }], undefined, /HTTP 429/],
    [[{ status: 500 }, { status: 200 }], undefined, /HTTP 500/],
    [[{ status: 429 }, { status: 200 }], state => { state.key = '' }, /未配置凭据/],
  ]) {
    const f = limited(replies, onWait)
    await assert.rejects(f.run(), message)
    assert.equal(f.state.sent, 1)
  }
})

/** Gemini 转写依次有四步：start 登记上传（不含音频）、upload 传音频、recognize 识别、remove 删除。respond(step, 第几次转写) 返回应答时用它，否则这一步成功。 */
function gemini(respond, { now = () => Date.UTC(2026, 10, 2), store = new MemoryStore(), where } = {}) {
  const config = resolveConfig({}), steps = [], accounted = []
  let queue = Promise.resolve(), runs = 0
  // 和真实的锁一样逐个执行，同时进行的扣减和退还不会互相覆盖。
  const withLock = (_key, signal, work) => { const next = queue.then(() => { signal?.throwIfAborted(); return work() }); queue = next.catch(() => {}); return next }
  const budget = new CloudBudget({ store, withLock, now, config: config.cloud })
  const run = (minutes = 5, signal) => {
    const order = ++runs
    const client = createCloudClient({ config, budget, readAudio: async () => audio, sleep: async () => {},
      resolveKey: async (_provider, name) => ({ name, value: 'fixture-key', missing: '', ...(where ? { where } : {}) }),
      fetch: async (url, options) => {
        const step = url.includes('/upload/') ? 'start' : url.endsWith('/resumable') ? 'upload' : url.endsWith('/interactions') ? 'recognize' : 'remove'
        steps.push(step)
        const reply = await respond(step, order)
        options.signal?.throwIfAborted()
        if (reply) return reply
        if (step === 'start') return new Response('', { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/resumable' } })
        if (step === 'upload') return json({ file: { name: 'files/f1', state: 'ACTIVE', uri: 'https://generativelanguage.googleapis.com/v1beta/files/f1' } })
        if (step === 'recognize') return json({ status: 'completed', steps: [{ content: [{ text: '好', annotations: [{ type: 'word_info', text: '好', start_offset: '0s', end_offset: '1s' }] }] }] })
        return new Response(null, { status: 204 })
      } })
    return createGemini(client).transcribe({ audioPath: '/a.wav', signal, chunk: { start: 0, end: minutes * 60 }, config: config.asr.gemini, account: entry => accounted.push(entry.audioMinutes) })
  }
  return { steps, accounted, budget, run, minutes: async () => (await budget.usage(1))[0].minutes }
}
const refused = status => new Response(JSON.stringify({ error: { message: 'echoed fixture-key' } }), { status })

test('Gemini 在音频传出之前拒绝请求或连接失败时，不扣额度，也不记为已上传', async () => {
  for (const reply of [() => refused(401), () => refused(403), () => refused(500), () => { throw Error('连接失败') }, () => new Response('', { headers: { 'x-goog-upload-url': 'https://other.example/put' } })]) {
    const f = gemini((step, order) => order === 2 && step === 'start' ? reply() : undefined)
    await f.run(5)
    const error = await f.run(7).then(() => null, e => e)
    assert.ok(error)
    assert.deepEqual((await f.budget.usage(1)).map(row => [row.minutes, row.yuan]), [[5, 0.12]])
    assert.deepEqual(f.accounted, [5])
    assert.equal(error.estimatedCost, undefined)
    assert.equal(error.destination, undefined)
    assert.deepEqual(f.steps.slice(4), ['start'])
  }
})

test('Gemini 已经开始传音频之后的失败，仍扣额度并记为已上传', async () => {
  for (const failing of ['upload', 'recognize']) {
    const f = gemini(step => step === failing ? refused(500) : undefined)
    const error = await f.run(5).then(() => null, e => e)
    assert.equal(error.estimatedCost.audioMinutes, 5)
    assert.equal(error.destination, 'generativelanguage.googleapis.com')
    assert.equal(await f.minutes(), 5)
    assert.deepEqual(f.accounted, [5])
  }
})

test('几段同时提交时，只退还没有传出音频的那一段', async () => {
  const f = gemini((step, order) => order === 2 && step === 'start' ? refused(401) : undefined)
  const results = await Promise.allSettled([f.run(3), f.run(4), f.run(5)])
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled'])
  assert.equal(await f.minutes(), 8)
  assert.deepEqual(f.accounted.sort(), [3, 5])
})

test('取消时音频还没有传出就退还额度，已经在传的不退', async () => {
  for (const [step, left] of [['start', 0], ['upload', 5]]) {
    const controller = new AbortController(), reason = new Error('用户取消')
    const f = gemini(at => { if (at === step) controller.abort(reason) })
    await assert.rejects(f.run(5, controller.signal), error => error === reason)
    assert.equal(await f.minutes(), left)
  }
  // 登记已经成功，在开始传音频之前取消。
  const controller = new AbortController(), reason = new Error('用户取消')
  const registered = () => new Response(new ReadableStream({ cancel: () => controller.abort(reason) }), { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/resumable' } })
  const f = gemini(step => step === 'start' ? registered() : undefined)
  await assert.rejects(f.run(5, controller.signal), error => error === reason)
  assert.equal(await f.minutes(), 0)
  assert.deepEqual([f.steps, f.accounted], [['start'], []])
})

test('退还额度时跨过午夜，退到扣额的那一天；账本无法写入时保留已扣的额度，仍报原来的错误', async () => {
  let time = Date.parse('2026-11-02T10:00:00Z')
  const night = gemini(step => { if (step === 'start') { time += 86400000; return refused(401) } }, { now: () => time })
  await assert.rejects(night.run(5), /HTTP 401/)
  assert.deepEqual((await night.budget.usage(2)).map(row => row.minutes), [0, 0])
  const store = new MemoryStore(), write = store.write.bind(store)
  const broken = gemini(step => { if (step === 'start') { store.write = async () => { throw Error('磁盘已满') }; return refused(401) } }, { store })
  await assert.rejects(broken.run(5), /HTTP 401/)
  store.write = write
  assert.equal(await broken.minutes(), 5)
})

test('密钥被拒绝时写明在哪里更新，不回显服务器的内容；Gemini 对无效密钥返回 400，按原因代码识别', async () => {
  const where = '密钥文件 /data/private/keys.env 中的 GEMINI_API_KEY'
  const invalid = () => json({ error: { code: 400, message: 'API key not valid: fixture-key', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } })
  for (const [reply, message] of [
    [() => refused(401), `API 密钥被拒绝（HTTP 401），请更新${where}，再用相同参数调用`],
    [() => new Response(invalid().body, { status: 400 }), `API 密钥被拒绝（HTTP 400），请更新${where}，再用相同参数调用`],
    [() => refused(403), `请求被拒绝（HTTP 403），可能是 API 密钥没有权限，请检查${where}，再用相同参数调用`],
    [() => refused(400), 'gemini 请求失败（HTTP 400）'],
    [() => new Response('x'.repeat(100_000), { status: 400 }), 'gemini 请求失败（HTTP 400）'],
  ]) {
    const error = await gemini(step => step === 'start' ? reply() : undefined, { where }).run().then(() => null, e => e)
    assert.equal(error.message, message)
  }
  const host = await gemini(step => step === 'start' ? refused(401) : undefined, { where: 'DSH“模型”页中 OpenAI 的 API 密钥' }).run().then(() => null, e => e)
  assert.match(host.message, /请更新 DSH“模型”页中 OpenAI 的 API 密钥，/)
})

test('每日额度不足时，单次请求超限和加上今日用量才超限分开写，分钟和费用都写明数值', async () => {
  const make = async ({ limits, used }) => {
    const store = new MemoryStore()
    if (used) await store.write('2026-11-02', JSON.stringify(used))
    return new CloudBudget({ store, withLock: async (_key, _signal, fn) => fn(), now: () => Date.UTC(2026, 10, 2), config: { maxMinutesPerDay: 2, maxCostPerDay: 2, timeZone: 'UTC', ...limits } })
  }
  const send = async budget => {
    let called = false
    const error = await budget.run({ minutes: 3, yuan: 3 }, () => { called = true }).then(() => null, e => e)
    return { error, called }
  }
  const singleMinutes = await send(await make({ limits: { maxMinutesPerDay: 1, maxCostPerDay: 10 } }))
  assert.equal(singleMinutes.called, false)
  assert.equal(singleMinutes.error.message, '本次需上传 3 分钟音频，超过每日上限 1 分钟，未提交。请缩短处理时段或调高 cloud.maxMinutesPerDay。')
  const singleCost = await send(await make({ limits: { maxMinutesPerDay: 10, maxCostPerDay: 1 } }))
  assert.equal(singleCost.called, false)
  assert.equal(singleCost.error.message, '本次请求预计费用 3.00 元，超过每日云端费用上限 1.00 元，未提交。请缩短处理时段或调高 cloud.maxCostPerDay。')

  const dailyMinutesBudget = await make({ limits: { maxMinutesPerDay: 2, maxCostPerDay: 10 }, used: { minutes: 1, yuan: 0 } })
  await assert.rejects(dailyMinutesBudget.run({ minutes: 1.5, yuan: 0.1 }, () => assert.fail('不应提交')), error =>
    error.message === '本次请求将超过每日音视频上传上限，未提交：今日已用 1 分钟，本次还需 1.5 分钟，上限 2 分钟。请调高“额度”中的上限（cloud.maxMinutesPerDay）或次日重试。')
  const dailyCostBudget = await make({ limits: { maxMinutesPerDay: 10, maxCostPerDay: 2 }, used: { minutes: 0, yuan: 1.8 } })
  await assert.rejects(dailyCostBudget.run({ minutes: 0.5, yuan: 0.5 }, () => assert.fail('不应提交')), error =>
    error.message === '本次请求将超过每日云端费用上限，未提交：今日已用 1.80 元，本次还需 0.50 元，上限 2.00 元。请调高“额度”中的上限（cloud.maxCostPerDay）或次日重试。')
})

test('云端音轨为空和超过大小上限分开报，超过上限时提示调小对应引擎的 chunkSeconds', async () => {
  const config = resolveConfig({})
  const client = bytes => createCloudClient({
    config,
    budget: new CloudBudget({ store: new MemoryStore(), withLock: async (_key, _signal, fn) => fn(), now: () => 0, config: config.cloud }),
    resolveKey: async (_provider, name) => ({ name, value: 'test-key' }),
    fetch: async () => json({}),
    readAudio: async () => bytes,
  })
  const request = { audioPath: '/audio.wav', chunk: { start: 0, end: 1 }, config: config.asr.mimo }
  await assert.rejects(client(Buffer.alloc(0)).audio('mimo', request, 10, async () => ({})), error => error.message === 'mimo 音轨为空')
  await assert.rejects(client(Buffer.alloc(11)).audio('mimo', request, 10, async () => ({})), error => error.message === 'mimo 的单段音频超过大小上限，请调小 asr.mimo.chunkSeconds')
})
