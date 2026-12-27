import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { Cache } from '../lib/cache.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { MemoryStore } from './support/memory-store.js'
import { mergeTranscript, missingRanges } from '../lib/transcript.js'
import { createAv } from '../lib/look/av.js'
import { parseAnchor } from '../lib/look/anchor.js'
import { nextCall } from '../mcp/test/fixtures/tool-call.js'

function randomNumbers(seed) {
  return n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 2 ** 32 * n)
  }
}

function fixture(mode, durationSec = 60) {
  const calls = [], store = new MemoryStore()
  let complete = false
  const config = resolveConfig({ offlineOnly: true, audio: { coverageToleranceSeconds: 1 }, asr: { moss: { chunkSeconds: 60 } } })
  const cache = new Cache({ store, now: () => 0, ttlMs: 1e8, maxBytes: 1e8 })
  const io = {
    withSource: async (_path, _scope, work) => work({ path: '/synthetic.wav', localPath: '/synthetic.wav', sha256: 'synthetic', sizeBytes: 100 }),
    withLock: async (_key, signal, work) => work(signal),
    probe: async () => ({ durationSec, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }),
    silence: async () => [], withAudio: async (_path, _chunk, work) => work('/synthetic.wav'), export: async () => ({}),
  }
  const lens = new MediaLens({ config, cache, io })
  lens.registerAsr({ id: 'moss', location: 'local', async transcribe({ chunk }) {
    calls.push([chunk.start, chunk.end])
    if (complete) return { timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text: 'recovered speech' }] }
    if (mode === 'empty') return { timing: 'model', segments: [] }
    if (chunk.start) throw Error('synthetic tail failed')
    return { timing: 'model', segments: [{ start: 0, end: 20, text: 'preserved opening' }] }
  } })
  return { calls, store, lens, setComplete: value => { complete = value }, transcribe: args => lens.transcribe({ path: '/synthetic.wav', ...args }) }
}

for (const mode of ['tail', 'empty']) test(`提供方恢复后正常再次调用补齐${mode === 'tail' ? '尾部' : '整段空结果'}，沿用原引擎与已有文字`, async () => {
  const f = fixture(mode)
  const first = await f.transcribe()
  assert.equal(first.processingComplete, false)
  assert.equal(f.calls.length, mode === 'tail' ? 2 : 1)
  f.setComplete(true)
  const second = await f.transcribe()
  assert.equal(second.processingComplete, true)
  assert.equal(second.manifest.transcript.engine, 'moss')
  assert.deepEqual(second.manifest.transcript.gaps, [])
  assert.deepEqual(f.calls.at(-1), [mode === 'tail' ? 20 : 0, 60])
  assert.equal(f.calls.length, mode === 'tail' ? 3 : 2)
  assert.deepEqual(second.manifest.transcript.segments.map(s => s.text), mode === 'tail' ? ['preserved opening', 'recovered speech'] : ['recovered speech'])
})

test('强制重新识别得到空结果后，普通重试不复用此前完整结果', async () => {
  const f = fixture('empty')
  f.setComplete(true)
  await f.transcribe()
  f.setComplete(false)
  const empty = await f.transcribe({ force: true })
  assert.equal(empty.processingComplete, false)
  assert.equal(empty.manifest.transcript.segments[0].text, 'recovered speech')
  const retry = await f.transcribe()
  assert.equal(retry.processingComplete, false)
  assert.equal(retry.manifest.transcript.segments[0].text, 'recovered speech')
  assert.equal(f.calls.length, 3)
})

test('旧版本留下的空分段缓存不能阻止再次补跑', async () => {
  const f = fixture('empty')
  f.setComplete(true)
  await f.transcribe()
  const row = [...f.store.rows].find(([, text]) => Array.isArray(JSON.parse(text).value?.segments))
  assert.ok(row)
  const old = JSON.parse(row[1])
  old.value.segments = []; old.value.gaps = [{ start: 0, end: 60, reason: 'synthetic missing speech' }]
  f.setComplete(false)
  await f.transcribe({ force: true })
  await f.store.write(row[0], JSON.stringify(old))
  f.setComplete(true)
  const recovered = await f.transcribe()
  assert.equal(recovered.processingComplete, true)
  assert.equal(f.calls.length, 3)
  assert.deepEqual(recovered.manifest.transcript.segments.map(s => s.text), ['recovered speech'])
})

