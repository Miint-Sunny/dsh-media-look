import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../lib/dsh-config.js'
import { MediaLens } from '../lib/service.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'
import { planFrames } from '../lib/frames.js'

/** 30 fps 的视频，每 2 秒一个关键帧；记下简略概览向 io.frame 要了哪些时间、是否标成关键帧，以及做了几次场景检测。 */
function fixture({ frames = {}, duration = 30, scenes, keyframesFail = () => false } = {}) {
  const config = resolveConfig({ frames })
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e9, maxBytes: 1e7 })
  const seen = { requested: [], detections: 0, lookups: [] }
  const every2 = Array.from({ length: duration / 2 }, (_, i) => i * 2)
  const io = {
    withSource: async (path, _scope, fn) => fn({ path, localPath: '/private/a', sha256: 'abc' }),
    withLock: async (_key, _scope, fn) => fn(),
    probe: async () => ({ durationSec: duration, hasAudio: true, hasVideo: true, audioStreams: [{ index: 0 }], videoStreams: [{ index: 1, fps: 30, durationSec: duration }] }),
    silence: async () => [],
    withAudio: async (_path, _chunk, fn) => fn('/private/audio'),
    export: async () => ({}),
    scenes: async () => { seen.detections++; return scenes?.() ?? { scenes: [], keyframes: every2, warnings: [] } },
    keyframes: async (_path, times, _signal, stream) => { seen.lookups.push({ times, stream }); return keyframesFail(seen.lookups.length) ? [] : times.map(time => Math.floor(time / 2) * 2) },
    frame: async (_path, time, options) => { seen.requested.push([time, options.keyframe]); return { base64: 'ZnJhbWU=', width: 320, height: 180, bytes: 5, hash: '0000000000000000', thumb: 'AAAA' } },
    grid: async () => ({ base64: 'Z3JpZA==', width: 960, height: 636, bytes: 4 }),
    saveImage: async () => '/cache/image.jpg',
  }
  const host = { assertAttach: async () => {}, attachImages: async () => [] }
  const lens = new MediaLens({ config, cache, io, host })
  lens.registerAsr({ id: 'moss', location: 'local', transcribe: async ({ chunk }) => ({ timing: 'model', segments: [{ start: 0, end: chunk.end - chunk.start, text: '对白' }] }) })
  return { seen, config, async look() {
    seen.requested = []
    const result = await lens.overview({ path: '/work/a.mp4', detail: 'brief' }, { cwd: '/work' })
    return { result, frames: seen.requested.sort((a, b) => a[0] - b[0]) }
  } }
}
const requestedFrames = async overviewFrames => (await fixture({ frames: { overviewFrames } }).look()).frames

test('概览默认把均匀帧挪到附近的关键帧上，取帧时标成关键帧；末帧不挪', async () => {
  // 没有切点时 9 帧全部均匀分布：0、3.746、7.492、11.237、14.983、18.729、22.475、26.221、29.966，中间 7 帧各自挪到中点之间最近的关键帧上。
  assert.deepEqual(await requestedFrames('keyframes'), [[0, true], [4, true], [8, true], [12, true], [14, true], [18, true], [22, true], [26, true], [29.966, false]])
})

test('overviewFrames 为 exact 时按计划时间取帧', async () => {
  const planned = planFrames(30, [], 9, 1 / 30).map(f => [f.time, false])
  assert.deepEqual(await requestedFrames('exact'), planned)
})

test('超过 frames.sceneMaxMinutes 的视频不检测场景切换，均匀帧仍挪到附近的关键帧上', async () => {
  const long = fixture({ duration: 7200 })
  const { frames, result } = await long.look()
  assert.equal(long.seen.detections, 0)
  // 每 899.996 秒一帧，挪到它之前最近的关键帧；末帧不挪。
  assert.deepEqual(frames, [[0, true], [898, true], [1798, true], [2698, true], [3598, true], [4498, true], [5398, true], [6298, true], [7199.966, false]])
  assert.deepEqual(long.seen.lookups.map(call => [call.times.length, call.stream]), [[9, 1]])
  assert.ok(!result.warnings.some(line => line.includes('场景切换')))
  await long.look()
  assert.equal(long.seen.lookups.length, 1, '再次查看沿用查到的关键帧')

  const limit = fixture({ duration: 1800 })
  await limit.look()
  assert.equal(limit.seen.detections, 1, '正好 30 分钟仍检测')
  const never = fixture({ frames: { sceneMaxMinutes: 0 } })
  await never.look()
  assert.equal(never.seen.detections, 0)
})

test('一时查不到关键帧时按计划时间取帧，下次再查', async () => {
  const video = fixture({ duration: 7200, keyframesFail: count => count === 1 })
  assert.ok((await video.look()).frames.every(([, keyframe]) => !keyframe))
  assert.ok((await video.look()).frames.some(([, keyframe]) => keyframe))
  await video.look()
  assert.equal(video.seen.lookups.length, 2)
})

test('以前检测过的长视频沿用已有的场景结果', async () => {
  const video = fixture({ duration: 7200, frames: { sceneMaxMinutes: 1000 }, scenes: () => ({ scenes: [{ time: 100, score: 50, keyframe: true }], keyframes: [0, 100, 7000], warnings: [] }) })
  await video.look()
  video.config.frames.sceneMaxMinutes = 30
  const { frames } = await video.look()
  assert.equal(video.seen.detections, 1)
  assert.deepEqual(frames, [], '帧图也沿用，不重新抽取')
})

test('场景检测超时后，同一文件不再重试，调大时限后重新检测', async () => {
  const warning = '场景切换检测失败，改用均匀抽帧：超过 120 秒未完成'
  let timedOut = true
  const video = fixture({ scenes: () => timedOut ? { scenes: [], keyframes: [], warnings: [warning], timedOut } : undefined })
  const { frames, result } = await video.look()
  assert.ok(result.warnings.includes(warning))
  assert.ok(frames.slice(0, -1).every(([, keyframe]) => keyframe), '没有场景结果时单独查附近的关键帧')
  const again = await video.look()
  assert.equal(video.seen.detections, 1)
  assert.ok(again.result.warnings.includes(warning))
  assert.ok(!('timedOut' in again.result))
  timedOut = false
  video.config.frames.sceneTimeoutSeconds = 600
  const retried = await video.look()
  assert.equal(video.seen.detections, 2)
  assert.ok(!retried.result.warnings.includes(warning))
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
