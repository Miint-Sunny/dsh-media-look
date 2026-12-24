import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'

/** media look 用到的四个钩子：调用方给的目录、软偏好的引擎、单次调用的降级顺序、转写进度。 */
function fixture({ duration = 60, raw = {} } = {}) {
  const config = resolveConfig(raw)
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e9, maxBytes: 1e8 })
  const seen = { roots: [] }
  const io = {
    withSource: async (path, scope, fn) => { seen.roots.push(scope.allowedRoots); return fn({ path, localPath: '/private/a.wav', sha256: path, sizeBytes: 100 }) },
    withLock: async (_k, _s, fn) => fn(),
    probe: async () => ({ durationSec: duration, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }),
    silence: async () => [],
    withAudio: async (_p, _chunk, fn) => fn('/private/audio.wav'),
    export: async () => ({}),
  }
  return { lens: new MediaLens({ config, cache, io }), seen }
}

const engine = (id, runs = [], fail = false) => ({
  id, location: 'local',
  transcribe: async ({ chunk }) => {
    runs.push(chunk.start)
    if (fail) throw Error(`${id} 坏了`)
    return { timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text: `${id}@${chunk.start}` }] }
  },
})

test('调用方给的目录也算允许目录', async () => {
  const { lens, seen } = fixture()
  lens.registerAsr(engine('moss'))
  await lens.transcribe({ path: '/x/a.wav' }, { allowedRoots: ['/x'] })
  assert.ok(seen.roots[0].includes('/x'))
})

test('没有旧转写时按 prefer 选引擎', async () => {
  const { lens } = fixture()
  const moss = [], parakeet = []
  lens.registerAsr(engine('moss', moss))
  lens.registerAsr(engine('parakeet', parakeet))
  const result = await lens.transcribe({ path: '/a.wav', prefer: 'parakeet' }, {})
  assert.equal(result.manifest.transcript.engine, 'parakeet')
  assert.equal(moss.length, 0)
  assert.ok(parakeet.length > 0)
})

test('续转写时保留已完成区间，只用本次 prefer 指定的引擎补齐缺失区间', async () => {
  const { lens } = fixture()
  const moss = [], parakeet = []
  lens.registerAsr(engine('moss', moss))
  lens.registerAsr(engine('parakeet', parakeet))
  await lens.transcribe({ path: '/a.wav', end: 30 }, {})
  assert.deepEqual(moss, [0])
  const result = await lens.transcribe({ path: '/a.wav', prefer: 'parakeet' }, {})
  assert.deepEqual(moss, [0])
  assert.deepEqual(parakeet, [30])
  assert.equal(result.manifest.transcript.engine, 'moss')
  assert.deepEqual(result.manifest.transcript.chunks.map(c => [c.start, c.end, c.engine]), [
    [0, 30, 'moss'], [30, 60, 'parakeet'],
  ])
  assert.deepEqual(result.manifest.transcript.segments.map(s => s.text), ['moss@0', 'parakeet@30'])
})

test('fallback 只在这次调用里生效', async () => {
  const { lens } = fixture()
  lens.registerAsr(engine('moss', [], true))
  lens.registerAsr(engine('parakeet'))
  const saved = await lens.transcribe({ path: '/a.wav', fallback: ['parakeet'] }, {})
  // 分段长度取整条引擎链里最短的（Parakeet 30 秒），所以 60 秒切成两段。
  assert.ok(saved.manifest.transcript.chunks.every(chunk => chunk.status === 'ok' && chunk.engine === 'parakeet'))
  const plain = await lens.transcribe({ path: '/b.wav' }, {})
  assert.ok(plain.manifest.transcript.chunks.every(chunk => chunk.status === 'failed'))
})

test('转写按段报告进度', async () => {
  const { lens } = fixture({ duration: 1500 })
  lens.registerAsr(engine('moss'))
  const events = []
  await lens.transcribe({ path: '/long.wav' }, { progress: event => events.push(event) })
  const transcribe = events.filter(event => event.stage === 'transcribe')
  assert.deepEqual(transcribe.at(0), { stage: 'transcribe', done: 0, total: 3 })
  assert.deepEqual(transcribe.at(-1), { stage: 'transcribe', done: 3, total: 3 })
  assert.ok(transcribe.some(event => event.done === 1))
})

test('overview 带 transcribe: false 时不转写', async () => {
  const { lens } = fixture()
  const runs = []
  lens.registerAsr(engine('moss', runs))
  await lens.overview({ path: '/a.wav', detail: 'brief', transcribe: false }, {})
  assert.deepEqual(runs, [])
})
