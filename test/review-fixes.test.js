import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
import { CloudBudget, createCloudClient } from '../lib/cloud.js'
import { createMimo } from '../lib/asr/mimo.js'
import { createGemini } from '../lib/asr/gemini.js'
import { locate } from '../lib/locate.js'
import { createIo } from '../lib/io.js'
import { detectScenes } from '../lib/frames.js'
import { withGeminiFile } from '../lib/gemini-files.js'
import { offsetTranscript } from '../lib/audio.js'
import { mergeTranscript, missingRanges } from '../lib/transcript.js'
import { MemoryStore } from './support/memory-store.js'
import { cacheFiles } from './support/cache-files.js'

const HOUR = 3_600_000, DAY = 24 * HOUR

function fixture(raw = {}, { exportError, duration = 60 } = {}) {
  const config = resolveConfig(raw)
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e9, maxBytes: 1e8 })
  const io = {
    withSource: async (path, _scope, fn) => fn({ path, localPath: '/private/a.wav', sha256: 'abc', sizeBytes: 100 }),
    withLock: async (_k, _s, fn) => fn(),
    probe: async () => ({ durationSec: duration, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }),
    silence: async () => [],
    withAudio: async (_p, _chunk, fn) => fn('/private/audio.wav'),
    export: async () => { if (exportError) throw Error(exportError); return {} },
  }
  return { lens: new MediaLens({ config, cache, io }), config }
}

function cloud(config, fetch) {
  const ledger = new MemoryStore()
  const budget = new CloudBudget({ store: ledger, now: () => 0, withLock: async (_k, _s, fn) => fn(), config: config.cloud })
  return { client: createCloudClient({ config, budget, resolveKey: async (_provider, name) => ({ name, value: 'test-key' }), fetch, readAudio: async () => Buffer.alloc(1000) }), ledger }
}
const ok = text => async () => new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }))
const fail500 = async () => new Response('{}', { status: 500 })
/** 本机假引擎：每段返回一句覆盖整段的话，文字由分段决定。 */
const localEngine = (id, text, runs = []) => ({ id, location: 'local', transcribe: async ({ chunk }) => { runs.push(chunk.start); return { timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text: text(chunk) }] } } })

test('云端分段提交后失败，结果仍写明音频去了哪家和估算费用', async () => {
  const { lens, config } = fixture()
  const { client, ledger } = cloud(config, fail500)
  lens.registerAsr(createMimo(client))
  const records = []
  const result = await lens.transcribe({ path: '/work/a.wav', engine: 'mimo' }, { cwd: '/work', record: r => records.push(r) })
  const used = JSON.parse(await ledger.read('1970-01-01'))
  assert.deepEqual(result.manifest.transcript.chunks.map(c => c.status), ['failed', 'failed'])
  assert.ok(Math.abs(result.estimatedAsrCostYuan - used.yuan) < 1e-12)
  assert.deepEqual(result.destinations, ['api.xiaomimimo.com'])
  assert.equal(records.filter(r => r.type === 'asr-dispatch').length, 2)
  assert.deepEqual(Object.keys(records[0].data).sort(), ['audioMinutes', 'destination', 'end', 'engine', 'estimatedCostYuan', 'start'])
})

test('云端在音频传出之前拒绝请求时，结果不写上传和费用，当天额度不变', async () => {
  const { lens, config } = fixture()
  const { client, ledger } = cloud(config, async () => new Response('{}', { status: 401 }))
  await ledger.write('1970-01-01', JSON.stringify({ minutes: 2, yuan: 0.05 }))
  lens.registerAsr(createGemini(client))
  const records = []
  const result = await lens.transcribe({ path: '/work/a.wav', engine: 'gemini' }, { cwd: '/work', record: r => records.push(r) })
  assert.ok(result.manifest.transcript.chunks.every(c => c.status === 'failed' && /HTTP 401/.test(c.error)))
  assert.deepEqual([result.uploadedAudioMinutes, result.estimatedCostYuan, result.destinations, result.asrUploadDestinations], [0, 0, [], []])
  assert.deepEqual(records, [])
  assert.deepEqual(JSON.parse(await ledger.read('1970-01-01')), { minutes: 2, yuan: 0.05 })
})

