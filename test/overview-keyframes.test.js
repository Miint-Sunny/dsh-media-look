import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../lib/dsh-config.js'
import { MediaLens } from '../lib/service.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'
import { planFrames } from '../lib/frames.js'

/** 30 秒、30 fps 的视频，每 2 秒一个关键帧；记下简略概览向 io.frame 要了哪些时间、是否标成关键帧。 */
async function requestedFrames(overviewFrames) {
  const config = resolveConfig({ frames: { overviewFrames } })
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e9, maxBytes: 1e7 })
  const requested = []
  const io = {
    withSource: async (path, _scope, fn) => fn({ path, localPath: '/private/a', sha256: 'abc' }),
    withLock: async (_key, _scope, fn) => fn(),
    probe: async () => ({ durationSec: 30, hasAudio: true, hasVideo: true, audioStreams: [{ index: 0 }], videoStreams: [{ index: 1, fps: 30, durationSec: 30 }] }),
    silence: async () => [],
    withAudio: async (_path, _chunk, fn) => fn('/private/audio'),
    export: async () => ({}),
    scenes: async () => ({ scenes: [], keyframes: Array.from({ length: 15 }, (_, i) => i * 2), warnings: [] }),
    frame: async (_path, time, options) => { requested.push([time, options.keyframe]); return { base64: 'ZnJhbWU=', width: 320, height: 180, bytes: 5, hash: '0000000000000000', thumb: 'AAAA' } },
    grid: async () => ({ base64: 'Z3JpZA==', width: 960, height: 636, bytes: 4 }),
    saveImage: async () => '/cache/image.jpg',
  }
  const host = { assertAttach: async () => {}, attachImages: async () => [] }
  const lens = new MediaLens({ config, cache, io, host })
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async () => ({ timing: 'model', segments: [{ start: 0, end: 30, text: '对白' }] }) })
  await lens.overview({ path: '/work/a.mp4', detail: 'brief' }, { cwd: '/work' })
  return requested.sort((a, b) => a[0] - b[0])
}

test('概览默认把均匀帧挪到附近的关键帧上，取帧时标成关键帧；末帧不挪', async () => {
  // 没有切点时 9 帧全部均匀分布：0、3.746、7.492、11.237、14.983、18.729、22.475、26.221、29.966，中间 7 帧各自挪到中点之间最近的关键帧上。
  assert.deepEqual(await requestedFrames('keyframes'), [[0, true], [4, true], [8, true], [12, true], [14, true], [18, true], [22, true], [26, true], [29.966, false]])
})

test('overviewFrames 为 exact 时按计划时间取帧', async () => {
  const planned = planFrames(30, [], 9, 1 / 30).map(f => [f.time, false])
  assert.deepEqual(await requestedFrames('exact'), planned)
})

test('密集概览按 lookImages 分配宫格，放大上限独立，附件检查早于转写', async () => {
  const { createMcpHost } = await import('../lib/look/mcp-host.js')
  const { planMedia } = await import('../lib/plan.js')
  const config = resolveConfig({ look: { budget: { zoomImages: 2 } } })
  const plan = planMedia({ hasVideo: true, durationSec: 60 }, config, { detail: 'dense' })
  assert.deepEqual([plan.grids, plan.frames], [4, 36])
  const host = createMcpHost({ maxImages: 2, lookImages: 4 })
  await host.assertAttach({}, 4, 'overview')
  await assert.rejects(host.assertAttach({}, 3, 'zoom'), { code: 'too_large' })
  const lens = new MediaLens({ config, host: { assertAttach: async () => { throw Error('图片超限') } } })
  const events = []
  lens.withMedia = async (_, scope, run) => run({ metadata: { hasVideo: true, hasAudio: true, durationSec: 60 }, scope, manifest: { warnings: [] } })
  lens.transcribeState = async () => { events.push('转写'); return {} }
  await assert.rejects(lens.overview({ path: 'fixture', detail: 'dense' }), /图片超限/)
  assert.deepEqual(events, [])
})
