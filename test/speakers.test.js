import test from 'node:test'
import assert from 'node:assert/strict'
import { alignSpeakers, splitLead, stitchBoundaries, speakerScope } from '../lib/speakers.js'
import { mergeTranscript } from '../lib/transcript.js'

const seg = (start, end, speaker, text, chunk) => ({ start, end, speaker, text, chunk })
const chunks = [{ index: 0, start: 0, end: 540, status: 'ok' }, { index: 1, start: 540, end: 1080, status: 'ok', lead: 60 }]

test('段内编号的作用域：尾部重新转写的编号单独成一个作用域', () => {
  assert.equal(speakerScope('c3:S01'), 'c3')
  assert.equal(speakerScope('c3:r1:S01'), 'c3:r1')
  // Gemini 的编号自己带冒号。
  assert.equal(speakerScope('c3:spk:0'), 'c3')
  assert.equal(speakerScope('c12:r1:spk:0'), 'c12:r1')
})

test('重叠部分：结束不晚于分段开始的句子只作对齐依据，跨过分段开始的句子留在正文', () => {
  const segments = [seg(490, 500, 'c1:S01', '甲', 1), seg(535, 545, 'c1:S02', '乙', 1), seg(550, 560, 'c1:S01', '丙', 1)]
  const { main, lead } = splitLead(segments, chunks[1])
  assert.deepEqual(lead.map(s => s.text), ['甲'])
  assert.deepEqual(main.map(s => s.text), ['乙', '丙'])
  assert.deepEqual(splitLead(segments, chunks[0]), { main: segments, lead: [] })
})

test('分段边界：去掉上一段截断的半句，保留下一段完整的那句', () => {
  const half = seg(535, 540, 'c0:S02', '那么记录在', 0)
  const whole = seg(535, 546, 'c1:S01', '那么记录在哪里可以查到', 1)
  const kept = [seg(520, 530, 'c0:S01', '我们有完整的出货记录', 0), half, whole, seg(550, 560, 'c1:S02', '在年度报告里', 1)]
  const { segments: stitched, removed } = stitchBoundaries(kept, chunks)
  assert.deepEqual(stitched.map(s => s.text), ['我们有完整的出货记录', '那么记录在哪里可以查到', '在年度报告里'])
  assert.deepEqual(removed, [half])
  // 没有重叠部分的分段边界不动。
  assert.deepEqual(stitchBoundaries(kept, [chunks[0], { ...chunks[1], lead: undefined }]), { segments: kept, removed: [] })
})

test('分段边界：上一段把一大段独白写成一句、结尾伸进下一段那句时，按相同的文字截掉重复部分；文字对不上时不动', () => {
  const opening = '我们先回顾一下过去十年的研究方向和主要的成果'
  const repeated = '后来我开始做一些关于小数值的确定性问题包括后来的长时间行为'
  // 上一段这句从 400 秒说到分段末尾 540 秒；下一段从 480 秒开始转写，开头少了半个词，后面接着说到 560 秒。
  const long = seg(400, 540, 'c0:S01', `${opening}。${repeated}`, 0)
  const crossing = seg(480, 560, 'c1:S02', `开始做一些关于小数值的确定性问题，包括后来的长时间行为。然后我们换一个话题`, 1)
  const { segments: stitched, removed } = stitchBoundaries([long, crossing], chunks)
  assert.deepEqual(stitched.map(s => [s.start, s.end, s.text]), [[400, 480, `${opening}。后来我`], [480, 560, crossing.text]])
  assert.deepEqual(removed.map(s => [s.start, s.end, s.text, s.speaker]), [[480, 540, '开始做一些关于小数值的确定性问题包括后来的长时间行为', 'c0:S01']])
  // 时间重叠但文字不同（时间戳不准，不是重复）：不动。
  const other = seg(480, 560, 'c1:S02', '刚才我们讲了很多疑虑和担心，但与此同时它可能带来科学的繁荣', 1)
  assert.deepEqual(stitchBoundaries([long, other], chunks), { segments: [long, other], removed: [] })
})

