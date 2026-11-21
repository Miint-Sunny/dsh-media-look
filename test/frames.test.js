import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectScenes, planFrames, frameSeekTimes } from '../lib/frames.js'
import { createIo } from '../lib/io.js'
import { resolveConfig } from '../lib/dsh-config.js'

test('scdet 不可用或超时的均匀退回必须带警告', async () => {
  for (const message of ['No such filter: scdet', '媒体处理超时']) {
    const result = await detectScenes('/private/media', { run: async () => { throw Error(message) }, config: { ffmpegPath: '/ffmpeg', frames: { sceneThreshold: 10, sceneTimeoutSeconds: 10 } } })
    assert.deepEqual(result.scenes, [])
    assert.match(result.warnings.join(''), /均匀/)
    assert.match(result.warnings.join(''), new RegExp(message))
  }
})

test('抽帧名额至少三分之二均匀铺满且首尾必留', () => {
  const frames = planFrames(100, [{ time: 25, score: 20 }, { time: 75, score: 30 }], 9)
  assert.equal(frames.length, 9)
  assert.equal(frames[0].time, 0)
  assert.equal(frames.at(-1).time, 99.999)
  assert.ok(frames.filter(f => f.source === 'uniform').length >= 6)
  assert.deepEqual(planFrames(null, [], 9), [{ time: 0, source: 'uniform' }])
})

test('场景切点不够时，剩下的名额也均匀分布，不挤在开头', () => {
  const gaps = frames => frames.slice(1).map((f, i) => f.time - frames[i].time)
  // 10 分钟、36 帧、没有切点：36 帧全部均匀分布，间隔 599.967 / 35 ≈ 17.14 秒，前 100 秒只有 6 帧。
  const none = planFrames(600, [], 36, 1 / 30)
  assert.equal(none.length, 36)
  assert.equal(none.filter(f => f.time < 100).length, 6)
  assert.ok(Math.max(...gaps(none)) < 17.15)
  // 两个切点各占一帧，其余 34 帧均匀分布，切点只会把间隔分得更小。
  const two = planFrames(600, [{ time: 100.5, score: 30 }, { time: 300.5, score: 20 }], 36, 1 / 30)
  assert.equal(two.length, 36)
  assert.equal(two.filter(f => f.source === 'scene').length, 2)
  assert.ok(Math.max(...gaps(two)) < 599.967 / 33 + 0.001)
})

test('给了关键帧时，均匀帧挪到它和相邻帧中点之间最近的关键帧上；首尾和场景切点不挪', () => {
  const everyTwoSeconds = Array.from({ length: 30 }, (_, i) => i * 2)
  // 计划时间 0、19.987、39.973、45.1（切点）、59.96；19.987 和 39.973 的中点之间有关键帧 20、40。
  assert.deepEqual(planFrames(60, [{ time: 45.1, score: 30 }], 5, 0.04, everyTwoSeconds), [
    { time: 0, source: 'uniform', keyframe: true }, { time: 20, source: 'uniform', keyframe: true }, { time: 40, source: 'uniform', keyframe: true },
    { time: 45.1, source: 'scene' }, { time: 59.96, source: 'uniform' },
  ])
  // 中点之间没有关键帧的帧留在原处。
  assert.deepEqual(planFrames(60, [], 4, 0.04, [0, 50]).map(f => [f.time, f.keyframe ?? false]), [[0, true], [19.987, false], [39.973, false], [59.96, false]])
})

test('关键帧上的取帧时间向上取整到毫秒，不早于关键帧', () => {
  // 30 fps、每 250 帧一个关键帧：8.333333 四舍五入成 8.333 会早于关键帧，ffmpeg 就要从 0 秒的关键帧解码起。
  const frames = planFrames(30, [{ time: 8.333333, score: 20, keyframe: true }], 4, 1 / 30, [0, 8.333333, 16.666667, 25])
  assert.deepEqual(frames.map(f => [f.time, f.keyframe ?? false]), [[0, true], [8.334, true], [16.667, true], [29.966, false]])
  // 浮点误差不会让正好落在毫秒上的关键帧多进一毫秒。
  assert.equal(planFrames(1, [], 3, 0.04, [0, 0.1 * 3]).find(f => f.keyframe && f.time > 0)?.time, 0.3)
})

test('末帧时间向下取整到毫秒，不落在最后一帧之后', () => {
  // 30 fps、180 秒：最后一帧在 179.9667 秒，四舍五入成 179.967 就在它之后，ffmpeg 要解码到文件末尾才报错。
  assert.equal(planFrames(180, [], 3, 1 / 30).at(-1).time, 179.966)
  assert.equal(planFrames(180, [], 3, 1 / 30, [0, 175]).at(-1).time, 179.966)
})

test('取帧时间先按原值，越过最后一帧时按毫秒和画面间隔回退', () => {
  assert.deepEqual(frameSeekTimes(5.417, 1 / 12), [5.417, 5.415, 5.417 - 1 / 12])
  assert.deepEqual(frameSeekTimes(5.417, 0.1), [5.417, 5.415, 5.317])
  assert.deepEqual(frameSeekTimes(0.001, 0.1), [0.001, 0])
  assert.deepEqual(frameSeekTimes(0, 0.1), [0])
})

async function seeksUntilFailure(t, error) {
  const dir = await mkdtemp(join(tmpdir(), 'media-look-frame-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const seeks = []
  const run = async (_command, args) => { seeks.push(args[args.indexOf('-ss') + 1]); throw error }
  const io = createIo(resolveConfig({ cache: { dir } }), { run, env: {} })
  await assert.rejects(io.frame('/media/clip.mp4', 5.417, { maxEdge: 64, region: null, videoStream: 0, frameStepSeconds: 1 / 12 }), error)
  return seeks
}

test('ffmpeg 取帧失败时依次改用更早的候选时间，全部失败才报错', async t => {
  const seeks = await seeksUntilFailure(t, Object.assign(Error('媒体程序失败（退出码 234，信号 无）'), { code: 'PROCESS_FAILED' }))
  assert.deepEqual(seeks, ['5.417', '5.415', '5.334'])
})

test('取在关键帧上时单线程解码，其余用默认线程数', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-look-frame-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const launched = []
  const run = async (_command, args) => { launched.push(args); throw Object.assign(Error('媒体处理被中断'), { code: 'PROCESS_INTERRUPTED', interruption: 'cancelled' }) }
  const io = createIo(resolveConfig({ cache: { dir } }), { run, env: {} })
  for (const keyframe of [true, false]) await assert.rejects(io.frame('/media/clip.mp4', 8.334, { maxEdge: 64, region: null, videoStream: 0, frameStepSeconds: 1 / 30, keyframe }))
  // -threads 是解码器的选项，要在 -i 之前。
  assert.deepEqual(launched[0].slice(launched[0].indexOf('-threads'), launched[0].indexOf('-i') + 1), ['-threads', '1', '-ss', '8.334', '-i'])
  assert.equal(launched[1].includes('-threads'), false)
})

test('取帧超时、取消或输出超限时直接报错，不换时间重试', async t => {
  for (const interruption of ['timeout', 'cancelled', 'output_limit']) {
    const seeks = await seeksUntilFailure(t, Object.assign(Error('媒体处理被中断'), { code: 'PROCESS_INTERRUPTED', interruption }))
    assert.deepEqual(seeks, ['5.417'], interruption)
  }
})
