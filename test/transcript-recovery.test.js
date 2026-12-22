import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { Cache } from '../lib/cache.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { MemoryStore } from './support/memory-store.js'
import { missingRanges } from '../lib/transcript.js'

function fixture(mode) {
  const calls = [], store = new MemoryStore()
  let complete = false
  const config = resolveConfig({ offlineOnly: true, audio: { coverageToleranceSeconds: 1 }, asr: { moss: { chunkSeconds: 60 } } })
  const cache = new Cache({ store, now: () => 0, ttlMs: 1e8, maxBytes: 1e8 })
  const io = {
    withSource: async (_path, _scope, work) => work({ path: '/synthetic.wav', localPath: '/synthetic.wav', sha256: 'synthetic', sizeBytes: 100 }),
    withLock: async (_key, signal, work) => work(signal),
    probe: async () => ({ durationSec: 60, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }),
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
