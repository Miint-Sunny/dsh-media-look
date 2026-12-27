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

test('Gemini 转写中词间用空格的语言，底稿合段时句子之间也留空格；中文和日文不加', () => {
  for (const [language, texts, expected] of [
    ['ko', ['안녕하세요.', '반갑습니다.'], '안녕하세요. 반갑습니다.'],
    ['de', ['Guten Tag.', 'Wie geht es?'], 'Guten Tag. Wie geht es?'],
    ['ja', ['こんにちは。', '元気ですか？'], 'こんにちは。元気ですか？'],
    ['zh', ['用的是 OK。', 'Then 继续。'], '用的是 OK。Then 继续。'],
  ]) {
    const source = manifest({ durationSec: 20 }, language, texts.map((text, i) => ({ start: i * 5, end: i * 5 + 5, text })))
    source.transcript.engine = 'gemini'
    const { transcript } = exportTimeline(source)
    assert.ok(transcript.includes(`[00:00] ${expected}\n`), transcript)
  }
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

test('底稿和字幕按时间标出失败分段，缺口不重复、不合入同一说话人的发言', async () => {
  const value = manifest({ durationSec: 50 }, 'zh', [
    { start: 0, end: 10, text: '第一句。', speaker: 'S1' },
    { start: 20, end: 30, text: '第二句。', speaker: 'S1' },
  ])
  value.transcript.chunks = [
    { start: 0, end: 10, status: 'ok' }, { start: 10, end: 20, status: 'failed', error: '示例诊断信息' },
    { start: 20, end: 30, status: 'ok' }, { start: 30, end: 40, status: 'silent' }, { start: 40, end: 50, status: 'failed' },
  ]
  value.transcript.gaps = [{ start: 10, end: 20, reason: '转写失败' }, { start: 15, end: 20 }]
  const exported = exportTimeline(value)
  assert.match(exported.transcript, /转写不完整.*原音轨/)
  assert.match(exported.transcript, /第一句。\n\n\[未转写 00:10–00:20\].*失败.*重试.*\n\n\[00:20\] 第二句。/)
  for (const text of [exported.transcript, exported.srt]) {
    assert.equal(text.match(/\[未转写/g).length, 2)
    assert.match(text, /\[未转写 00:40–00:50\]/)
    assert.doesNotMatch(text, /示例诊断信息|未转写 00:30/)
  }
  assert.match(exported.srt, /2\n00:00:10,000 --> 00:00:20,000\n\[未转写 00:10–00:20\].*\n\n3\n00:00:20/)
  assert.deepEqual(JSON.parse(exported.json), value)
  const io = createIo(resolveConfig({ cache: { dir: await tempDir('media-look-gaps-') } }))
  const files = await io.export('abcdef', exported)
  assert.equal(await readFile(files.transcript, 'utf8'), exported.transcript)
  assert.equal(await readFile(files.srt, 'utf8'), exported.srt)
})

test('英文底稿和字幕区分未处理、未识别和静音，保留毫秒及第一位说话人的标签', () => {
  const value = manifest({ durationSec: 40 }, 'en', [{ start: 10, end: 20, text: 'Hello.', speaker: 'S1' }])
  value.transcript.chunks = [{ start: 10, end: 24, status: 'ok' }, { start: 24, end: 40, status: 'silent' }]
  value.transcript.gaps = [{ start: 20.25, end: 20.5, retried: true }]
  const result = exportTimeline(value)
  assert.match(result.transcript, /Incomplete transcript.*audio/)
  assert.match(result.transcript, /\[00:10\] \*\*Speaker 1:\*\* Hello\./)
  for (const text of [result.transcript, result.srt]) {
    assert.match(text, /\[Not transcribed 00:00–00:10\].*not processed/i)
    assert.match(text, /\[Not transcribed 00:20.250–00:20.500\].*recogn/i)
    assert.doesNotMatch(text, /未转写|00:24–00:40/)
  }
  assert.match(result.srt, /00:00:20,250 --> 00:00:20,500/)
})

test('旧稿只标记已知缺口，补齐后不再显示缺口', () => {
  const value = manifest({ durationSec: null }, 'zh', [{ start: 0, end: 5, text: '正文。' }])
  value.transcript.gaps = [{ start: 3600, end: 3620 }]
  const result = exportTimeline(value)
  assert.match(result.transcript, /\[未转写 1:00:00–1:00:20\]/)
  assert.equal(result.srt.match(/未转写/g).length, 1)
  value.transcript.gaps = []
  const complete = exportTimeline(value)
  assert.doesNotMatch(complete.transcript + complete.srt, /未转写|转写不完整/)
})

test('失败分段与尚未处理的时段相邻时分别说明原因', () => {
  const value = manifest({ durationSec: 40 }, 'zh', [])
  value.transcript.chunks = [{ start: 10, end: 20, status: 'failed' }]
  const { transcript, srt } = exportTimeline(value)
  for (const text of [transcript, srt]) {
    assert.match(text, /未转写 00:00–00:10\] 尚未处理/)
    assert.match(text, /未转写 00:10–00:20\] 转写失败/)
    assert.match(text, /未转写 00:20–00:40\] 尚未处理/)
  }
})
