import test from 'node:test'
import assert from 'node:assert/strict'
import { createOpenai } from '../lib/asr/openai.js'
import { CloudBudget, createCloudClient } from '../lib/cloud.js'
import { MediaLens } from '../lib/service.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'

test('云端并发按配置运行，乱序结束仍按媒体时间保存', async () => {
  const config = resolveConfig({ asr: { openai: { chunkSeconds: 10, concurrency: 2 } } })
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 10000, maxBytes: 1000000 })
  const io = { withSource: async (_p, _s, fn) => fn({ path: '/work/a.wav', localPath: '/private/a.wav', sha256: 'x' }), withLock: async (_k, _s, fn) => fn(), probe: async () => ({ durationSec: 40, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }), silence: async () => [], withAudio: async (_p, _c, fn) => fn('/audio.wav'), export: async () => ({}) }
  const lens = new MediaLens({ config, cache, io })
  let active = 0, peak = 0, release, twoStarted = false
  const gate = new Promise(r => { release = r })
  lens.registerAsr({ id: 'openai', location: 'cloud', async transcribe({ chunk }) {
    active++; peak = Math.max(peak, active)
    // 第一段单独提交。之后第二段等第三段开始后才完成。
    if (chunk.index === 2) twoStarted = true
    if (chunk.index === 1) await gate
    active--
    return { timing: 'chunk', segments: [{ start: 0, end: 10, text: String(chunk.index) }] }
  } })
  const job = lens.transcribe({ path: '/work/a.wav', engine: 'openai' }, { cwd: '/work' })
  for (let turn = 0; turn < 1000 && !twoStarted; turn++) await Promise.resolve()
  release()
  const result = await job
  assert.equal(twoStarted, true)
  assert.equal(peak, 2)
  assert.deepEqual(result.manifest.transcript.segments.map(s=>s.start), [0, 10, 20, 30])
})

/** 100 秒音频，每段 10 秒；记下每个引擎的调用和同时运行的最大段数。fails(id, chunk) 为真时这一段失败。 */
function chunked({ config: raw = {}, fails = () => false, speed } = {}) {
  const config = resolveConfig({ audio: { cutSearchSeconds: 0 }, ...raw, asr: { moss: { chunkSeconds: 10 }, mimo: { chunkSeconds: 10 }, openai: { chunkSeconds: 10 }, ...raw.asr } })
  const io = { withSource: async (path, _scope, work) => work({ path, localPath: path, sha256: 'x' }), withLock: async (_key, _signal, work) => work(), probe: async () => ({ durationSec: 100, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }), silence: async () => [], withAudio: async (_path, _chunk, work) => work('/a.wav'), export: async () => ({}) }
  const lens = new MediaLens({ config, io, speed, cache: new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e9, maxBytes: 1e9 }) })
  const seen = {}
  for (const [id, location] of [['moss', 'local'], ['mimo', 'cloud'], ['openai', 'cloud']]) {
    const row = seen[id] = { now: 0, peak: 0, starts: [] }
    lens.registerAsr({ id, location, async transcribe({ chunk }) {
      row.starts.push(chunk.start)
      row.peak = Math.max(row.peak, ++row.now)
      await new Promise(done => setTimeout(done, 5))
      row.atFirst ??= row.starts.length
      row.now--
      if (fails(id, chunk)) throw Error(id + ' 失败')
      return { timing: 'chunk', segments: [{ start: 0, end: 10, text: `${id}${chunk.start}` }] }
    } })
  }
  return { lens, seen, run: args => lens.transcribe({ path: '/a.wav', ...args }) }
}

test('有本机备用引擎时，云端仍按自己的并发数同时转写，默认同时三段', async () => {
  const { seen, run } = chunked()
  const result = await run({ prefer: 'mimo', fallback: ['moss'] })
  assert.equal(seen.mimo.peak, 3)
  assert.equal(seen.mimo.atFirst, 1, '第一段成功以后才同时提交几段')
  assert.deepEqual(seen.moss.starts, [])
  assert.deepEqual(result.manifest.transcript.segments.map(s => s.start), [0, 10, 20, 30, 40, 50, 60, 70, 80, 90])
  const wide = chunked({ config: { asr: { mimo: { chunkSeconds: 10, concurrency: 5 } } } })
  await wide.run({ prefer: 'mimo', fallback: ['moss'] })
  assert.equal(wide.seen.mimo.peak, 5)
})