test('待补跑区间合并重叠缺口，并限制在请求窗口内', () => {
  const transcript = { chunks: [{ start: 0, end: 40, status: 'ok' }], gaps: [{ start: 20, end: 35 }, { start: 30, end: 50 }, { start: 55, end: 70 }] }
  assert.deepEqual(missingRanges(transcript, 25, 60), [{ start: 25, end: 60 }])
})

test('随机窗口重听保留跨界句和窗口外文字，缺失区间与覆盖逐项一致', { timeout: 120000 }, () => {
  const random = randomNumbers(40402)
  const engines = ['moss', 'mimo', 'openai', 'parakeet']
  for (let sample = 0; sample < 500; sample++) {
    const duration = 20 + random(60)
    const start = random(duration), end = start + 1 + random(duration - start)
    const original = engines[random(4)], engine = engines[random(4)]
    const chunks = [], segments = [], gaps = []
    for (let from = 0; from < duration;) {
      const to = Math.min(duration, from + 1 + random(12))
      const index = chunks.length, failed = random(5) === 0
      chunks.push({ start: from, end: to, index, status: failed ? 'failed' : 'ok', engine: original })
      if (failed) gaps.push({ start: from, end: to })
      else segments.push({ start: from, end: to, text: '原句' + index, chunk: index })
      from = to
    }
    const previous = { engine: original, chunks, segments, gaps }
    const failed = random(4) === 0
    const run = { engine, window: { start, end }, chunks: [{ start, end, index: 100, status: failed ? 'failed' : 'ok', engine }],
      segments: failed ? [] : [{ start, end, text: '新句', chunk: 100 }], gaps: failed ? [{ start, end }] : [] }
    const merged = mergeTranscript(previous, run, duration)
    const outside = segments.filter(s => s.start < start || s.end > end)
    const crosses = outside.some(s => s.start < end && s.end > start)
    assert.deepEqual(merged.segments.map(s => s.text).sort(), (crosses ? segments : [...outside, ...run.segments]).map(s => s.text).sort())
    const missing = missingRanges(merged, 0, duration, 0)
    for (let t = 0; t < duration; t++) {
      const contains = s => s.start <= t && t < s.end
      const absent = !merged.segments.some(contains)
      assert.equal(missing.some(contains), absent)
      assert.equal(merged.gaps.some(contains), absent)
    }
  }
})

test('整句跨过重听范围时只在本次返回新版，原稿、字幕和搜索保留整句', async () => {
  const f = fixture('empty')
  f.setComplete(true)
  let files
  f.lens.io.export = async (_, output) => { files = output; return {} }
  const initial = await f.transcribe({ engine: 'moss' })
  const original = files
  const calls = []
  f.lens.registerAsr({ id: 'parakeet', location: 'local', transcribe: async ({ chunk }) => {
    calls.push([chunk.start, chunk.end])
    return { timing: 'chunk', segments: [{ start: 0, end: chunk.end - chunk.start, text: 'alternate wording' }] }
  } })
  const av = createAv({ media: f.lens, config: f.lens.config, platform: 'darwin', environment: { power: async () => 'ac' } })
  const file = { realPath: '/synthetic.wav' }, target = file.realPath
  for (const [start, end, args] of [[15, 25, { engine: 'parakeet' }], [0, 10, { language: 'de' }], [50, 60, { engine: 'parakeet' }]]) {
    const result = await av.zoom(file, { kind: 'time', start, end }, { target, ...args }, {})
    assert.match(result.lines.join(' '), /两个版本/)
    assert.match(result.material[1], /alternate wording/)
    assert.doesNotMatch(result.material[1], /recovered speech/)
    assert.equal(result.ui.read[0].engines[0].id, 'parakeet')
    assert.equal(files.srt, original.srt)
    assert.equal(files.transcript, original.transcript)
    const again = await f.transcribe({ start, end, engine: 'moss' })
    assert.deepEqual(again.manifest.transcript, initial.manifest.transcript)
    assert.match(again.excerpt.text, /recovered speech/)
  }
  assert.equal((await av.find(file, 'recovered', { target }, {})).ui.hits.items.length, 1)
  assert.deepEqual(calls, [[15, 25], [0, 10], [50, 60]])
  assert.equal(f.calls.length, 1)
})

