import test from 'node:test'
import assert from 'node:assert/strict'
import { asrCacheSpec, asrYuanPerMinute } from '../lib/config.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { planMedia } from '../lib/plan.js'
import { resolveMediaPath, checkMediaHeader } from '../lib/paths.js'
import { summarizeProbe } from '../lib/probe.js'
import { parseSilence, planChunks, offsetTranscript } from '../lib/audio.js'
import { parseTimeQuery, locate } from '../lib/locate.js'
import { exportTimeline, budgetText, uncoveredIntervals } from '../lib/timeline.js'
import { Cache, cacheKey, pruneRecords } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'

test('配置补全、错误引擎和非法数值在加载时拒绝', () => {
  assert.equal(resolveConfig({}).asr.moss.chunkSeconds, 600)
  assert.throws(() => resolveConfig({ defaultAsr: 'whisper' }), /引擎/)
  assert.throws(() => resolveConfig({ maxTextChars: -1 }), /maxTextChars/)
  assert.throws(() => resolveConfig({ asr: { parakeet: { chunkSeconds: 31 } } }), /30/)
})

test('planMedia 按选中的云端 ASR 模型单价估算费用', () => {
  const c = resolveConfig({ asr: { openai: { model: 'gpt-4o-transcribe-diarize' } } })
  const p = planMedia({ hasVideo: false, durationSec: 120 }, c, { engine: 'openai' })
  assert.equal(p.transcript.yuan, 2 * 0.048)
  const mutated = resolveConfig({})
  mutated.asr.openai.model = 'gpt-4o-transcribe-diarize'
  const p2 = planMedia({ hasVideo: false, durationSec: 120 }, mutated, { engine: 'openai' })
  assert.equal(p2.transcript.yuan, 2 * 0.048)
})

test('planMedia 把分段之间为统一说话人编号多转写的部分算进段数和费用', () => {
  const c = resolveConfig({ fallback: [], audio: { speakerOverlapSeconds: 60 } })
  const rate = asrYuanPerMinute(c.asr['moss-pro'])
  // 5400 秒按 540 秒（600 减去重叠 60 秒）切成 10 段，第二段起每段多转写 60 秒，共 5940 秒（99 分钟）。
  const overlapping = planMedia({ hasVideo: false, durationSec: 5400 }, c, { engine: 'moss-pro', speakersOf: () => true }).transcript
  assert.equal(overlapping.chunks, 10)
  assert.equal(overlapping.yuan, 99 * rate)
  // 不标注说话人的引擎不多转写。
  const plain = planMedia({ hasVideo: false, durationSec: 5400 }, c, { engine: 'moss-pro', speakersOf: () => false }).transcript
  assert.equal(plain.chunks, 9)
  assert.equal(plain.yuan, 90 * rate)
})

test('解析符号链接后拒绝工作区外、目录、设备和播放列表', async () => {
  const fs = {
    realpath: async p => p === '/work/link.mp4' ? '/private/secret.mp4' : p,
    stat: async p => ({ isFile: () => p !== '/work/dir' && p !== '/work/device', size: 20 }),
  }
  assert.equal(await resolveMediaPath('a.mp4', { cwd: '/work', allowedRoots: [] }, fs), '/work/a.mp4')
  for (const p of ['/outside/a.mp4', '/work/link.mp4', '/work/dir', '/work/device', '/work/x.m3u8']) {
    await assert.rejects(resolveMediaPath(p, { cwd: '/work', allowedRoots: [] }, fs))
  }
  assert.equal(await resolveMediaPath('/allowed/a.wav', { allowedRoots: ['/allowed'] }, fs), '/allowed/a.wav')
  assert.throws(() => checkMediaHeader(Buffer.from('#EXTM3U\n/private/a.wav')), /播放列表/)
  assert.throws(() => checkMediaHeader(Buffer.from('ffconcat version 1.0\n')), /播放列表/)
})

test('探测保留流索引且未知时长不会变成 NaN', () => {
  const p = summarizeProbe({ format: { duration: 'N/A' }, streams: [{ index: 2, codec_type: 'audio', sample_rate: '16000' }] })
  assert.equal(p.durationSec, null)
  assert.equal(p.audioStreams[0].index, 2)
  assert.equal(p.hasAudio, true)
})

test('静音切点、无声块和分段绝对偏移', () => {
  const silences = parseSilence('silence_start: 28\nsilence_end: 32 | silence_duration: 4\nsilence_start: 55', 70)
  assert.deepEqual(silences, [{ start: 28, end: 32 }, { start: 55, end: 70 }])
  const chunks = planChunks({ start: 0, end: 70, chunkSeconds: 30, silence: silences, searchSeconds: 4 })
  assert.deepEqual(chunks.map(c => [c.start, c.end]), [[0, 30], [30, 60], [60, 70]])
  assert.equal(chunks.at(-1).status, 'silent')
  const shifted = offsetTranscript({ timing: 'model', segments: [{ start: 1, end: 2, text: '你好', speaker: 'S01' }] }, { index: 3, start: 60, end: 90 })
  assert.deepEqual(shifted.segments[0], { start: 61, end: 62, text: '你好', speaker: 'c3:S01', chunk: 3 })
  assert.throws(() => offsetTranscript({ timing: 'model', segments: [{ start: 5, end: 1, text: '错' }] }, { index: 0, start: 0, end: 10 }), /时间/)
})