/** 两个分段，第二段的 S01、S02 和第一段对调；重叠部分（480–540 秒）两人各说一句。 */
function swapped() {
  const segments = [
    seg(10, 20, 'c0:S01', '大家好今天我们讨论芯片出口', 0),
    seg(30, 40, 'c0:S02', '谢谢邀请我先介绍一下背景', 0),
    seg(490, 500, 'c0:S01', '你告诉我你数过每一块芯片吗', 0),
    seg(510, 520, 'c0:S02', '我们有完整的出货记录', 0),
    seg(600, 610, 'c1:S02', '那么记录在哪里可以查到', 1),
    seg(620, 630, 'c1:S01', '记录在年度报告里都公开了', 1),
    seg(700, 710, 'c1:S03', '我补充一点', 1),
  ]
  const leads = [seg(489.5, 500.5, 'c1:S02', '你告诉我你数过每一块芯片吗？', 1), seg(510, 521, 'c1:S01', '我们有完整的出货记录。', 1)]
  return { segments, leads }
}

test('按重叠部分的句子统一编号：对调的编号合并，重叠部分没有发言的说话人用新编号', () => {
  const { segments, leads } = swapped()
  const { segments: aligned, alignment } = alignSpeakers(segments, leads, chunks)
  assert.deepEqual(aligned.map(s => s.speaker), ['S1', 'S2', 'S1', 'S2', 'S1', 'S2', 'S3'])
  assert.deepEqual(aligned.map(s => s.localSpeaker), segments.map(s => s.speaker))
  assert.deepEqual(alignment, { boundaries: [{ at: 540, lead: true, linked: 2 }] })
})

test('重叠部分文字对不上时不合并', () => {
  const { segments, leads } = swapped()
  const unrelated = leads.map(lead => ({ ...lead, text: '完全不同的另一段话语内容' }))
  const { segments: aligned, alignment } = alignSpeakers(segments, unrelated, chunks)
  assert.deepEqual(aligned.map(s => s.speaker), ['S1', 'S2', 'S1', 'S2', 'S3', 'S4', 'S5'])
  assert.deepEqual(alignment.boundaries, [{ at: 540, lead: true, linked: 0 }])
})

test('一对一合并：同一分段的两个编号不会并到同一个人', () => {
  const { segments } = swapped()
  // 第二段的两个编号都和第一段的 S01 说了同一句：依据多的 c1:S02 合并，c1:S01 另编号。
  const leads = [seg(490, 500, 'c1:S02', '你告诉我你数过每一块芯片吗', 1), seg(492, 498, 'c1:S01', '你告诉我你数过每一块芯片吗', 1)]
  const { segments: aligned } = alignSpeakers(segments, leads, chunks)
  const byLocal = Object.fromEntries(aligned.map(s => [s.localSpeaker, s.speaker]))
  assert.equal(byLocal['c1:S02'], byLocal['c0:S01'])
  assert.notEqual(byLocal['c1:S01'], byLocal['c0:S01'])
  assert.notEqual(byLocal['c1:S01'], byLocal['c1:S02'])
})

test('依据不足 1 秒时不合并', () => {
  const { segments } = swapped()
  const leads = [seg(499.4, 500, 'c1:S02', '你告诉我你数过每一块芯片吗', 1)]
  const { segments: aligned } = alignSpeakers(segments, leads, chunks)
  assert.equal(new Set(aligned.map(s => s.speaker)).size, 5)
})

test('没有分段带重叠部分时保留段内编号；已统一过的句子恢复段内编号', () => {
  const { segments, leads } = swapped()
  const plain = chunks.map(({ lead: _lead, ...chunk }) => chunk)
  assert.deepEqual(alignSpeakers(segments, [], plain), { segments, leads: [] })
  const { segments: aligned } = alignSpeakers(segments, leads, chunks)
  assert.deepEqual(alignSpeakers(aligned, [], plain), { segments, leads: [] })
})