test('显式降级时，失败的云端引擎和成功的本机引擎都算进目的地', async () => {
  const { lens, config } = fixture({ fallback: ['moss'] })
  lens.registerAsr(createMimo(cloud(config, fail500).client))
  lens.registerAsr(localEngine('moss', () => '本地'))
  const result = await lens.transcribe({ path: '/work/a.wav', engine: 'mimo' }, { cwd: '/work' })
  assert.deepEqual(result.destinations.sort(), ['api.xiaomimimo.com', '本机'].sort())
  assert.ok(result.estimatedAsrCostYuan > 0)
})

test('云端转写成功后保存失败，报错写明已花的钱和目的地', async () => {
  const { lens, config } = fixture({}, { exportError: '缓存容量被活动任务占用，请稍后重试' })
  lens.registerAsr(createMimo(cloud(config, ok('云端转写')).client))
  const error = await lens.transcribe({ path: '/work/a.wav', engine: 'mimo' }, { cwd: '/work' }).then(() => null, e => e)
  assert.match(error.message, /缓存容量被活动任务占用/)
  assert.match(error.message, /本次语音上传估算 0\.\d+ 元，发送到：api\.xiaomimimo\.com/)
})

test('缓存命中的分段不重复记账，也不重复报目的地', async () => {
  const { lens, config } = fixture()
  lens.registerAsr(createMimo(cloud(config, ok('云端转写')).client))
  await lens.transcribe({ path: '/work/a.wav', engine: 'mimo' }, { cwd: '/work' })
  const again = await lens.transcribe({ path: '/work/a.wav', engine: 'mimo' }, { cwd: '/work' })
  assert.equal(again.estimatedCostYuan, 0)
  assert.deepEqual(again.destinations, [])
})

test('已有完整的 MiMo 转写时，概览沿用它，不用默认引擎重转', async () => {
  const { lens, config } = fixture()
  lens.registerAsr(createMimo(cloud(config, ok('云端转写')).client))
  const runs = []
  lens.registerAsr(localEngine('moss', () => '本地转写', runs))
  await lens.transcribe({ path: '/work/a.wav', engine: 'mimo' }, { cwd: '/work' })
  const overview = await lens.overview({ path: '/work/a.wav', detail: 'text' }, { cwd: '/work' })
  assert.equal(overview.manifest.transcript.engine, 'mimo')
  assert.deepEqual(runs, [])
  assert.equal(overview.processingComplete, true)
})

test('概览只补已有转写缺的部分，沿用原引擎；明确指定别的引擎才整段重做', async () => {
  const { lens } = fixture()
  const parakeetRuns = [], mossRuns = []
  lens.registerAsr(localEngine('parakeet', chunk => `德语 ${chunk.start}`, parakeetRuns))
  lens.registerAsr(localEngine('moss', chunk => `中文 ${chunk.start}`, mossRuns))
  await lens.transcribe({ path: '/work/a.wav', language: 'de', start: 0, end: 30 }, { cwd: '/work' })
  const filled = await lens.overview({ path: '/work/a.wav', detail: 'text' }, { cwd: '/work' })
  assert.deepEqual(parakeetRuns, [0, 30])
  assert.deepEqual(mossRuns, [])
  assert.equal(filled.manifest.transcript.engine, 'parakeet')
  assert.equal(filled.manifest.transcript.language, 'de')
  assert.deepEqual(filled.manifest.transcript.segments.map(s => s.text), ['德语 0', '德语 30'])
  const replaced = await lens.overview({ path: '/work/a.wav', detail: 'text', engine: 'moss' }, { cwd: '/work' })
  assert.equal(replaced.manifest.transcript.engine, 'moss')
  assert.deepEqual(replaced.manifest.transcript.enginesUsed, ['moss'])
  assert.deepEqual(mossRuns, [0])
})

