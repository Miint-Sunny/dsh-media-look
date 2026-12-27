/** 连续说话、没有长停顿时，Gemini 的结果按句分开：转写稿、字幕、查找和说话人编号都要正确，已有的转写不重新上传。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { MediaLens } from '../lib/service.js'
import { CloudBudget, createCloudClient } from '../lib/cloud.js'
import { createGemini } from '../lib/asr/gemini.js'
import { asrCacheSpec } from '../lib/config.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { exportTimeline } from '../lib/timeline.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'

const TOPICS = ['茶园', '书库', '山路', '面包', '灯塔', '钟表', '地图', '种子', '石桥', '风筝']
const HAN = '零一二三四五六七八九'
const number = n => [...String(n)].map(d => HAN[d]).join('')
/** 一段连续的讲话：每句 6 秒，每个字时长相同，句子之间没有停顿。speakerOf(n) 是第 n 句的说话人。 */
function speech(seconds, speakerOf = () => 0) {
  return Array.from({ length: seconds / 6 }, (_, n) => ({ n, start: n * 6, end: n * 6 + 6, who: speakerOf(n), text: `第${number(n)}句说的是${TOPICS[n % 10]}里的故事。` }))
}
/** 按上传的时间范围返回逐词结果。Gemini 每次请求各自编号，label(who, start) 决定这一次的编号；真实的编号带冒号，例如 spk:0。 */
function setup(lines, { label = who => `spk:${who}`, store = new MemoryStore() } = {}) {
  const duration = lines.at(-1).end, config = resolveConfig({ asr: { gemini: { chunkSeconds: 300 } }, audio: { cutSearchSeconds: 0 } }), uploads = [], files = new Map()
  const json = (value, headers = {}) => new Response(JSON.stringify(value), { headers })
  const fetch = async (url, options) => {
    if (url.includes('/upload/')) return json({}, { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/put' })
    if (url.endsWith('/put')) {
      const span = JSON.parse(options.body), name = `files/f${uploads.push(span)}`
      files.set(name, span)
      return json({ file: { name, uri: `https://generativelanguage.googleapis.com/v1beta/${name}`, state: 'ACTIVE' } })
    }
    if (options.method === 'DELETE') return new Response(null, { status: 204 })
    const span = files.get(JSON.parse(options.body).input[0].uri.split('/v1beta/')[1]), annotations = []
    for (const line of lines) {
      const chars = [...line.text.slice(0, -2), line.text.slice(-2)], step = 6 / chars.length
      for (const [i, text] of chars.entries()) {
        const start = line.start + i * step, end = start + step
        if (start >= span.start && end <= span.end + 1e-6) annotations.push({ type: 'word_info', text, speaker: label(line.who, span.start), start_offset: `${(start - span.start).toFixed(3)}s`, end_offset: `${(end - span.start).toFixed(3)}s` })
      }
    }
    return json({ status: 'completed', steps: [{ content: [{ annotations }] }] })
  }
  const cache = new Cache({ store, now: () => 0, ttlMs: 1e9, maxBytes: 1e9 })
  const io = {
    withSource: async (path, _scope, work) => work({ path, localPath: path, sha256: 'talk', sizeBytes: 1 }), withLock: async (_key, _signal, work) => work(),
    probe: async () => ({ durationSec: duration, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }),
    silence: async () => [], withAudio: async (_path, { start, end }, work) => work(JSON.stringify({ start, end })), export: async () => ({}),
  }
  const lens = new MediaLens({ config, cache, io })
  const budget = new CloudBudget({ store: new MemoryStore(), withLock: async (_key, _signal, work) => work(), now: () => 0, config: config.cloud })
  const client = createCloudClient({ config, budget, resolveKey: async () => ({ value: 'fixture' }), readAudio: async path => Buffer.from(path), fetch })
  return { lens, config, uploads, gemini: createGemini(client), args: { path: '/talk.m4a', engine: 'gemini', language: 'zh' } }
}

test('连续说话的录音分段转写后，每句一次、按顺序、时间准确，字幕和底稿按句，查找返回实际的位置', async () => {
  const lines = speech(900), f = setup(lines)
  f.lens.registerAsr(f.gemini)
  const { manifest } = await f.lens.transcribe(f.args), { segments, speakerAlignment } = manifest.transcript
  assert.equal(f.uploads.length, 4)
  assert.deepEqual(segments.map(s => s.text), lines.map(l => l.text))
  for (const [i, s] of segments.entries()) assert.ok(Math.abs(s.start - lines[i].start) < 0.01 && Math.abs(s.end - lines[i].end) < 0.01, `第 ${i} 句 ${s.start}`)
  assert.deepEqual([...new Set(segments.map(s => s.speaker))], ['S1'])
  assert.deepEqual(speakerAlignment.boundaries.map(b => b.linked), [1, 1, 1])

  const { srt, transcript } = exportTimeline(manifest)
  assert.equal(srt.match(/-->/g).length, lines.length)
  assert.match(srt, /00:07:24,000 --> 00:07:30,000\n第七四句说的是灯塔里的故事。/)
  assert.match(transcript, /\n\[07:00\] 第七零句说的是茶园里的故事。第七一句/)

  for (const n of [4, 74, 131]) {
    const [window] = (await f.lens.locate({ path: f.args.path, query: `第${number(n)}句说的是${TOPICS[n % 10]}` })).windows
    assert.ok(window.start <= lines[n].start && window.end >= lines[n].end && window.end - window.start < 12, `第 ${n} 句在 ${lines[n].start} 秒，查到 ${window.start} 到 ${window.end}`)
  }
})

test('两个人对话时，各分段自己的编号不同，合并后仍是两个人', async () => {
  const lines = speech(900, n => Math.floor(n / 3) % 2)
  // 第二段起，提供方把两个人的编号对调。
  const f = setup(lines, { label: (who, start) => `spk:${start ? 1 - who : who}` })
  f.lens.registerAsr(f.gemini)
  const { segments, speakerAlignment } = (await f.lens.transcribe(f.args)).manifest.transcript
  assert.deepEqual(segments.map(s => s.speaker), lines.map(l => `S${l.who + 1}`))
  assert.deepEqual(speakerAlignment.boundaries.map(b => b.linked), [2, 2, 2])
})

test('以前按停顿合并的转写，更新断句规则后不重新上传，只补没有完成的分段', async () => {
  const lines = speech(900), store = new MemoryStore(), old = setup(lines, { store })
  // 旧规则：一段音频合成一大句。
  const merged = failing => ({ ...old.gemini, transcribe: async ({ chunk }) => {
    if (failing && chunk.end > 800) throw Error('连接失败')
    const inside = lines.filter(l => l.start >= chunk.start && l.end <= chunk.end)
    return { timing: 'model', segments: [{ start: inside[0].start - chunk.start, end: inside.at(-1).end - chunk.start, speaker: 'spk:0', text: inside.map(l => l.text).join('') }], warnings: [] }
  } })
  const release = old.lens.registerAsr(merged(true))
  const before = (await old.lens.transcribe(old.args)).manifest.transcript
  assert.deepEqual(before.chunks.map(c => c.status), ['ok', 'ok', 'ok', 'failed'])
  release()

  const next = setup(lines, { store })
  next.lens.registerAsr(next.gemini)
  const resumed = (await next.lens.transcribe(next.args)).manifest.transcript
  assert.deepEqual(next.uploads, [{ start: 660, end: 900 }], '只上传没有完成的一段和它前面的重叠部分')
  assert.equal(resumed.segments.map(s => s.text).join(''), lines.map(l => l.text).join(''))
  assert.deepEqual([...new Set(resumed.segments.map(s => s.speaker))], ['S1'])
  // 已经完整的转写，指定引擎、不指定引擎和查找都不上传。
  for (const args of [next.args, { path: next.args.path }, { path: next.args.path, prefer: 'gemini', fallback: [] }]) assert.equal((await next.lens.transcribe(args)).reusedTranscript, true)
  await next.lens.locate({ path: next.args.path, query: '灯塔' })
  assert.equal(next.uploads.length, 1)
  // 断句规则不是缓存键的一部分：0.4.1 写下的分段结果仍能直接使用。
  assert.deepEqual(Object.keys(asrCacheSpec(next.config.asr.gemini)), ['model', 'baseURL', 'wordGapSeconds'])
})
