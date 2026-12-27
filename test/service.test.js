import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
import { tempDir } from './support/temp-dir.js'
import { MemoryStore } from './support/memory-store.js'
import { mapSettled } from '../lib/process.js'
import { exportTimeline } from '../lib/timeline.js'

function fixture() {
  const calls = []
  const config = resolveConfig({ asr: { moss: { chunkSeconds: 10 } } })
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 100000, maxBytes: 1000000 })
  const io = {
    withSource: async (_path, _scope, fn) => fn({ path: '/work/a.wav', localPath: '/private/input.wav', sha256: 'abc', sizeBytes: 100 }),
    probe: async () => ({ durationSec: 30, hasAudio: true, hasVideo: false, audioStreams: [{ index: 1 }], videoStreams: [], subtitleStreams: [] }),
    silence: async () => [{ start: 20, end: 30 }],
    withAudio: async (_src, chunk, fn) => { calls.push(chunk.index); return fn('/private/audio.wav') },
    withLock: async (_key, _signal, fn) => fn(),
    export: async () => ({ json: '/cache/manifest.json', markdown: '/cache/timeline.md', srt: '/cache/transcript.srt', transcript: '/cache/transcript.md' }),
  }
  return { lens: new MediaLens({ config, cache, io }), calls }
}

test('从空状态识别、中断后续跑、无声段与已有结果保留', async () => {
  const { lens, calls } = fixture(); let fail = true
  lens.registerAsr({ id: 'moss', location: 'local', model: 'fake', transcribe: async ({ chunk }) => {
    if (chunk.index === 1 && fail) throw Error('引擎中断')
    return { timing: 'model', segments: [{ start: 1, end: 9, text: '你好' }] }
  } })
  const first = await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })
  assert.deepEqual(first.manifest.transcript.chunks.map(c => c.status), ['ok', 'failed', 'silent'])
  assert.equal(first.manifest.transcript.gaps[0].start, 10)
  fail = false
  const second = await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })
  assert.deepEqual(calls, [0, 1, 1])
  assert.deepEqual(second.manifest.transcript.segments.map(s => s.start), [1, 11])
  assert.equal(second.manifest.transcript.gaps.length, 0)
})

test('下载来源已有的标题和链接进入清单供转写稿使用', async () => {
  const { lens } = fixture()
  lens.downloads = {
    lookup: async () => ({ path: '/work/a.wav', title: '访谈', url: 'https://example.com/talk' }),
    use: async (_owned, _signal, work) => work(),
  }
  const result = await lens.overview({ path: '/work/a.wav', dryRun: true }, { cwd: '/work' })
  assert.equal(result.source.title, '访谈')
  assert.equal(result.source.url, 'https://example.com/talk')
})

test('未给语言提示的英文转写仍按英文底稿导出并保留句间空格', async () => {
  const { lens } = fixture()
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async () => ({ timing: 'model', segments: [{ start: 1, end: 2, text: 'Hello.', speaker: 'S1' }, { start: 3, end: 4, text: 'World.', speaker: 'S1' }] }) })
  const result = await lens.transcribe({ path: '/work/a.wav', start: 0, end: 10 }, { cwd: '/work' })
  assert.equal(result.manifest.transcript.language, 'auto')
  const transcript = exportTimeline(result.manifest).transcript
  assert.match(transcript, /type: verbatim/)
  assert.match(transcript, /\*\*Speaker 1:\*\* Hello\. World\./)
  assert.doesNotMatch(transcript, /Hello\.World\./)
})

test('look_find 能搜索平假名、片假名、长音和混合汉字，并兼容半角与组合假名', async () => {
  const { createAv } = await import('../lib/look/av.js')
  const { lens } = fixture()
  const text = 'ありがとう。コーヒーをどうぞ。東京タワーとがっこうが見えます。'
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async ({ chunk }) => ({
    timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text }],
  }) })
  const av = createAv({ config: lens.config, media: lens, platform: 'darwin',
    environment: { power: async () => 'ac', online: async () => false } })
  const file = { realPath: '/work/a.wav' }, args = { target: 'a.wav', language: 'ja' }
  for (const query of ['ありがとう', 'コーヒー', '東京タワー', 'ｺｰﾋｰ', 'か\u3099っこう']) {
    const result = await av.find(file, query, args, { cwd: '/work' })
    assert.ok(result.ui.hits.items.length > 0, query)
    assert.equal(result.ui.hits.items[0].text, text)
    assert.ok(result.next.some(call => call.startsWith('look_zoom(')))
  }
  assert.deepEqual((await av.find(file, 'サッカー', args, { cwd: '/work' })).ui.hits.items, [])
})

