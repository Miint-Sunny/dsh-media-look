import test from 'node:test'
import assert from 'node:assert/strict'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createAv } from '../../lib/look/av.js'
import { MediaLens } from '../../lib/service.js'
import { Cache } from '../../lib/cache.js'
import { MemoryStore } from '../../test/support/memory-store.js'

function fixture({ duration = 60, partial = false, silent = false } = {}) {
  const config = createConfig(Schema).resolveConfig({ offlineOnly: true, audio: { coverageToleranceSeconds: 0 }, asr: { moss: { chunkSeconds: 60 } } })
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e8, maxBytes: 1e8 })
  const io = {
    withSource: async (_path, _scope, work) => work({ path: '/synthetic.wav', localPath: '/synthetic.wav', sha256: 'synthetic', sizeBytes: 100 }),
    withLock: async (_key, signal, work) => work(signal),
    probe: async () => ({ durationSec: duration, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }),
    silence: async () => silent ? [{ start: 0, end: duration }] : [],
    withAudio: async (_path, _chunk, work) => work('/synthetic.wav'), export: async () => ({}),
  }
  const media = new MediaLens({ config, cache, io })
  let calls = 0
  media.registerAsr({ id: 'moss', location: 'local', async transcribe({ chunk }) {
    calls++
    return { timing: 'model', segments: partial && chunk.start === 0 ? [{ start: 0, end: 20, text: 'generated opening' }] : [] }
  } })
  const av = createAv({ media, config, environment: { power: async () => 'ac', online: async () => { throw Error('No network in this fixture') } } })
  const file = { realPath: '/synthetic.wav', size: 100 }
  return { calls: () => calls, look: () => av.look(file, { target: file.realPath }, {}), zoom: (start, end) => av.zoom(file, { kind: 'time', start, end }, { target: file.realPath }, {}) }
}

test('持续空转写时概览和局部查看均显示未覆盖秒数；同一时段只重新识别一次，之后不再建议补跑', async () => {
  const f = fixture()
  const overview = await f.look()
  assert.deepEqual(overview.ui.coverage, { unit: 'second', done: 0, total: 60 })
  assert.match(overview.lines.join('\n'), /未转写.*0–60 秒/)
  assert.ok(overview.next.every(call => !call.includes('继续转写')))
  const zoom = await f.zoom(20, 40)
  assert.equal(f.calls(), 2, '第二次调用重新识别一次仍为空的时段')
  assert.deepEqual(zoom.ui.coverage, { unit: 'second', done: 0, total: 20 })
  assert.equal(zoom.ui.read.find(row => row.stage === 'transcript').state, 'partial')
  assert.match(zoom.lines.join('\n'), /未转写.*20–40 秒/)
  assert.match(zoom.lines.join('\n'), /已重新识别一次/)
  assert.doesNotMatch(zoom.lines.join('\n'), /文字由/)
  assert.ok(zoom.next.every(call => !call.includes('继续转写')))
  await f.zoom(20, 40)
  assert.equal(f.calls(), 2, '已重新识别过的时段不再自动识别')
})

test('局部窗口只统计窗口内的成功音轨，尾部缺口持续存在时不计入覆盖', async () => {
  const f = fixture({ partial: true })
  const overview = await f.look()
  assert.deepEqual(overview.ui.coverage, { unit: 'second', done: 20, total: 60 })
  const zoom = await f.zoom(10, 30)
  assert.deepEqual(zoom.ui.coverage, { unit: 'second', done: 10, total: 20 })
  assert.match(zoom.lines.join('\n'), /未转写.*20–30 秒/)
  assert.match(zoom.material.join('\n'), /generated opening/)
})

for (const duration of [60, 0.2]) test(`${duration}秒静音保留完整覆盖，不要求识别文字`, async () => {
  const f = fixture({ duration, silent: true })
  const result = await f.look()
  assert.deepEqual(result.ui.coverage, { unit: 'second', done: duration, total: duration })
  assert.equal(result.ui.read.find(row => row.stage === 'transcript').state, 'ok')
  assert.doesNotMatch(result.lines.join('\n'), /未转写的音轨/)
  assert.equal(f.calls(), 0)
})

test('不足默认补跑最小间隔的空转写仍显示实际缺失时长', async () => {
  const f = fixture({ duration: 0.2 })
  await f.look()
  const result = await f.zoom(0, 0.2)
  assert.deepEqual(result.ui.coverage, { unit: 'second', done: 0, total: 0.2 })
  assert.match(result.lines.join('\n'), /未转写.*0–0\.2 秒/)
  assert.ok(result.next.every(call => !call.includes('继续转写')))
})
