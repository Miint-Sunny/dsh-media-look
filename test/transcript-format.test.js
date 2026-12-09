import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { exportTimeline } from '../lib/timeline.js'
import { createIo } from '../lib/io.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { tempDir } from './support/temp-dir.js'

function manifest(source, language, segments) {
  return { source, transcript: { engine: 'moss', language, timing: 'model', segments }, visual: [], warnings: [] }
}

test('中文单人底稿按时间合段，只在第一段标说话人且省略未知标题', () => {
  const result = exportTimeline(manifest({ path: '/work/talk.mp4', durationSec: 75 }, 'zh-CN', [
    { start: 0, end: 10, text: '第一句。', speaker: 'c0:S01' },
    { start: 10, end: 20, text: '第二句。', speaker: 'c0:S01' },
    { start: 20, end: 35, text: '第三句。', speaker: 'c0:S01' },
    { start: 35, end: 65, text: '第四句。', speaker: 'c0:S01' },
  ]))
  const transcript = result.transcript
  assert.match(transcript, /^---\nsource: \/work\/talk.mp4\nduration: "01:15"\nlanguage: zh-CN\ntype: 逐字稿\nengine: moss\ntranscribed: \d{4}-\d{2}-\d{2}\n---/)
  assert.doesNotMatch(transcript.split('---')[1], /title:/)
  assert.match(transcript, /## 正文\n\n\[00:00\] \*\*说话人 1：\*\* 第一句。第二句。第三句。\n\n\[00:35\] 第四句。/)
  assert.equal(transcript.match(/说话人 1/g).length, 1)
  assert.doesNotMatch(transcript, /c0:S01|model\/c0/)
  assert.doesNotMatch(transcript, /编者|校对记录/)
  assert.match(result.srt, /00:00:00,000 --> 00:00:10,000\n第一句。/)
  assert.doesNotMatch(result.srt, /说话人|c0:S01|model\/|chunk\//)
})

test('中文多人底稿和字幕按出场顺序标说话人，每次换人都另起一段', () => {
  const result = exportTimeline(manifest({ title: '访谈', url: 'https://example.com/talk', path: '/cache/talk.mp4', durationSec: 40 }, 'zh-CN', [
    { start: 0, end: 10, text: '你好。', speaker: 'c0:S02' },
    { start: 10, end: 20, text: '很高兴参加。', speaker: 'c0:S01' },
    { start: 20, end: 30, text: '开始吧。', speaker: 'c0:S02' },
  ]))
  assert.match(result.transcript, /^---\ntitle: 访谈\nsource: https:\/\/example.com\/talk\nduration: "00:40"/)
  assert.match(result.transcript, /# 访谈/)
  assert.match(result.transcript, /\[00:00\] \*\*说话人 1：\*\* 你好。\n\n\[00:10\] \*\*说话人 2：\*\* 很高兴参加。\n\n\[00:20\] \*\*说话人 1：\*\* 开始吧。/)
  assert.match(result.srt, /\n说话人 1：你好。\n/)
  assert.match(result.srt, /\n说话人 2：很高兴参加。\n/)
  assert.doesNotMatch(result.srt, /c0:S0|model\/|chunk\//)
})

test('超过一小时的底稿全篇使用带小时的时间戳', () => {
  const result = exportTimeline(manifest({ durationSec: 3724 }, 'zh-CN', [
    { start: 0, end: 1, text: '开始。', speaker: 'S1' },
    { start: 3599, end: 3600, text: '接近一小时。', speaker: 'S2' },
    { start: 3600, end: 3601, text: '正好一小时。', speaker: 'S1' },
    { start: 3723, end: 3724, text: '结束。', speaker: 'S2' },
  ]))
  for (const timestamp of ['[0:00:00]', '[0:59:59]', '[1:00:00]', '[1:02:03]']) assert.ok(result.transcript.includes(timestamp), timestamp)
  assert.match(result.transcript, /duration: "1:02:04"/)
})

test('英文底稿和字幕使用 verbatim 与 Speaker N 标签', () => {
  const result = exportTimeline(manifest({ title: 'Interview', durationSec: 40 }, 'en-US', [
    { start: 0, end: 10, text: 'Hello.', speaker: 'S9' },
    { start: 10, end: 20, text: 'How are you?', speaker: 'S9' },
    { start: 20, end: 30, text: 'Fine.', speaker: 'S3' },
    { start: 30, end: 40, text: 'Thanks.', speaker: 'S9' },
  ]))
  assert.match(result.transcript, /language: en-US\ntype: verbatim/)
  assert.match(result.transcript, /## Transcript\n\n\[00:00\] \*\*Speaker 1:\*\* Hello. How are you\?\n\n\[00:20\] \*\*Speaker 2:\*\* Fine.\n\n\[00:30\] \*\*Speaker 1:\*\* Thanks./)
  assert.match(result.srt, /\nSpeaker 1: Hello.\n/)
  assert.match(result.srt, /\nSpeaker 2: Fine.\n/)
  assert.doesNotMatch(result.srt, /S9|S3|model\/|chunk\//)
})

test('缺失的说话人编号保持无标签，不占用新的公开编号', () => {
  const result = exportTimeline(manifest({ durationSec: 40 }, 'en', [
    { start: 0, end: 10, text: 'Alpha.', speaker: 'S9' },
    { start: 10, end: 20, text: 'Unknown.' },
    { start: 20, end: 30, text: 'Beta.', speaker: 'S3' },
    { start: 30, end: 40, text: 'After.', speaker: 'S9' },
  ]))
  assert.match(result.transcript, /\[00:00\] \*\*Speaker 1:\*\* Alpha\.\n\n\[00:10\] Unknown\.\n\n\[00:20\] \*\*Speaker 2:\*\* Beta\.\n\n\[00:30\] \*\*Speaker 1:\*\* After\./)
  assert.match(result.srt, /\nUnknown\.\n/)
  assert.match(result.srt, /\nSpeaker 2: Beta\.\n/)
  assert.match(result.srt, /\nSpeaker 1: After\.\n/)
  assert.doesNotMatch(result.srt, /Speaker 3|undefined/)
})

test('底稿只写实际成功的转写引擎，混合引擎按分段顺序列出', () => {
  const value = manifest({ durationSec: 10 }, 'zh-CN', [{ start: 0, end: 10, text: '你好。' }])
  value.transcript.engine = 'mimo'
  value.transcript.chunks = [{ status: 'failed', engine: 'mimo' }, { status: 'ok', engine: 'moss' }]
  assert.match(exportTimeline(value).transcript, /engine: moss\n/)
  assert.doesNotMatch(exportTimeline(value).transcript, /engine: mimo/)
  value.transcript.chunks.push({ status: 'ok', engine: 'mimo' })
  assert.match(exportTimeline(value).transcript, /engine: moss、mimo\n/)
  value.transcript.chunks = [{ status: 'failed', engine: 'mimo' }]
  assert.doesNotMatch(exportTimeline(value).transcript.split('---')[1], /engine:/)
})

test('时长未知但转写超过一小时时也统一使用带小时的时间戳', () => {
  const result = exportTimeline(manifest({ durationSec: null }, 'zh-CN', [
    { start: 0, end: 1, text: '开始。', speaker: 'S1' },
    { start: 3700, end: 3701, text: '一小时后。', speaker: 'S2' },
  ]))
  assert.ok(result.transcript.includes('[0:00:00]'))
  assert.ok(result.transcript.includes('[1:01:40]'))
  assert.doesNotMatch(result.transcript.split('---')[1], /duration:/)
})

test('外部标题不会通过换行注入编者章节，YAML 控制字符会转义', () => {
  const result = exportTimeline(manifest({ title: '访谈\u0001\n## 校对记录', durationSec: 1 }, 'zh-CN', [{ start: 0, end: 1, text: '你好。' }]))
  assert.ok(result.transcript.includes('title: "访谈\\u0001\\n## 校对记录"'))
  assert.ok(result.transcript.includes('# 访谈 ## 校对记录'))
  assert.doesNotMatch(result.transcript, /^## 校对记录$/m)
})

test('底稿的时长和 look 结果的抬头一样四舍五入', () => {
  const duration = seconds => /duration: "([^"]+)"/.exec(exportTimeline(manifest({ durationSec: seconds }, 'zh-CN', [{ start: 0, end: 1, text: '你好。' }])).transcript)[1]
  assert.equal(duration(9.98), '00:10')
  assert.equal(duration(821.5), '13:42')
  assert.equal(duration(75), '01:15')
})

test('底稿 transcribed 使用本机日期而不是 UTC 日期', t => {
  const timezone = process.env.TZ
  t.after(() => { if (timezone === undefined) delete process.env.TZ; else process.env.TZ = timezone })
  process.env.TZ = 'Asia/Singapore'
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-06T16:30:00.000Z') })
  const result = exportTimeline(manifest({ durationSec: 1 }, 'zh-CN', [{ start: 0, end: 1, text: '你好。' }]))
  assert.match(result.transcript, /transcribed: 2026-12-07\n/)
})

test('缓存导出写入与时间轴和字幕并列的 transcript.md', async () => {
  const dir = await tempDir('media-look-transcript-export-')
  const io = createIo(resolveConfig({ cache: { dir } }), { run: async () => { throw Error('不应启动子进程') }, env: {} })
  const data = exportTimeline(manifest({ path: '/work/talk.mp4', durationSec: 1 }, 'zh-CN', [{ start: 0, end: 1, text: '你好。' }]))
  const files = await io.export('abcdef', data)
  assert.ok(files.transcript.endsWith('/transcript.md'))
  assert.equal(await readFile(files.transcript, 'utf8'), data.transcript)
  assert.equal(await readFile(files.markdown, 'utf8'), data.markdown)
  assert.equal(await readFile(files.srt, 'utf8'), data.srt)
})