test('指定引擎和语言时只重做不符的分段，重听不从窗口外截取说话人样本', async () => {
  const f = fixture('empty'), calls = []
  for (const id of ['moss', 'parakeet']) {
    f.lens.asr.set(id, { id, location: 'local', speakers: () => true, transcribe: async ({ chunk, language }) => {
      calls.push([id, chunk.start, chunk.end, language])
      return { timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, speaker: 'S1', text: id + ' ' + language }] }
    } })
  }
  f.lens.config.asr.moss.chunkSeconds = 20
  f.lens.config.audio.speakerOverlapSeconds = 0
  await f.transcribe({ engine: 'moss', language: 'zh' })
  f.lens.config.audio.speakerOverlapSeconds = 5
  calls.length = 0
  const args = { start: 20, end: 40, language: 'zh' }
  await f.transcribe({ ...args, engine: 'parakeet' })
  await f.transcribe()
  await f.transcribe({ ...args, engine: 'parakeet' })
  assert.deepEqual(calls, [['parakeet', 20, 40, 'zh']])
  const av = createAv({ media: f.lens, config: f.lens.config, platform: 'darwin', environment: { power: async () => 'ac' } })
  const file = { realPath: '/synthetic.wav' }
  const found = await av.find(file, 'moss', { target: file.realPath, engine: 'moss' }, {})
  assert.ok(found.ui.hits.items.every(item => item.text === 'moss zh'))
  assert.ok(found.ui.hits.items.length >= 3)
  assert.ok(calls.slice(1).every(([id, start, end]) => id === 'moss' && start >= 20 && end <= 40))
  const english = await f.transcribe({ engine: 'moss', language: 'en', start: 0, end: 10 })
  assert.match(english.excerpt.text, /moss en/)
  assert.doesNotMatch(english.excerpt.text, /moss zh/)
})

test('并发搜索按每次请求所用引擎的转写定位', async () => {
  const f = fixture('empty')
  f.setComplete(true)
  f.lens.registerAsr({ id: 'parakeet', location: 'local', transcribe: async ({ chunk }) => ({
    timing: 'chunk', segments: [{ start: 0, end: chunk.end - chunk.start, text: 'alternate wording' }],
  }) })
  const queues = new Map()
  f.lens.io.withLock = (key, signal, work) => {
    const turn = (queues.get(key) ?? Promise.resolve()).then(() => work(signal))
    queues.set(key, turn)
    return turn
  }
  const av = createAv({ media: f.lens, config: f.lens.config, platform: 'darwin', environment: { power: async () => 'ac' } })
  const file = { realPath: '/synthetic.wav' }
  const results = await Promise.all([['moss', 'recovered'], ['parakeet', 'alternate']].map(([engine, query]) =>
    av.find(file, query, { target: file.realPath, engine }, {})))
  assert.deepEqual(results.map(r => r.ui.hits.items[0]?.text), ['recovered speech', 'alternate wording'])
})

test('重听失败时本次说明具体原因和保留原稿的范围，后续查看原稿不重复报错', async () => {
  const f = fixture('empty')
  f.setComplete(true)
  await f.transcribe()
  f.lens.registerAsr({ id: 'parakeet', location: 'local', transcribe: async () => { throw Error('模型未下载。需经用户批准后运行 brew install speech。') } })
  const av = createAv({ media: f.lens, config: f.lens.config, platform: 'darwin', environment: { power: async () => 'ac' } })
  const file = { realPath: '/synthetic.wav' }
  const zoom = engine => av.zoom(file, { kind: 'time', start: 10, end: 20 }, { target: file.realPath, engine }, {})
  const attempt = await zoom('parakeet')
  assert.equal(attempt.partial, true)
  assert.match(attempt.lines.join(' '), /10–20 秒.*已保留原稿.*brew install speech/)
  assert.match(attempt.material[1], /recovered speech/)
  assert.doesNotMatch((await zoom('moss')).lines.join(' '), /模型未下载/)
})