test('云端中途失败而改用本机的几段排队进行，本机引擎同时只运行一段', async () => {
  const { seen, run } = chunked({ fails: (id, chunk) => id === 'mimo' && chunk.start })
  const result = await run({ prefer: 'mimo', fallback: ['moss'] })
  assert.equal(seen.mimo.peak, 3)
  assert.equal(seen.moss.peak, 1)
  assert.equal(result.processingComplete, true)
  assert.deepEqual(result.manifest.transcript.chunks.map(chunk => chunk.engine), ['mimo', ...Array(9).fill('moss')])
})

test('云端从第一段起就失败时，不同时提交后面的分段', async () => {
  const { seen, run } = chunked({ fails: id => id === 'mimo' })
  const result = await run({ prefer: 'mimo', fallback: ['moss'] })
  assert.equal(seen.mimo.peak, 1)
  assert.equal(result.processingComplete, true)
})

test('云端拒绝密钥后不再提交其余分段，有备用引擎时由它完成；服务暂时出错时仍逐段重试', async () => {
  for (const [status, fallback, sent, engine] of [[401, [], 1], [403, [], 1], [401, ['moss'], 1, 'moss'], [500, [], 10]]) {
    const { lens, seen, run } = chunked()
    const { config } = lens, budget = new CloudBudget({ config: config.cloud, store: new MemoryStore(), withLock: async (_key, _signal, work) => work(), now: () => 0 })
    let requests = 0
    lens.asr.delete('openai')
    lens.registerAsr(createOpenai(createCloudClient({ config, budget, readAudio: async () => Buffer.alloc(8),
      resolveKey: async () => ({ name: 'OPENAI_API_KEY', value: 'fixture', missing: '' }), fetch: async () => { requests++; return new Response(null, { status }) } })))
    const { transcript } = (await run({ engine: 'openai', fallback })).manifest
    assert.equal(requests, sent, `HTTP ${status}`)
    assert.equal((await budget.usage(1))[0].minutes.toFixed(3), (sent * 10 / 60).toFixed(3), '只记实际提交的一段')
    assert.deepEqual([...new Set(transcript.chunks.map(chunk => chunk.engine ?? chunk.status))], [engine ?? 'failed'])
    assert.deepEqual(seen.moss.starts.length, engine ? 10 : 0)
    if (!engine) assert.deepEqual([...new Set(transcript.chunks.map(chunk => chunk.error))].length, 1, '各段的失败原因相同')
  }
})

test('改用另一个云端引擎时，不超过那个引擎自己的并发数', async () => {
  const { seen, run } = chunked({ config: { asr: { mimo: { chunkSeconds: 10, concurrency: 4 }, openai: { chunkSeconds: 10, concurrency: 2 } } }, fails: (id, chunk) => id === 'mimo' && chunk.start })
  await run({ prefer: 'mimo', fallback: ['openai'] })
  assert.equal(seen.mimo.peak, 4)
  assert.equal(seen.openai.peak, 2)
})

test('本机首段测出过慢后，剩余分段按云端的并发数转写；云端中途未完成时只说明一次', async () => {
  const slow = { estimate: async () => ({ seconds: 1e6, notes: [] }), record: async () => {} }
  const measured = chunked({ speed: slow })
  const result = await measured.run({ prefer: 'moss', fallback: ['mimo'], adaptiveCloud: 'mimo' })
  assert.deepEqual(measured.seen.moss.starts, [0])
  assert.equal(measured.seen.mimo.peak, 3)
  assert.equal(result.processingComplete, true)

  const broken = chunked({ speed: slow, fails: (id, chunk) => id === 'mimo' && chunk.start >= 20 })
  const fallen = await broken.run({ prefer: 'mimo', fallback: ['moss'], adaptiveCloud: 'mimo' })
  assert.equal(broken.seen.moss.peak, 1)
  assert.equal(fallen.asrRouteNotes.filter(note => note.includes('剩余音频优先使用本机')).length, 1)
  assert.ok(broken.seen.mimo.starts.every(start => start < 60), '失败以后不再向云端提交后面的分段：' + broken.seen.mimo.starts)
  assert.equal(fallen.processingComplete, true)
})