test('按时间段转写只替换该时间段，节选也只给该时间段', async () => {
  const { lens } = fixture({ asr: { moss: { chunkSeconds: 30 } } })
  let round = 0
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async ({ chunk }) => ({ timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text: `${chunk.start < 30 ? '开头苹果' : '后面香蕉'}-${round}` }] }) })
  await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })
  round = 1
  const windowed = await lens.transcribe({ path: '/work/a.wav', start: 30, end: 60, force: true }, { cwd: '/work' })
  assert.deepEqual(windowed.manifest.transcript.segments.map(s => s.text), ['开头苹果-0', '后面香蕉-1'])
  assert.match(windowed.excerpt.text, /后面香蕉-1/)
  assert.doesNotMatch(windowed.excerpt.text, /开头苹果/)
  assert.equal(windowed.processingComplete, true)
  const found = await lens.locate({ path: '/work/a.wav', query: '苹果' }, { cwd: '/work' })
  assert.equal(found.windows.length, 1)
})

test('合并转写：窗口外的旧分段拆开保留，新分段编号不和旧的重名', () => {
  const previous = mergeTranscript(undefined, { engine: 'moss', model: 'm', language: 'auto', window: { start: 0, end: 60 }, chunks: [{ index: 0, start: 0, end: 60, status: 'ok', engine: 'moss' }], segments: [{ start: 10, end: 12, text: 'a', chunk: 0 }, { start: 40, end: 42, text: 'b', chunk: 0 }], gaps: [{ start: 50, end: 60, reason: '模型提前结束' }] }, 60)
  const merged = mergeTranscript(previous, { engine: 'openai', model: 'o', language: 'en', window: { start: 20, end: 30 }, chunks: [{ index: 1, start: 20, end: 30, status: 'ok', engine: 'openai' }], segments: [{ start: 20, end: 30, text: 'c', chunk: 1 }], gaps: [] }, 60)
  assert.deepEqual(merged.chunks.map(c => [c.index, c.start, c.end]), [[0, 0, 20], [1, 20, 30], [0, 30, 60]])
  assert.deepEqual(merged.segments.map(s => s.text), ['a', 'c', 'b'])
  assert.equal(merged.engine, 'moss')
  assert.deepEqual(merged.enginesUsed, ['moss', 'openai'])
  assert.deepEqual(missingRanges(merged, 0, 60), [{ start: 50, end: 60 }])
})

test('只含常用词的整体问题不切窗口，具体内容仍能定位', () => {
  const segments = [
    { start: 5, end: 9, text: '今天我们主要聊一下新显卡的散热设计' },
    { start: 300, end: 304, text: '这个按钮是什么意思呢' },
    { start: 900, end: 904, text: '你看这个视频的评论区' },
    { start: 1500, end: 1504, text: '总结：功耗下降了百分之二十' },
  ]
  const manifest = { source: { durationSec: 1800 }, transcript: { timing: 'model', segments }, visual: [] }
  assert.deepEqual(locate(manifest, '这个视频主要讲了什么？', {}).windows, [])
  assert.deepEqual(locate(manifest, 'What is this video about?', {}).windows, [])
  assert.deepEqual(locate(manifest, '散热设计怎么样', {}).windows.map(w => w.start), [3])
})

test('在一半以上素材里都出现的词不参与定位打分', () => {
  const segments = Array.from({ length: 10 }, (_, i) => ({ start: i * 10, end: i * 10 + 5, text: i === 7 ? '显卡风扇噪音很大' : '显卡跑分' }))
  const result = locate({ source: { durationSec: 100 }, transcript: { timing: 'model', segments }, visual: [] }, '显卡风扇', {})
  assert.deepEqual(result.windows.map(w => w.start), [68])
})