test('概览预览不抽音、不调用引擎；纯音频明确报告无画面', async () => {
  const { lens, calls } = fixture()
  const value = await lens.overview({ path: '/work/a.wav', dryRun: true }, { cwd: '/work' })
  assert.equal(value.plan.frames, 0)
  assert.equal(value.plan.grids, 0)
  assert.deepEqual(calls, [])
})

test('无效引擎时间不会写入分段缓存，修复引擎后可直接重跑', async () => {
  const { lens, calls } = fixture(); let invalid = true
  // 结束早于开始是无效时间（超出分段末尾的只截断，见 fix#297）。
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async () => ({ timing: 'model', segments: [{ start: invalid ? 2 : 0, end: 1, text: '测试' }] }) })
  await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })
  invalid = false
  const result = await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })
  assert.equal(result.manifest.transcript.gaps.length, 0)
  assert.equal(calls.length, 4)
})

test('引擎注销、重复注册和缺少引擎均明确报告', async () => {
  const { lens } = fixture()
  const off = lens.registerAsr({ id: 'moss', location: 'local', transcribe: async () => ({ timing: 'chunk', segments: [] }) })
  assert.throws(() => lens.registerAsr({ id: 'moss' }), /重复/)
  off()
  await assert.rejects(lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' }), /引擎/)
})

test('并发任务出错也等所有已启动任务结束才清理', async () => {
  let finish; const slow = new Promise(r => { finish = r }); let settled = false
  const work = mapSettled([1, 2, 3], 2, async item => { if (item === 1) throw Error('失败'); if (item === 2) await slow; return item }).finally(() => { settled = true })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(settled, false)
  finish()
  await assert.rejects(work, /失败/)
})

test('复用媒体快照时路由等待不占用下一阶段的内容锁租约', async t => {
  const { createIo } = await import('../lib/io.js')
  const { createAv } = await import('../lib/look/av.js')
  const { lens } = fixture()
  const dir = await tempDir('look-content-lease-')
  // 路由等待期间让已经设下的租约到期：此时持有内容锁的话会被中止。租约时长取别处没有用到的值。
  const leaseSeconds = 617, leases = [], real = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms === leaseSeconds * 1000) leases.push(callback)
    return real(callback, ms, ...args)
  })
  const config = resolveConfig({ cache: { dir, lockSeconds: leaseSeconds } })
  const io = createIo(config)
  await io.initialize()
  lens.io.withLock = io.withLock
  const environment = {
    power: async () => 'battery',
    online: async () => { for (const expire of leases) expire(); return false },
  }
  const av = createAv({ config, media: lens, environment, platform: 'darwin' })
  const result = await av.find({ realPath: '/work/a.wav' }, '开场', { target: 'a.wav' }, { cwd: '/work' })
  assert.equal(result.kind, 'media')
  assert.equal(lens.activeMedia.size, 0)
})

for (const localOnly of [true, false]) test((localOnly ? '只用本机' : '接电离线') + '时已有局部转写再改语言也不会上传或降级到云端', async () => {
  const { createAv } = await import('../lib/look/av.js')
  const { lens } = fixture()
  const config = lens.config
  config.router.runLocation = localOnly ? 'local' : 'auto'
  config.languageDefaults.en = 'mimo'
  config.fallback = ['mimo']
  const engines = []
  for (const [id, location] of [['moss', 'local'], ['mimo', 'cloud']]) {
    lens.registerAsr({ id, location, async transcribe({ chunk, language }) {
      engines.push([id, language])
      return { timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text: 'local text' }] }
    } })
  }
  const environment = { power: async () => 'ac', online: async () => { assert.equal(localOnly, false); return false } }
  const av = createAv({ config, media: lens, environment, platform: 'darwin' })
  const file = { realPath: '/work/a.wav' }, target = file.realPath
  await av.zoom(file, { kind: 'time', start: 0 }, { target, language: 'zh' }, {})
  await av.look(file, { target, language: 'en' }, {})
  assert.ok(engines.some(([id, language]) => id === 'moss' && language === 'en'))
  assert.ok(engines.every(([id]) => id === 'moss'))
  if (localOnly) {
    await assert.rejects(lens.transcribe({ path: target, engine: 'mimo' }), /只用本机/)
    lens.asr.delete('mimo')
    assert.equal((await lens.transcribe({ path: target, language: 'en', force: true })).processingComplete, true)
  }
})

