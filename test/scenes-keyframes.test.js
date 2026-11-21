import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectScenes } from '../lib/frames.js'
import { runProcess } from '../lib/process.js'

const ffmpeg = '/opt/homebrew/bin/ffmpeg'
const run = (command, args, options) => runProcess(command, args, { maxBytes: 1e7, killGraceMs: 100, ...options })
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