test('第 N 分钟、时分秒和无时长窗口回归', () => {
  assert.deepEqual(parseTimeQuery('第3分钟'), { start: 120, end: 180 })
  assert.deepEqual(parseTimeQuery('第1分钟'), { start: 0, end: 60 })
  assert.deepEqual(parseTimeQuery('2:15'), { start: 135, end: 145 })
  assert.deepEqual(parseTimeQuery('1:02:03'), { start: 3723, end: 3733 })
  const result = locate({ source: { durationSec: null }, transcript: { timing: 'chunk', segments: [{ start: 0, end: 3600, text: '测试关键词' }] } }, '关键词', { maxWindowSeconds: 30 })
  assert.equal(result.windows[0].end - result.windows[0].start, 30)
  assert.match(result.warnings.join(''), /粗略/)
})

test('限制定位窗口数时保留截断前的匹配数和其他匹配的起点', () => {
  const segments = Array.from({ length: 7 }, (_, i) => ({ start: i * 10, end: i * 10 + 5, text: '会议' }))
  const manifest = { source: { durationSec: 70 }, transcript: { segments } }
  const result = locate(manifest, '会议')
  assert.equal(result.windows.length, 4)
  assert.equal(result.total, 7)
  assert.deepEqual(result.otherStarts, [40, 50, 60])
  assert.equal(locate(manifest, '延期').total, 0)
})

test('全文预算报告省略数量，时间轴保留时间来源且字幕不暴露内部标记', () => {
  assert.deepEqual(budgetText('abcdef', 4), { text: 'abcd', omittedChars: 2, totalChars: 6 })
  const m = { source: { durationSec: 20 }, transcript: { timing: 'chunk', segments: [{ start: 1.2, end: 2.5, text: '你好', speaker: 'c0:S01' }] }, visual: [], warnings: [] }
  const result = exportTimeline(m)
  assert.match(result.srt, /00:00:01,200 --> 00:00:02,500/)
  assert.doesNotMatch(result.srt, /chunk|c0:S01/)
  assert.match(result.markdown, /chunk/)
  assert.deepEqual(JSON.parse(result.json), m)
})

test('导出的时间轴把听到的对白和看到的画面按时间顺序合并', () => {
  const m = {
    source: {},
    transcript: { timing: 'model', segments: [{ start: 10, end: 12, text: '第二句对白' }, { start: 0, end: 2, text: '第一句对白' }] },
    visual: [{ start: 20, end: 21, text: '结尾画面', engine: 'dsh' }, { start: 5, end: 6, text: '中间画面', engine: 'dsh' }],
    warnings: [],
  }
  const { markdown } = exportTimeline(m)
  const positions = ['第一句对白', '中间画面', '第二句对白', '结尾画面'].map(text => markdown.indexOf(text))
  assert.ok(positions.every(position => position >= 0), `四条都应出现在导出里：${positions}`)
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b), `应按 0、5、10、20 秒的顺序排列：${positions}`)
})

test('空缓存、按引擎参数命中、过期、容量回收、失败不缓存', async () => {
  let now = 0, calls = 0
  const store = new MemoryStore()
  const cache = new Cache({ store, now: () => now, ttlMs: 100, maxBytes: 10000 })
  const key = cacheKey('abc', 'asr', { engine: 'fake', chunk: 0 })
  assert.notEqual(key, cacheKey('abc', 'asr', { engine: 'other', chunk: 0 }))
  assert.equal(await cache.get(key), undefined)
  const make = async () => ({ text: String(++calls) })
  assert.deepEqual(await cache.remember(key, make), { text: '1' })
  assert.deepEqual(await cache.remember(key, make), { text: '1' })
  now = 101
  assert.deepEqual(await cache.remember(key, make), { text: '2' })
  await assert.rejects(cache.remember('fail', async () => { throw Error('中断') }))
  assert.equal(await cache.get('fail'), undefined)
  await cache.put('old', { text: 'x'.repeat(9000) })
  now = 102
  await cache.put('new', { text: 'x'.repeat(9000) })
  assert.equal(await cache.get('old'), undefined)
  assert.ok(await cache.get('new'))
})

test('容量回收包括媒体导出且保留正在返回的文件组', () => {
  assert.deepEqual(pruneRecords([{ key: 'entries/a', bytes: 40, modifiedAt: 1 }, { key: 'media/a', bytes: 80, modifiedAt: 2 }, { key: 'media/b', bytes: 80, modifiedAt: 3 }], { now: 4, ttlMs: 100, maxBytes: 100, protectedKeys: ['media/b'] }), ['entries/a', 'media/a'])
})

test('调价或并发调整不改变识别缓存，模型变更会改变',()=>{
  const a={model:'a',baseURL:'https://example.com',yuanPerMinute:1,concurrency:1}
  assert.deepEqual(asrCacheSpec(a),asrCacheSpec({...a,yuanPerMinute:2,concurrency:4}))
  assert.notDeepEqual(asrCacheSpec(a),asrCacheSpec({...a,model:'b'}))
})

test('只处理局部音轨时报告之前和之后的未覆盖区间',()=>{
  assert.deepEqual(uncoveredIntervals(60,[{start:10,end:20},{start:18,end:40}]),[{start:0,end:10},{start:40,end:60}])
})

test('Windows 媒体服务拒绝同盘的工作区外路径和禁止读取的位置', async () => {
  const fs = { realpath: async path => path, stat: async () => ({ isFile: () => true }),
    lstat: async () => ({ isSymbolicLink: () => false }) }
  const scope = { cwd: 'C:\\Work', allowedRoots: [] }
  const options = { platform: 'win32', deniedPaths: ['C:\\Work\\Private'] }
  assert.equal(await resolveMediaPath('notes.mp4', scope, fs, options), 'C:\\Work\\notes.mp4')
  await assert.rejects(resolveMediaPath('C:\\Outside\\clip.mp4', scope, fs, options), { code: 'outside_roots' })
  await assert.rejects(resolveMediaPath('PRIVATE\\clip.mp4', scope, fs, options), { code: 'denied' })
})