test('局部转写后搜索会补齐缺口，离线暂停时说明未搜索范围', async () => {
  const { createAv } = await import('../lib/look/av.js')
  const { lens } = fixture()
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async ({ chunk }) => ({
    timing: 'model', segments: [{ start: 0, end: 10, text: chunk.start ? 'closing' : 'opening' }],
  }) })
  const file = { realPath: '/work/a.wav' }, args = { target: file.realPath }
  let power = 'ac'
  const av = createAv({ media: lens, config: lens.config, platform: 'darwin', environment: { power: async () => power, online: async () => false } })
  await av.zoom(file, { kind: 'time', start: 0 }, args, {})
  power = 'battery'
  const paused = await av.find(file, 'closing', args, {})
  assert.match(paused.lines.join(' '), /10–30 秒/)
  assert.equal(paused.partial, true)
  power = 'ac'
  const found = await av.find(file, 'closing', args, {})
  assert.ok(found.ui.hits.items.some(hit => hit.text.includes('closing')))
})

test('更换引擎后重新转写失败保留原稿、字幕和搜索依据', async () => {
  const { lens } = fixture()
  let files
  lens.io.export = async (_, content) => { files = content; return {} }
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async () => ({ timing: 'model', segments: [{ start: 0, end: 10, text: 'closing' }] }) })
  let available = false
  lens.registerAsr({ id: 'parakeet', location: 'local', transcribe: async () => {
    if (!available) throw Error('不可用')
    return { timing: 'model', segments: [{ start: 0, end: 10, text: 'recovered' }] }
  } })
  const path = '/work/a.wav'
  await lens.transcribe({ path, engine: 'moss' })
  const original = files.srt
  for (const op of ['transcribe', 'overview']) {
    const result = await lens[op]({ path, engine: 'parakeet' })
    assert.equal(result.processingComplete, false)
    assert.equal(files.srt, original)
    assert.match(files.transcript, /closing/)
    assert.match(result.warnings.join(' '), /parakeet.*保留/)
    assert.ok((await lens.locate({ path, query: 'closing' })).windows.length)
  }
  available = true
  const retry = await lens.transcribe({ path, engine: 'parakeet' })
  assert.equal(retry.processingComplete, true)
  assert.match(files.srt, /recovered/)
  assert.doesNotMatch(retry.warnings.join(' '), /parakeet.*保留/)
})

for (const mode of ['空结果', '尾段缺失', '局部空结果', '空白文字']) test('更换引擎返回' + mode + '时保留落盘字幕、底稿和搜索依据', async () => {
  const { createIo } = await import('../lib/io.js')
  const { readFile } = await import('node:fs/promises')
  const { lens } = fixture()
  const io = createIo(resolveConfig({ cache: { dir: await tempDir('look-asr-retain-') } }))
  await io.initialize()
  lens.io.export = io.export
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async () => ({
    timing: 'model', segments: [{ start: 0, end: 10, text: 'closing' }],
  }) })
  let good = false
  lens.registerAsr({ id: 'parakeet', location: 'local', transcribe: async ({ chunk }) => ({
    timing: 'model', segments: good ? [{ start: 0, end: chunk.end - chunk.start, text: 'new speech' }]
      : mode === '空白文字' ? [{ start: 0, end: chunk.end - chunk.start, text: '  ' }]
      : mode === '尾段缺失' && !chunk.start ? [{ start: 0, end: 2, text: 'short' }] : [],
  }) })
  const path = '/work/a.wav'
  const { files } = await lens.transcribe({ path, engine: 'moss' })
  const original = await readFile(files.srt, 'utf8')
  assert.match(original, /closing/)
  const result = mode === '局部空结果' ? await lens.transcribe({ path, engine: 'parakeet', start: 0, end: 10 })
    : await lens.overview({ path, engine: 'parakeet', detail: 'text' })
  assert.equal(result.processingComplete, false)
  assert.equal(await readFile(files.srt, 'utf8'), original)
  assert.match(await readFile(files.transcript, 'utf8'), /closing/)
  assert.ok((await lens.locate({ path, query: 'closing' })).windows.length)
  assert.match(result.warnings.join(' '), /parakeet.*保留/)
  good = true
  assert.equal((await lens.transcribe({ path, engine: 'parakeet' })).processingComplete, true)
  assert.match(await readFile(files.srt, 'utf8'), /new speech/)
})