test('跨过分段开始的句子也是依据：上一段截断的半句和它是同一句话，两个编号合并，半句去掉', () => {
  const segments = [
    seg(10, 20, 'c0:S01', '大家好今天我们讨论芯片出口', 0),
    seg(30, 40, 'c0:S03', '我主要做城市规划研究', 0),
    seg(533, 540, 'c0:S03', '这个变化在规划上也', 0),
    seg(533, 548, 'c1:S01', '这个变化在规划上也很明显新的社区中心', 1),
    seg(600, 610, 'c1:S01', '我想补充一点', 1),
  ]
  const { segments: aligned, leads, alignment } = alignSpeakers(segments, [], chunks)
  assert.deepEqual(aligned.map(s => [s.text, s.speaker]), [
    ['大家好今天我们讨论芯片出口', 'S1'], ['我主要做城市规划研究', 'S2'], ['这个变化在规划上也很明显新的社区中心', 'S2'], ['我想补充一点', 'S2'],
  ])
  assert.deepEqual(alignment.boundaries, [{ at: 540, lead: true, linked: 1 }])
  // 去掉的半句留作依据：下一次合并转写时正文里已经没有它，编号照样合并。
  assert.deepEqual(leads.map(s => [s.text, s.speaker]), [['这个变化在规划上也', 'c0:S03']])
  const again = alignSpeakers(aligned, leads, chunks)
  assert.deepEqual(again.segments.map(s => s.speaker), aligned.map(s => s.speaker))
  assert.deepEqual(again.alignment, alignment)
  assert.equal(again.leads.length, 1)
})

test('只重新转写前一段时，后一段跨进来的完整句子保留（中点在窗口里也保留），前一段新的半句去掉', () => {
  const plainFirst = { index: 0, start: 0, end: 540, status: 'ok' }
  const first = mergeTranscript(undefined, { engine: 'moss', model: 'm', language: 'zh', window: { start: 0, end: 1080 }, chunks: [plainFirst, chunks[1]], gaps: [], leads: [],
    segments: [seg(10, 20, 'c0:S01', '大家好今天我们讨论芯片出口', 0), seg(525, 548, 'c1:S01', '这个变化在规划上也很明显新的社区中心', 1), seg(600, 610, 'c1:S01', '我想补充一点', 1)] }, 1080)
  const rerun = mergeTranscript(first, { engine: 'moss', model: 'm', language: 'zh', window: { start: 0, end: 540 }, chunks: [plainFirst], gaps: [], leads: [],
    segments: [seg(10, 20, 'c0:S01', '大家好今天我们讨论芯片出口', 0), seg(525, 540, 'c0:S02', '这个变化在规划上也', 0)] }, 2000)
  assert.deepEqual(rerun.segments.map(s => [s.text, s.speaker]), [['大家好今天我们讨论芯片出口', 'S1'], ['这个变化在规划上也很明显新的社区中心', 'S2'], ['我想补充一点', 'S2']])
  assert.deepEqual(rerun.leads.map(s => s.text), ['这个变化在规划上也'])
  assert.equal(rerun.speakerAlignment.boundaries[0].linked, 1)
})

test('合并转写：重叠部分随分段保存，重新识别的分段替换自己的重叠部分，合并后统一编号', () => {
  const { segments, leads } = swapped()
  const first = mergeTranscript(undefined, { engine: 'moss', model: 'm', language: 'zh', window: { start: 0, end: 1080 }, chunks, segments, leads, gaps: [] }, 1080)
  assert.deepEqual(first.leads.map(lead => lead.text), leads.map(lead => lead.text))
  assert.equal(first.speakerAlignment.boundaries[0].linked, 2)
  assert.deepEqual(first.segments.map(s => s.speaker), ['S1', 'S2', 'S1', 'S2', 'S1', 'S2', 'S3'])
  // 第二段重新识别，这次的重叠部分只有一句对得上：旧的重叠部分被替换，第二段的 S01 不再和第一段合并。
  const rerun = { engine: 'moss', model: 'm', language: 'zh', window: { start: 540, end: 1080 }, chunks: [chunks[1]],
    segments: segments.filter(s => s.chunk === 1), leads: [leads[0]], gaps: [] }
  const second = mergeTranscript(first, rerun, 2000)
  assert.deepEqual(second.leads.map(lead => lead.text), [leads[0].text])
  assert.equal(second.speakerAlignment.boundaries[0].linked, 1)
  assert.deepEqual(second.segments.map(s => s.speaker), ['S1', 'S2', 'S1', 'S2', 'S1', 'S3', 'S4'])
  // 旧清单没有 leads、分段也没有重叠部分：照常合并，编号保持段内编号。
  const { leads: _omit, speakerAlignment: _none, ...old } = first
  const { lead: _lead, ...plain } = chunks[1]
  const legacy = mergeTranscript({ ...old, segments: segments.filter(s => s.chunk === 0) }, { ...rerun, chunks: [plain], leads: [] }, 2000)
  assert.equal(legacy.speakerAlignment, undefined)
  assert.ok(legacy.segments.every(s => s.speaker.startsWith('c')))
})

