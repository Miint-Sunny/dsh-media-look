import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectScenes, keyframesBefore } from '../lib/frames.js'
import { probeMedia } from '../lib/probe.js'
import { runProcess } from '../lib/process.js'

const ffmpeg = '/opt/homebrew/bin/ffmpeg'
const run = (command, args, options) => runProcess(command, args, { maxBytes: 1e7, killGraceMs: 100, timeoutMs: 30000, ...options })
const config = sceneFrames => ({ ffmpegPath: ffmpeg, frames: { sceneThreshold: 10, sceneTimeoutSeconds: 30, sceneFrames } })

test('场景检测用真 ffmpeg 找到镜头切换和关键帧：只解码关键帧和逐帧解码结果相同', { skip: !existsSync(ffmpeg) }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'look-scenes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = join(dir, 'cut.mp4')
  // 两段画面各 3 秒，x264 默认参数在镜头切换处放关键帧。
  execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=3', '-f', 'lavfi', '-i', 'smptehdbars=size=320x180:rate=25:duration=3',
    '-filter_complex', '[0][1]concat=n=2:v=1:a=0,format=yuv420p[v]', '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', video])
  for (const sceneFrames of ['keyframes', 'all']) {
    const result = await detectScenes(video, { run, config: config(sceneFrames) })
    assert.deepEqual(result.warnings, [], sceneFrames)
    assert.deepEqual(result.scenes.map(scene => [scene.time, scene.keyframe]), [[3, true]], sceneFrames)
    assert.deepEqual(result.keyframes, [0, 3], sceneFrames)
  }
})

test('每帧都是关键帧的视频（MJPEG），记下的关键帧至少相隔半秒', { skip: !existsSync(ffmpeg) }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'look-scenes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = join(dir, 'intra.avi')
  execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=3', '-c:v', 'mjpeg', video])
  const { keyframes, warnings } = await detectScenes(video, { run, config: config('keyframes') })
  assert.deepEqual(warnings, [])
  assert.equal(keyframes[0], 0)
  assert.ok(keyframes.length >= 5 && keyframes.length <= 6, String(keyframes))
  for (const [i, time] of keyframes.entries()) if (i) assert.ok(time - keyframes[i - 1] >= 0.5, String(keyframes))
})

test('用真 ffprobe 查计划时间之前的关键帧，文件的起始时间不为 0 时换算成取帧时间', { skip: !existsSync(ffmpeg) }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'look-scenes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=9', '-c:v', 'libx264', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0', '-bf', '0']
  const mp4 = join(dir, 'a.mp4'), later = ['later.mp4', 'later.mkv'].map(name => join(dir, name)), ts = join(dir, 'a.ts')
  execFileSync(ffmpeg, [...source, mp4])
  for (const file of [...later, ts]) execFileSync(ffmpeg, [...source, '-output_ts_offset', '100', file])
  const deps = { run, config: { ffprobePath: ffmpeg.replace(/ffmpeg$/, 'ffprobe') } }
  assert.deepEqual(await keyframesBefore(mp4, [0, 3, 5.5, 8.96], deps), [0, 2, 4, 8])
  for (const file of later) {
    const { startSec } = await probeMedia(file, deps)
    assert.equal(startSec, 100)
    assert.deepEqual(await keyframesBefore(file, [0, 3, 5.5, 8.96], { ...deps, startSec }), [0, 2, 4, 8], file)
  }
  // 传输流没有索引，ffprobe 定位不准，可能只查到开头；查到的时间仍要换算正确。
  const { startSec } = await probeMedia(ts, deps)
  const found = await keyframesBefore(ts, [0, 3], { ...deps, startSec })
  assert.equal(found[0], 0)
  assert.ok(found.every(time => time <= 3 && time % 2 === 0), String(found))
  assert.deepEqual(await keyframesBefore(join(dir, 'missing.mp4'), [0], deps), [])
})

test('场景检测超时单独标出，其他失败不标', async () => {
  const fail = error => detectScenes('/private/a.mp4', { run: async () => { throw Object.assign(Error('失败'), error) }, config: config('keyframes') })
  const slow = await fail({ interruption: 'timeout' })
  assert.equal(slow.timedOut, true)
  assert.match(slow.warnings[0], /^场景切换检测失败.*超过 30 秒未完成.*sceneTimeoutSeconds/)
  assert.equal((await fail({ code: 'PROCESS_FAILED' })).timedOut, undefined)
})
