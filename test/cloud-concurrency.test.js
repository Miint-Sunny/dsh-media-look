import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'

test('云端并发按配置运行，乱序结束仍按媒体时间保存', async () => {
  const config = resolveConfig({ asr: { openai: { chunkSeconds: 10, concurrency: 2 } } })
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 10000, maxBytes: 1000000 })
  const io = { withSource: async (_p, _s, fn) => fn({ path: '/work/a.wav', localPath: '/private/a.wav', sha256: 'x' }), withLock: async (_k, _s, fn) => fn(), probe: async () => ({ durationSec: 30, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }), silence: async () => [], withAudio: async (_p, _c, fn) => fn('/audio.wav'), export: async () => ({}) }
  const lens = new MediaLens({ config, cache, io })
  let active = 0, peak = 0, release, twoStarted = false
  const gate = new Promise(r => { release = r })
  lens.registerAsr({ id: 'openai', location: 'cloud', async transcribe({ chunk }) {
    active++; peak = Math.max(peak, active)
    if (chunk.index === 1) twoStarted = true
    if (chunk.index === 0) await gate
    active--
    return { timing: 'chunk', segments: [{ start: 0, end: 10, text: String(chunk.index) }] }
  } })
  const job = lens.transcribe({ path: '/work/a.wav', engine: 'openai' }, { cwd: '/work' })
  for (let turn = 0; turn < 100 && !twoStarted; turn++) await Promise.resolve()
  release()
  const result = await job
  assert.equal(twoStarted, true)
  assert.equal(peak, 2)
  assert.deepEqual(result.manifest.transcript.segments.map(s=>s.start), [0, 10, 20])
})