test('只补转写带重叠部分的分段中间的缺失区间时，补出来的句子留在正文，不当成半句去掉', () => {
  const split = { index: 1, start: 540, end: 1080, status: 'ok', lead: 60 }
  const first = mergeTranscript(undefined, { engine: 'moss', model: 'm', language: 'zh', window: { start: 0, end: 1080 }, chunks: [chunks[0], split], leads: [],
    segments: [seg(10, 20, 'c0:S01', '大家好今天我们讨论芯片出口', 0), seg(600, 610, 'c1:S01', '这一段的前半部分', 1), seg(1000, 1010, 'c1:S01', '这一段的最后一句', 1)],
    gaps: [{ start: 800, end: 850, reason: '模型提前结束，重新转写后仍未覆盖' }] }, 1080)
  const filled = { engine: 'moss', model: 'm', language: 'zh', window: { start: 800, end: 850 }, chunks: [{ index: 2, start: 800, end: 850, status: 'ok' }],
    segments: [seg(810, 820, 'c2:S01', '补转写出来的句子', 2)], leads: [], gaps: [] }
  const merged = mergeTranscript(first, filled, 2000)
  assert.deepEqual(merged.segments.map(s => s.text), ['大家好今天我们讨论芯片出口', '这一段的前半部分', '补转写出来的句子', '这一段的最后一句'])
  assert.deepEqual(merged.leads, [])
  assert.deepEqual(merged.gaps, [])
  // 缺失区间把这一个分段截成两条记录：重叠部分只在前一条，后一条从 850 秒开始，开头没有多转写。
  assert.deepEqual(merged.chunks.map(c => [c.index, c.start, c.end, c.lead]), [[0, 0, 540, undefined], [1, 540, 800, 60], [2, 800, 850, undefined], [1, 850, 1080, undefined]])
})

test('分段被窗口截开以前和截开以后，只重新转写上一段时这一段跨过分段开始的完整句子都保留', () => {
  const split = { index: 1, start: 540, end: 1080, status: 'ok', lead: 60 }
  const first = mergeTranscript(undefined, { engine: 'moss', model: 'm', language: 'zh', window: { start: 0, end: 1080 }, chunks: [chunks[0], split], leads: [],
    segments: [seg(10, 20, 'c0:S01', '大家好今天我们讨论芯片出口', 0), seg(535, 541, 'c1:S01', '跨过分段开始的完整句子', 1), seg(600, 610, 'c1:S01', '这一段的后半部分', 1)],
    gaps: [{ start: 800, end: 850, reason: '模型提前结束，重新转写后仍未覆盖' }] }, 1080)
  const filled = { engine: 'moss', model: 'm', language: 'zh', window: { start: 800, end: 850 }, chunks: [{ index: 2, start: 800, end: 850, status: 'ok' }],
    segments: [seg(810, 820, 'c2:S01', '补转写出来的句子', 2)], leads: [], gaps: [] }
  const rerun = { engine: 'moss', model: 'm', language: 'zh', window: { start: 0, end: 540 }, chunks: [{ index: 0, start: 0, end: 540, status: 'ok' }], leads: [], gaps: [],
    segments: [seg(10, 20, 'c0:S01', '大家好今天我们讨论芯片出口', 0), seg(536, 540, 'c0:S02', '跨过分段开始的半句', 0)] }
  const opening = ['大家好今天我们讨论芯片出口', '跨过分段开始的完整句子', '这一段的后半部分']
  assert.deepEqual(mergeTranscript(first, rerun, 2000).segments.map(s => s.text), opening)
  assert.deepEqual(mergeTranscript(mergeTranscript(first, filled, 2000), rerun, 2000).segments.map(s => s.text), [...opening, '补转写出来的句子'])
})