test('跨界重听部分成功时，本次可核对识别出的文字和缺口，原稿仍然完整', async () => {
  const f = fixture('empty')
  f.setComplete(true)
  const original = await f.transcribe()
  f.lens.registerAsr({ id: 'parakeet', location: 'local', transcribe: async ({ chunk }) => {
    if (chunk.start >= 40) throw Error('示例超时')
    return { timing: 'chunk', segments: [{ start: 0, end: chunk.end - chunk.start, text: 'alternate wording' }] }
  } })
  const av = createAv({ media: f.lens, config: f.lens.config, platform: 'darwin', environment: { power: async () => 'ac' } })
  const target = '/synthetic.wav'
  const zoom = await av.zoom({ realPath: target }, { kind: 'time', start: 10, end: 50 }, { target, engine: 'parakeet' }, {})
  assert.match(zoom.material[1], /alternate wording/)
  assert.match(zoom.lines.join(' '), /两个版本.*40–50 秒.*示例超时/)
  assert.deepEqual(zoom.ui.coverage, { unit: 'second', done: 30, total: 40 })
  assert.equal(zoom.partial, true)
  assert.match(zoom.next[0], /0:40-0:50.*engine="parakeet"/)
  assert.deepEqual((await f.transcribe()).manifest.transcript, original.manifest.transcript)
})

test('换语言重听时保留从后一分段重叠音频识别出的跨界句', () => {
  const previous = { engine: 'moss', language: 'zh', gaps: [], chunks: [
    { index: 0, start: 0, end: 30, status: 'ok' }, { index: 1, start: 30, end: 60, status: 'ok', lead: 5 },
  ], segments: [{ start: 26, end: 34, text: '跨界原句', chunk: 1 }] }
  const run = { engine: 'moss', language: 'en', window: { start: 27, end: 29 }, chunks: [{ index: 2, start: 27, end: 29, status: 'ok' }],
    segments: [{ start: 27, end: 29, text: 'new wording', chunk: 2 }], gaps: [] }
  assert.deepEqual(mergeTranscript(previous, run, 60), previous)
})

test('随机补齐缺失段后，原引擎和其他引擎都保留后一分段的跨界句，字幕、搜索与时长一致', async () => {
  const random = randomNumbers(405)
  for (let sample = 0; sample < 24; sample++) {
    const duration = 700 + random(100), boundary = 540
    const { lens } = fixture('empty', duration)
    lens.config.offlineOnly = false
    lens.config.asr.moss.chunkSeconds = 600
    const calls = [], lead = 1 + random(59), tail = 1 + random(60)
    let output, power = 'ac'
    lens.io.export = async (_, data) => { output = data; return {} }
    const transcribe = id => async ({ chunk }) => {
      calls.push(id)
      if (calls.length === 1) throw Error('timeout')
      if (!chunk.start) return { timing: 'model', segments: [{ start: 0, end: boundary, text: 'opening' }] }
      const at = boundary - chunk.start
      return { timing: 'model', segments: [
        { start: at - lead, end: at + tail, text: 'crossing phrase', speaker: 'S1' },
        { start: at + tail, end: duration - chunk.start, text: 'ending', speaker: 'S1' },
      ] }
    }
    Object.assign(lens.asr.get('moss'), { speakers: () => true, transcribe: transcribe('moss') })
    lens.registerAsr({ id: 'gemini', location: 'cloud', transcribe: transcribe('gemini') })
    const av = createAv({ media: lens, config: lens.config, platform: 'darwin', environment: { power: async () => power, online: async () => true } })
    const target = '/synthetic.wav', file = { realPath: target }
    await av.look(file, { target, engine: 'moss' }, {})
    assert.match(output.srt, /Not transcribed/)
    if (sample % 2) power = 'battery'
    const result = await av.look(file, { target }, {})
    assert.deepEqual(result.ui.coverage, { unit: 'second', done: duration, total: duration })
    for (const text of [result.material[1], output.srt, output.transcript]) {
      assert.match(text, /opening[\s\S]*crossing phrase[\s\S]*ending/)
      assert.doesNotMatch(text, /Not transcribed/)
    }
    assert.deepEqual((await lens.probe({ path: target })).cached.missing, [])
    for (const word of ['opening', 'crossing']) assert.equal((await av.find(file, word, { target }, {})).ui.hits.items.length, 1)
    assert.deepEqual(calls, ['moss', 'moss', power === 'battery' ? 'gemini' : 'moss'])
  }
})

