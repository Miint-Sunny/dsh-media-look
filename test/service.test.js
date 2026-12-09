import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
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