/** 一段 240 秒的两人对话。每次转写只返回送来的音频里的句子，按送来的音频截断跨边界的句子，编号在每次转写里重新分配。 */
const SCRIPT = [
  [5, 15, 'A', '大家好今天我们讨论芯片出口'], [20, 30, 'B', '谢谢邀请我先介绍一下背景'],
  [62, 70, 'A', '你告诉我你数过每一块芯片吗'], [72, 78, 'B', '我们有完整的出货记录'], [79, 86, 'A', '那么记录在哪里可以查到'],
  [100, 110, 'B', '记录在年度报告里都公开了'], [142, 150, 'A', '年度报告我们都看过了'], [152, 158, 'B', '那您还有什么疑问呢'],
  [170, 180, 'A', '我的问题是数字对不上'], [200, 210, 'B', '我们可以会后核对'],
]

/** 转写流程的脚手架：分段上限 100 秒、重叠 20 秒，假引擎标注说话人。fail 返回 true 的分段转写失败。 */
async function flow({ durationSec = 240, script = SCRIPT, fail = () => false, silence = async () => [{ start: 212, end: 240 }] } = {}) {
  const { MediaLens } = await import('../lib/service.js')
  const { resolveConfig } = await import('../lib/dsh-config.js')
  const { Cache } = await import('../lib/cache.js')
  const { MemoryStore } = await import('./support/memory-store.js')
  const windows = []
  const io = {
    withSource: async (_path, _scope, fn) => fn({ path: '/work/a.wav', localPath: '/private/input.wav', sha256: 'abc', sizeBytes: 100 }),
    probe: async () => ({ durationSec, hasAudio: true, hasVideo: false, audioStreams: [{ index: 1 }], videoStreams: [], subtitleStreams: [] }),
    silence,
    withAudio: async (_src, span, fn) => { windows.push([span.start, span.end]); return fn('/private/audio.wav') },
    withLock: async (_key, _signal, fn) => fn(),
    export: async () => ({ json: '/cache/manifest.json', markdown: '/cache/timeline.md', srt: '/cache/transcript.srt', transcript: '/cache/transcript.md' }),
  }
  const config = resolveConfig({ asr: { moss: { chunkSeconds: 100 } }, audio: { speakerOverlapSeconds: 20 } })
  const lens = new MediaLens({ config, cache: new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 100000, maxBytes: 1000000 }), io })
  let call = 0
  lens.registerAsr({ id: 'moss', location: 'local', model: 'fake', speakers: () => true, transcribe: async ({ chunk }) => {
    if (fail(chunk)) throw Error('提供方暂时出错')
    // 每次转写的编号顺序不同：第二次调用里 A 是 S02、B 是 S01。
    const label = call++ % 2 === 0 ? { A: 'S01', B: 'S02' } : { A: 'S02', B: 'S01' }
    const segments = script.filter(([start, end]) => end > chunk.start && start < chunk.end).map(([start, end, who, text]) => {
      const cut = Math.min(end, chunk.end)
      return { start: start - chunk.start, end: cut - chunk.start, speaker: label[who], text: cut < end ? Array.from(text).slice(0, 5).join('') : text }
    })
    return { timing: 'model', segments }
  } })
  return { lens, windows, config }
}