test('随机字数上限下按提示逐页续读同一份重听结果，不再次转写或上传，普通查看仍用原稿', async () => {
  const random = randomNumbers(406)
  for (let sample = 0; sample < 16; sample++) {
    const { lens, setComplete, transcribe } = fixture('empty')
    setComplete(true)
    let output
    lens.io.export = async (_, data) => { output = data; return {} }
    lens.config.offlineOnly = false
    lens.config.look.budget.textChars = 100 + random(105)
    await transcribe({ engine: 'moss' })
    const original = output.srt
    const start = 1 + random(10), end = 40 + random(18)
    const engine = sample % 2 ? 'gemini' : 'parakeet'
    const step = sample % 3 ? 1 : 0.5
    const calls = [], uploads = []
    lens.registerAsr({ id: engine, location: engine === 'gemini' ? 'cloud' : 'local', transcribe: async ({ chunk, language, account }) => {
      calls.push([chunk.start, chunk.end, language])
      if (engine === 'gemini') account({ engine, start: chunk.start, end: chunk.end, estimatedCostYuan: 0.01, destination: 'example.com' })
      return { timing: 'model', segments: Array.from({ length: (chunk.end - chunk.start) / step }, (_, i) =>
        ({ start: i * step, end: (i + 1) * step, text: 'revised-' + (chunk.start + i * step) + '!' })) }
    } })
    const av = createAv({ media: lens, config: lens.config, platform: 'darwin', environment: { power: async () => 'ac', online: async () => true } })
    const target = '/synthetic.wav', file = { realPath: target }, scope = { accountAsr: entry => uploads.push(entry) }
    const args = sample % 4 === 0 ? { language: 'de' } : sample % 4 === 1 ? { engine } : { engine, language: 'en' }
    let page = await av.zoom(file, { kind: 'time', start, end }, { target, ...args }, scope)
    const initial = calls.slice()
    assert.equal(initial[0][0], start)
    assert.equal(initial.at(-1)[1], end)
    let text = page.material[1], pages = 1
    while (page.next[0]?.includes('继续读取')) {
      const request = nextCall(page.next[0])
      assert.equal(request.engine, engine)
      assert.equal(request.language, args.language ?? 'auto')
      assert.ok(++pages < 100)
      page = await av.zoom(file, parseAnchor(request.at), request, scope)
      assert.doesNotMatch(page.material[1], /recovered speech/)
      assert.equal(page.ui.cost, undefined)
      text += '\n' + page.material[1]
    }
    assert.ok(pages > 1)
    for (let t = start; t < end; t += step) assert.ok(text.includes('revised-' + t + '!'), String(t))
    assert.deepEqual(calls, initial)
    assert.equal(uploads.length, engine === 'gemini' ? initial.length : 0)
    assert.equal(output.srt, original)
    assert.match((await av.zoom(file, { kind: 'time', start, end }, { target }, {})).material[1], /recovered speech/)
    assert.equal((await av.find(file, 'revised', { target }, {})).ui.hits.items.length, 0)
  }
})

test('更换引擎补齐缺失段时，即使末段仍失败也保存已补齐的文字和后一段的跨界句', async () => {
  const { lens, transcribe } = fixture('empty')
  let output
  lens.io.export = async (_, data) => { output = data; return {} }
  lens.config.audio.speakerOverlapSeconds = 5
  lens.config.asr.moss.chunkSeconds = 35
  Object.assign(lens.asr.get('moss'), { speakers: () => true, transcribe: async ({ chunk }) => {
    if (!chunk.start) throw Error('timeout')
    return { timing: 'model', segments: [{ start: 2, end: 35, text: 'crossing phrase' }] }
  } })
  lens.config.asr.parakeet.chunkSeconds = 20
  lens.registerAsr({ id: 'parakeet', location: 'local', transcribe: async ({ chunk }) => {
    if (chunk.start) throw Error('timeout')
    return { timing: 'model', segments: [{ start: 0, end: 20, text: 'opening' }] }
  } })
  await transcribe({ engine: 'moss' })
  const result = await transcribe({ prefer: 'parakeet' })
  assert.equal(result.processingComplete, false)
  assert.deepEqual(result.manifest.transcript.segments.map(s => s.text), ['opening', 'crossing phrase'])
  assert.deepEqual(missingRanges(result.manifest.transcript, 0, 60), [{ start: 20, end: 30 }])
  assert.match(output.srt, /opening[\s\S]*Not transcribed[\s\S]*crossing phrase/)
  assert.equal((await lens.locate({ path: '/synthetic.wav', query: 'opening' })).windows.length, 1)
})
