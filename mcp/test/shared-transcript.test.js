/** 同一个视频先只下载音频、再下载画面时共用转写。音频和视频都用 ffmpeg 真实封装，只有 yt-dlp 和语音引擎由替身代替。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { downloadCacheFixture } from './fixtures/download-cache.js'

const options = { timeout: 60000, skip: !existsSync('/opt/homebrew/bin/ffmpeg') }
const url = 'https://www.bilibili.com/video/BVsynthetic/?p=1'
const text = result => [...result.lines, ...(result.material ?? [])].join('\n')

/** 云端引擎的替身，记下收到的音频。answer 决定每次提交返回什么，抛错表示这次提交失败。 */
async function fixture(t, { answer = () => '会议定在周五', ...rest } = {}) {
  const f = await downloadCacheFixture(t, { online: true, videoAudio: 'same', config: { router: { runLocation: 'cloud' }, fallback: [] }, ...rest })
  const sent = []
  f.media.registerAsr({ id: 'gemini', location: 'cloud', async transcribe({ audioPath, chunk, account, signal }) {
    const submission = { start: chunk.start, end: chunk.end, bytes: (await readFile(audioPath)).length }
    sent.push(submission)
    const cancelled = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    cancelled.catch(() => {})
    const said = await Promise.race([answer(submission, sent.length), cancelled])
    account({ engine: 'gemini', destination: 'cloud.example', estimatedCostYuan: 0.01, audioMinutes: (chunk.end - chunk.start) / 60, start: chunk.start, end: chunk.end })
    return { timing: 'model', destination: 'cloud.example', segments: [{ start: 0, end: chunk.end - chunk.start, text: said }] }
  } })
  const look = (images, args = {}) => f.service.look({ target: url, ...args }, { images })
  const hits = async (query, images = true) => (await f.service.find({ target: url, query }, { images })).ui?.hits?.total ?? 0
  return { ...f, sent, look, hits }
}

test('先用纯文字模型查看，再换成支持图片的模型：相同的音轨只上传一次，额度用完后切换前后都能查到', options, async t => {
  const f = await fixture(t, { answer: (_part, count) => { if (count > 1) throw Error('已达到每日云端分钟数上限'); return '会议定在周五' } })
  const heard = await f.look(false)
  assert.match(text(heard), /会议定在周五/)
  assert.equal(await f.hits('周五', false), 1)

  const seen = await f.look(true)
  assert.ok(seen.images.length, '取到画面')
  assert.match(text(seen), /会议定在周五/)
  assert.match(text(seen), /本次复用已有转写/)
  assert.doesNotMatch(text(seen), /上传|上限/)
  assert.equal(await f.hits('周五'), 1)

  assert.match(text(await f.look(false)), /会议定在周五/)
  assert.equal(await f.hits('周五', false), 1)
  assert.equal(f.sent.length, 1)
  const files = (await f.downloads.read()).records.map(record => record.path.split('.').at(-1))
  assert.deepEqual(files, ['m4a', 'mp4'], '两种模型各下载了一份')
})

test('第一次转写还没有完成就换成支持图片的模型：先返回画面，不重复上传，完成后得到文字', options, async t => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers()
  const f = await fixture(t, { answer: async () => { started.resolve(); await gate.promise; return '会议定在周五' } })
  const first = f.look(false)
  await started.promise
  const early = await f.look(true)
  assert.ok(early.images.length)
  assert.match(text(early), /另一次调用正在转写此文件/)
  gate.resolve()
  assert.match(text(await first), /会议定在周五/)
  assert.match(text(await f.look(true)), /会议定在周五/)
  assert.equal(f.sent.length, 1)
})

test('只下载的音频已经到期删除，转写仍在缓存中时，换模型后同样沿用', options, async t => {
  // YouTube 的音频是 WebM 里的 Opus，合并进视频后封装改为 MP4。
  const f = await fixture(t, { opus: true })
  await f.look(false)
  const [record] = (await f.downloads.read()).records
  assert.match(record.path, /\.webm$/)
  f.setNow(record.expiresAt + 1)
  await f.downloads.cleanup()
  assert.equal(existsSync(record.path), false)
  assert.match(text(await f.look(true)), /会议定在周五/)
  assert.equal(f.sent.length, 1)
})

test('第一次只转写了一部分：换模型后只上传缺少的一段', options, async t => {
  let limited = true
  const f = await fixture(t, { seconds: 6, answer: part => { if (limited && part.start > 0) throw Error('已达到每日云端分钟数上限'); return part.start ? '场地选在河边' : '预算推迟到下月' },
    config: { router: { runLocation: 'cloud' }, fallback: [], audio: { cutSearchSeconds: 0 }, asr: { gemini: { chunkSeconds: 3 } } } })
  assert.match(text(await f.look(false)), /预算推迟到下月/)
  limited = false
  const seen = await f.look(true)
  assert.match(text(seen), /预算推迟到下月[^]*场地选在河边/)
  assert.deepEqual(f.sent.map(part => part.start), [0, 3, 3])
  assert.equal(await f.hits('预算推迟'), 1)
})

test('第一次转写中途停止后换模型：已经完成的分段不再上传', options, async t => {
  const second = Promise.withResolvers(), stop = new AbortController()
  let paused = true
  const f = await fixture(t, { seconds: 6, answer: part => {
    if (part.start && paused) { second.resolve(); return new Promise(() => {}) }
    return part.start ? '场地选在河边' : '预算推迟到下月'
  }, config: { router: { runLocation: 'cloud' }, fallback: [], audio: { cutSearchSeconds: 0 }, asr: { gemini: { chunkSeconds: 3 } } } })
  const first = f.service.look({ target: url }, { images: false, scope: { signal: stop.signal } })
  await second.promise
  stop.abort(Error('用户停止'))
  assert.equal((await first).code, 'cancelled')
  paused = false
  assert.match(text(await f.look(true)), /预算推迟到下月[^]*场地选在河边/)
  assert.deepEqual(f.sent.map(part => part.start), [0, 3, 3], '第一段只上传一次')
})

test('视频的音轨与之前下载的音频不同：重新转写，完成之前仍能查到原来的文字', options, async t => {
  let answer = () => '原来的会议记录'
  const f = await fixture(t, { videoAudio: 'other', answer: (...args) => answer(...args) })
  await f.look(false)
  answer = () => { throw Error('已达到每日云端分钟数上限') }
  const failed = await f.look(true)
  assert.equal(f.sent.length, 2, '音轨不同时重新转写')
  assert.match(text(failed), /原来的会议记录/)
  assert.match(text(failed), /文字来自此视频之前的下载，音轨与当前文件不同/)
  assert.match(text(failed), /已达到每日云端分钟数上限/)
  assert.equal(failed.partial, true)
  assert.equal(await f.hits('会议记录'), 1)
  assert.equal(await f.hits('会议记录', false), 1)
  assert.match(text(await f.service.zoom({ target: url, at: '0:00-0:01' }, { images: true })), /原来的会议记录/)
  assert.equal(f.sent.length, 2, '查找和放大沿用原来的文字，不上传')

  answer = () => '新的会议记录'
  const renewed = await f.look(true)
  assert.match(text(renewed), /新的会议记录/)
  assert.doesNotMatch(text(renewed), /原来的会议记录|音轨与当前文件不同/)
  assert.equal(await f.hits('新的会议记录'), 1)
  assert.equal(f.sent.length, 3)
  await f.look(true)
  assert.equal(f.sent.length, 3, '换成新的转写后不再重复上传')
})