test('转写流程：标注说话人的引擎每段多转写前 20 秒，正文每句只出现一次，两人的编号在三段里一致', async () => {
  const { lens, windows } = await flow()
  const result = await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })
  const transcript = result.manifest.transcript
  assert.deepEqual(windows, [[0, 80], [60, 160], [140, 240]])
  assert.deepEqual(transcript.chunks.map(c => [c.start, c.end, c.lead]), [[0, 80, undefined], [80, 160, 20], [160, 240, 20]])
  assert.deepEqual(transcript.segments.map(s => s.text), SCRIPT.map(line => line[3]))
  assert.deepEqual(transcript.segments.map(s => s.speaker), SCRIPT.map(line => (line[2] === 'A' ? 'S1' : 'S2')))
  assert.deepEqual(transcript.speakerAlignment.boundaries, [{ at: 80, lead: true, linked: 2 }, { at: 160, lead: true, linked: 2 }])
  // 重叠部分的 4 句，加上第一段在 80 秒处截断、被第二段完整那句替换掉的半句。
  assert.deepEqual(transcript.leads.map(s => s.text), ['你告诉我你数过每一块芯片吗', '我们有完整的出货记录', '那么记录在', '年度报告我们都看过了', '那您还有什么疑问呢'])
  const { exportTimeline } = await import('../lib/timeline.js')
  assert.match(exportTimeline(result.manifest).markdown, /说话人编号已按相邻分段重叠部分的句子统一，同一说话人可能有多个编号。/)
})

test('仅探测的段数和预计耗时算上分段之间重叠多转写的部分', async () => {
  const { lens, config } = await flow({ durationSec: 400 })
  const plan = (await lens.probe({ path: '/work/a.wav' }, { cwd: '/work' })).plans.find(plan => plan.transcript.engine === 'moss').transcript
  // 每段 80 秒（100 减去重叠 20 秒）共 5 段，第二段起每段多转写 20 秒：实际转写 400 + 4 × 20 = 480 秒。
  assert.equal(plan.chunks, 5)
  assert.equal(plan.estimatedSeconds, 480 * config.asr.moss.estimatedRealtimeFactor)
})

test('转写流程：中间一段转写失败，再次调用重试时也带重叠部分，补齐后编号在三段里一致', async () => {
  let broken = true
  const { lens, windows } = await flow({ fail: chunk => broken && chunk.start === 60 && chunk.end === 160 })
  const first = (await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })).manifest.transcript
  assert.deepEqual(first.chunks.map(c => c.status), ['ok', 'failed', 'ok'])
  broken = false
  windows.length = 0
  const second = (await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })).manifest.transcript
  // 只重试失败的那一段；上一段已有带说话人编号的转写，音频从它的末尾 20 秒开始。
  assert.deepEqual(windows, [[60, 160]])
  assert.deepEqual(second.segments.map(s => s.text), SCRIPT.map(line => line[3]))
  assert.deepEqual(second.segments.map(s => s.speaker), SCRIPT.map(line => (line[2] === 'A' ? 'S1' : 'S2')))
  assert.deepEqual(second.speakerAlignment.boundaries, [{ at: 80, lead: true, linked: 2 }, { at: 160, lead: true, linked: 2 }])
  assert.deepEqual(second.gaps, [])
})

test('转写流程：中间一段整段静音时，下一段不重叠，保留段内编号', async () => {
  // 80–160 秒整段静音：按 80 秒切出来的第二段是静音分段，第三段开头没有可重叠的上一段。
  const { lens, windows } = await flow({ silence: async () => [{ start: 80, end: 160 }, { start: 212, end: 240 }] })
  const transcript = (await lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })).manifest.transcript
  assert.deepEqual(transcript.chunks.map(c => [c.start, c.end, c.status, c.lead]), [[0, 80, 'ok', undefined], [80, 160, 'silent', undefined], [160, 240, 'ok', undefined]])
  assert.deepEqual(windows, [[0, 80], [160, 240]])
  // 两个有声分段之间隔着静音分段，没有重叠部分：保留段内编号，不生成统一编号的记录。
  assert.ok(transcript.segments.every(s => s.speaker.startsWith('c')))
  assert.equal(transcript.speakerAlignment, undefined)
})