test('缓存里的音频和视频文件 24 小时到期，帧图和文字保留到 14 天；活动媒体和不认识的目录不动', async t => {
  const files = await cacheFiles(t)
  for (const path of ['media/aaaa/audio.wav', 'media/aaaa/image-x.jpg', 'media/aaaa/manifest.json', 'media/bbbb/clip.mp4', 'media/Untitled Folder/keep.wav']) await files.write(path, 'x', 0)
  let now = 0
  const io = createIo(resolveConfig({ cache: { dir: files.root, pruneIntervalSeconds: 0 } }), { now: () => now, env: {}, protectedMedia: () => ['bbbb'], lock: async (_key, _signal, work) => work() })
  const policy = () => ({ now, ttlMs: 14 * DAY, maxBytes: 1e9 })
  now = 24 * HOUR - 1
  await io.prune(policy())
  assert.equal(await files.exists('media/aaaa/audio.wav'), true)
  now = 24 * HOUR
  await io.prune(policy())
  assert.equal(await files.exists('media/aaaa/audio.wav'), false)
  assert.equal(await files.exists('media/aaaa/image-x.jpg'), true)
  assert.equal(await files.exists('media/bbbb/clip.mp4'), true)
  assert.equal(await files.exists('media/Untitled Folder/keep.wav'), true)
  now = 14 * DAY
  await io.prune(policy())
  assert.equal(await files.exists('media/aaaa/manifest.json'), false)
})

test('场景检测两路都先筛再打印：读出切点的分数和时间，以及关键帧时间', async () => {
  let args
  // 只解码关键帧时，关键帧一路打印每个关键帧（没有时间戳的不计），切点一路只打印切点帧；scdet 自己的日志行用冒号，不算。
  const keyOnly = '[Parsed_metadata_3] frame:0    pts:0       pts_time:0\n[Parsed_metadata_3] lavfi.scd.mafd=0.000\n'
    + '[Parsed_metadata_3] frame:1    pts:NOPTS   pts_time:NOPTS\n[Parsed_metadata_3] lavfi.scd.mafd=1.000\n'
    + '[Parsed_metadata_3] frame:2    pts:90      pts_time:3\n[Parsed_metadata_3] lavfi.scd.mafd=28.000\n'
    + '[Parsed_metadata_6] frame:0    pts:90      pts_time:3\n[Parsed_metadata_6] lavfi.scd.score=28.384\n'
    + '[Parsed_scdet_0] lavfi.scd.score: 28.384, lavfi.scd.time: 3\n'
  // 逐帧解码时切点可以不在关键帧上：3 秒的切点不是关键帧，5 秒的是。
  const everyFrame = '[Parsed_metadata_3] frame:0    pts:0       pts_time:0\n[Parsed_metadata_3] lavfi.scd.mafd=0.000\n'
    + '[Parsed_metadata_6] frame:0    pts:90      pts_time:3\n[Parsed_metadata_6] lavfi.scd.score=20.000\n'
    + '[Parsed_metadata_3] frame:1    pts:150     pts_time:5\n[Parsed_metadata_3] lavfi.scd.mafd=30.000\n'
    + '[Parsed_metadata_6] frame:1    pts:150     pts_time:5\n[Parsed_metadata_6] lavfi.scd.score=30.000\n'
  const run = async (_command, given) => { args = given; return { stderr: given.includes('-skip_frame') ? keyOnly : everyFrame } }
  const config = sceneFrames => ({ ffmpegPath: '/ffmpeg', frames: { sceneThreshold: 10, sceneTimeoutSeconds: 10, sceneFrames } })
  const result = await detectScenes('/private/media', { run, config: config('keyframes') })
  const graph = args[args.indexOf('-filter_complex') + 1]
  assert.ok(graph.includes('[cuts]metadata=select:key=lavfi.scd.time,metadata=print:key=lavfi.scd.score'))
  assert.ok(graph.includes("[keys]select='key*"))
  assert.deepEqual(result.scenes, [{ time: 3, score: 28.384, keyframe: true }])
  assert.deepEqual(result.keyframes, [0, 3])
  // 默认只解码关键帧：-skip_frame nokey 是输入选项，要在 -i 之前。
  assert.deepEqual(args.slice(args.indexOf('-skip_frame'), args.indexOf('-skip_frame') + 3), ['-skip_frame', 'nokey', '-i'])
  const all = await detectScenes('/private/media', { run, config: config('all') })
  assert.equal(args.includes('-skip_frame'), false)
  assert.deepEqual(all.scenes, [{ time: 3, score: 20, keyframe: false }, { time: 5, score: 30, keyframe: true }])
  assert.deepEqual(all.keyframes, [0, 5])
})

test('Gemini 上传文件清理失败时，原来的错误仍然保留', async () => {
  const client = {
    config: { cloud: { uploadTimeoutSeconds: 1, pollIntervalMs: 1, cleanupTimeoutSeconds: 1 } },
    sleep: async () => {},
    http: async (_id, _config, _url, options) => { if (options.method === 'DELETE') throw Error('删除失败'); return new Response('', { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload-1' } }) },
    json: async () => ({ file: { name: 'files/abc', state: 'ACTIVE', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc' } }),
  }
  const settings = { baseURL: 'https://generativelanguage.googleapis.com/v1beta' }
  for (const failure of [Error('识别失败'), new DOMException('操作已取消', 'AbortError')]) {
    const error = await withGeminiFile(client, settings, Buffer.alloc(10), 'audio/wav', undefined, async () => { throw failure }).then(() => null, e => e)
    assert.equal(error, failure)
    assert.match(error.message, /清理失败，请在服务端删除 files\/abc/)
  }
})

test('时间戳超出分段末尾时截到末尾，超出容差的写进警告', () => {
  const chunk = { index: 2, start: 100, end: 160 }
  const result = offsetTranscript({ timing: 'model', segments: [{ start: 59.5, end: 60.8, text: '尾句', speaker: 'S01' }] }, chunk, 1)
  assert.deepEqual(result.segments[0], { start: 159.5, end: 160, text: '尾句', speaker: 'c2:S01', chunk: 2 })
  assert.equal(result.warnings, undefined)
  const over = offsetTranscript({ timing: 'model', segments: [{ start: 59, end: 61.5, text: '越界' }], warnings: ['引擎自己的警告'] }, chunk, 1)
  assert.deepEqual(over.segments.map(s => [s.start, s.end]), [[159, 160]])
  assert.deepEqual(over.warnings, ['引擎自己的警告', '转写结果中有 1 句的结束时间超出分段音频末尾（160 秒）1 秒以上，已截到末尾，这几句可能不准确'])
})

test('fix#297 MOSS 在音频结束后多写的句子丢弃，整段结果保留；时间本身无效时仍整段无效', () => {
  // 12-05 访谈第 4 段的真实输出：600 秒的音频，最后两句是 599.41–602.83 和 603.06–609.94。
  const chunk = { index: 4, start: 2096.7, end: 2696.7 }
  const segments = [{ start: 0.5, end: 12, text: '正文', speaker: 'S01' }, { start: 599.41, end: 602.83, text: '跨过末尾', speaker: 'S02' }, { start: 603.06, end: 609.94, text: '末尾之后', speaker: 'S02' }]
  const result = offsetTranscript({ timing: 'model', segments }, chunk, 1)
  assert.deepEqual(result.segments.map(s => s.text), ['正文', '跨过末尾'])
  assert.equal(result.segments[1].end, 2696.7)
  assert.deepEqual(result.warnings, ['转写结果中有 1 句开始于分段音频结束（2696.7 秒）之后，已丢弃', '转写结果中有 1 句的结束时间超出分段音频末尾（2696.7 秒）1 秒以上，已截到末尾，这几句可能不准确'])
  for (const bad of [{ start: 5, end: 2, text: '倒序' }, { start: -1, end: 2, text: '负数' }, { start: 1, end: Infinity, text: '无穷' }, { start: 1, end: 2, text: 3 }]) {
    assert.throws(() => offsetTranscript({ timing: 'model', segments: [bad] }, chunk, 1), /无效/)
  }
})