/** 两人访谈：第一段 S01 是主持人、S02 是嘉宾；第二段 S01 是嘉宾、S02 是主持人。重叠部分（480–540 秒）只有嘉宾说话。 */
function interview({ extra = [], leadText = '这个问题我想了很久一直没有答案' } = {}) {
  const segments = [
    seg(10, 20, 'c0:S01', '欢迎收听今天的节目', 0),
    seg(30, 40, 'c0:S02', '谢谢主持人我先说两句', 0),
    seg(490, 500, 'c0:S02', '这个问题我想了很久一直没有答案', 0),
    seg(560, 570, 'c1:S01', '后来我换了一个思路', 1),
    seg(600, 610, 'c1:S02', '那您具体是怎么做的', 1),
    ...extra,
  ]
  return { segments, leads: [seg(489.5, 500.5, 'c1:S01', leadText, 1)] }
}

test('feat#300 两人对话：重叠部分只对上嘉宾时，主持人按排除法也统一成一个编号，边界记 inferred', () => {
  const { segments, leads } = interview()
  const { segments: aligned, alignment } = alignSpeakers(segments, leads, chunks)
  assert.deepEqual(aligned.map(s => s.speaker), ['S1', 'S2', 'S2', 'S2', 'S1'])
  assert.deepEqual(alignment, { boundaries: [{ at: 540, lead: true, linked: 1, inferred: 1 }] })
})

test('feat#300 有一段出现第三个编号就不推断；一对都没对上的边界也不推断', () => {
  const three = interview({ extra: [seg(700, 710, 'c1:S03', '我补充一点', 1)] })
  const withThird = alignSpeakers(three.segments, three.leads, chunks)
  assert.deepEqual(withThird.segments.map(s => s.speaker), ['S1', 'S2', 'S2', 'S2', 'S3', 'S4'])
  assert.deepEqual(withThird.alignment, { boundaries: [{ at: 540, lead: true, linked: 1 }] })
  const unmatched = interview({ leadText: '完全不同的一句话说的是别的事情' })
  const none = alignSpeakers(unmatched.segments, unmatched.leads, chunks)
  assert.deepEqual(none.segments.map(s => s.speaker), ['S1', 'S2', 'S2', 'S3', 'S4'])
  assert.deepEqual(none.alignment, { boundaries: [{ at: 540, lead: true, linked: 0 }] })
})

test('feat#300 只看整份：第三个人出现在别的分段，前两段之间也不推断', () => {
  const threeChunks = [...chunks, { index: 2, start: 1080, end: 1620, status: 'ok', lead: 60 }]
  const { segments, leads } = interview({ extra: [
    seg(1100, 1110, 'c2:S01', '我们换个话题', 2),
    seg(1120, 1130, 'c2:S02', '好的', 2),
    seg(1140, 1150, 'c2:S03', '我也来说一句', 2),
  ] })
  const { alignment } = alignSpeakers(segments, leads, threeChunks)
  assert.deepEqual(alignment.boundaries, [{ at: 540, lead: true, linked: 1 }, { at: 1080, lead: true, linked: 0 }])
})

test('分段边界中点相交但文字不同的发言都保留在正文', () => {
  const segments = [seg(535, 540, 'c0:S01', '同事说今天改期', 0), seg(534, 544, 'c1:S01', '请把会议材料发给我', 1)]
  const result = mergeTranscript(undefined, { window: { start: 0, end: 1080 }, chunks, segments, gaps: [] }, 1080)
  assert.deepEqual(result.segments.map(s => s.text).sort(), segments.map(s => s.text).sort())
  assert.deepEqual(result.leads, [])
})

test('短尾段只有重叠部分的句子时标记新区间缺失，再次转写补齐', async () => {
  const script = [[75, 80, 'A', '上一段的话']]
  const { lens } = await flow({ durationSec: 88, script, silence: async () => [] })
  const transcribe = () => lens.transcribe({ path: '/work/a.wav' }, { cwd: '/work' })
  const first = await transcribe()
  assert.equal(first.processingComplete, false)
  assert.deepEqual(first.manifest.transcript.gaps.map(g => [g.start, g.end]), [[80, 88]])
  script.push([81, 88, 'A', '重新识别的尾声'])
  const second = await transcribe()
  assert.equal(second.processingComplete, true)
  assert.equal(second.manifest.transcript.segments.at(-1).text, '重新识别的尾声')
})
