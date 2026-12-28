import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMoss, createMoss } from '../lib/asr/moss.js'
import { runAsrChain, transcribeWithCoverage, speechWarnings } from '../lib/asr/index.js'

test('MOSS 只读取 Segments 段并识别退出码零的截断警告', () => {
  const result = parseMoss('加载模型\nText: 汇总\nSegments:\n  [0.48s-1.66s][S01] 你好\n  [2.00s-3.10s][S02] 请讲\nRTF: 0.2\n', 'Warning: generation stopped at max_tokens')
  assert.equal(result.timing, 'model')
  assert.deepEqual(result.segments, [{ start: 0.48, end: 1.66, speaker: 'S01', text: '你好' }, { start: 2, end: 3.1, speaker: 'S02', text: '请讲' }])
  assert.equal(result.truncated, true)
  assert.throws(() => parseMoss('下载失败', ''), /识别结果/)
})

test('MOSS 没有人声时只打印 Result 行，按没有识别出句子处理而不是失败', () => {
  const result = parseMoss('Transcribing offline with global context (fp16 KV cache)...\nResult: [31.01][S01][31.13]\n  Time: 0.30s, RTF: 0.010\n', '')
  assert.deepEqual(result.segments, [])
  assert.equal(result.timing, 'model')
  assert.match(result.warnings.join(''), /没有人声/)
})

test('MOSS 参数固定 MLX 和 FP16，模型不完整时绝不启动', async () => {
  const calls = []
  const io = { assertModel: async () => {}, runLocal: async (command, args, options) => { calls.push({ command, args, options }); return { stdout: 'Segments:\n[0s-1s][S01] 好', stderr: '' } } }
  const engine = createMoss({ io, modelDir: '/models/moss' })
  await engine.transcribe({ audioPath: '/audio.wav', chunk: { start: 0, end: 600 }, config: { command: '/speech', maxTokensPerMinute: 700, minTokens: 256, timeoutSeconds: 900, model: 'int5' } })
  assert.deepEqual(calls[0].args.slice(0, 8), ['transcribe', '/audio.wav', '--engine', 'moss', '--backend', 'mlx', '--model', '/models/moss'])
  assert.ok(calls[0].args.includes('7000'))
  assert.deepEqual(calls[0].args.slice(-2), ['--kv-cache', 'fp16'])
  assert.equal(calls[0].options.timeoutSetting, 'asr.moss.timeoutSeconds')
  io.assertModel = async () => { throw Error('模型文件不完整') }
  await assert.rejects(engine.transcribe({ audioPath: '/audio.wav', chunk: { start: 0, end: 1 }, config: {} }), /不完整/)
  assert.equal(calls.length, 1)
})

test('MOSS 的生成上限按时长折算并保底 minTokens：几秒的片段也给够一句的时间戳、说话人和正文', async () => {
  const caps = []
  const io = { assertModel: async () => {}, runLocal: async (_command, args) => { caps.push(Number(args[args.indexOf('--max-tokens') + 1])); return { stdout: 'Segments:\n[0.06s-1.90s][S01] 你告诉我你数过每一块芯片吗', stderr: '' } } }
  const engine = createMoss({ io, modelDir: '/models/moss' })
  const config = { command: '/speech', maxTokensPerMinute: 700, minTokens: 256, timeoutSeconds: 900 }
  const tail = await engine.transcribe({ audioPath: '/tail.wav', chunk: { start: 954.51, end: 956.45 }, config })
  await engine.transcribe({ audioPath: '/chunk.wav', chunk: { start: 0, end: 40 }, config })
  assert.deepEqual(caps, [256, 467])
  assert.equal(tail.segments.length, 1)
})

test('MOSS 达到生成上限时用两倍上限重跑整段一次，换成重跑的结果；重跑仍截断时照实说明，重跑失败保留第一次的结果', async () => {
  const truncated = { stdout: 'Segments:\n[0.00s-38.06s][S01] 好你现在在宣誓', stderr: 'Warning: generation stopped at maximumTokens' }
  const complete = { stdout: 'Segments:\n[0.00s-38.06s][S01] 好你现在在宣誓\n[38.10s-39.92s][S02] 你告诉我你数过每一块芯片吗', stderr: '' }
  const config = { command: '/speech', maxTokensPerMinute: 700, minTokens: 256, timeoutSeconds: 900 }
  const transcribe = async outputs => {
    const caps = []
    const io = { assertModel: async () => {}, runLocal: async (_command, args) => { caps.push(Number(args[args.indexOf('--max-tokens') + 1])); const next = outputs.shift(); if (next instanceof Error) throw next; return next } }
    return { caps, result: await createMoss({ io, modelDir: '/models/moss' }).transcribe({ audioPath: '/chunk.wav', chunk: { start: 916.45, end: 956.45 }, config }) }
  }
  const fixed = await transcribe([truncated, complete])
  assert.deepEqual(fixed.caps, [467, 934])
  assert.equal(fixed.result.truncated, false)
  assert.deepEqual(fixed.result.segments.map(s => s.text), ['好你现在在宣誓', '你告诉我你数过每一块芯片吗'])
  assert.equal(fixed.result.warnings[0], 'MOSS 达到生成上限，已用两倍上限重新转写该分段。')
  const still = await transcribe([truncated, truncated])
  assert.equal(still.result.truncated, true)
  assert.equal(still.result.warnings[0], 'MOSS 用两倍上限重新转写后仍达到生成上限，结果可能不完整。')
  assert.equal(still.caps.length, 2)
  const failed = await transcribe([truncated, Error('timeout')])
  assert.equal(failed.result.truncated, true)
  assert.deepEqual(failed.result.segments.map(s => s.text), ['好你现在在宣誓'])
  assert.ok(failed.result.warnings.includes('MOSS 用两倍上限重新转写失败，保留首次结果。'))
  const complete1 = await transcribe([complete])
  assert.deepEqual(complete1.caps, [467])
})

test('尾部覆盖不足只重跑一次并把重跑时间偏移回原段', async () => {
  const starts = []
  const engine = { transcribe: async ({ chunk }) => { starts.push(chunk.start); return { timing: 'model', segments: [{ start: 0, end: 10, speaker: 'S01', text: '测试' }] } } }
  const io = { withAudio: async (_path, _chunk, action) => action('/tail.wav') }
  const result = await transcribeWithCoverage(engine, { audioPath: '/a.wav', chunk: { index: 0, start: 0, end: 60 }, config: {} }, { io, silence: [], toleranceSeconds: 15 })
  assert.equal(starts.length, 2)
  assert.deepEqual(result.segments.map(s => s.start), [0, 10])
  assert.deepEqual(result.gaps.map(g => [g.start, g.end]), [[20, 60]])
  assert.match(result.warnings.join(''), /重新转写/)
})

test('引擎在分段音频结束后多写的句子不算覆盖：尾部没有转写出来时照常重新转写并记缺失区间', async () => {
  const starts = []
  // 真实的话到 30 秒为止，30–60 秒没有转写出来；引擎在音频结束后又多写了一句（开始于 60.5 秒，随后会丢弃）。重新转写的那一段什么也没有返回。
  const engine = { transcribe: async ({ chunk }) => {
    starts.push(chunk.start)
    return { timing: 'model', segments: chunk.start > 0 ? [] : [{ start: 0, end: 10, text: '第一句' }, { start: 20, end: 30, text: '第二句' }, { start: 60.5, end: 69, text: '多写的一句' }] }
  } }
  const io = { withAudio: async (_path, _chunk, action) => action('/tail.wav') }
  const result = await transcribeWithCoverage(engine, { audioPath: '/a.wav', chunk: { index: 0, start: 0, end: 60 }, config: {} }, { io, silence: [], toleranceSeconds: 15 })
  assert.deepEqual(starts, [0, 30])
  assert.deepEqual(result.gaps, [{ start: 30, end: 60, reason: '模型提前结束，重新转写后仍未覆盖' }])
})

test('尾部静音不触发重跑，疑似音乐与相邻重复只警告不删除', async () => {
  let calls = 0
  const engine = { transcribe: async () => { calls++; return { timing: 'model', segments: [{ start: 0, end: 10, text: '你好' }] } } }
  const result = await transcribeWithCoverage(engine, { audioPath: '/a.wav', chunk: { index: 0, start: 0, end: 60 } }, { silence: [{ start: 10, end: 60 }], toleranceSeconds: 15 })
  assert.equal(calls, 1)
  assert.equal(result.segments.length, 1)
})

test('疑似音乐按长而稀疏的句子标出，疑似重复只看相邻分段里四字以上的同一句', () => {
  const segments = [
    { start: 0, end: 60, text: '你好', chunk: 0 },
    { start: 60, end: 62, text: '谢谢大家观看！', chunk: 1 },
    { start: 62, end: 63, text: '嗯嗯', chunk: 1 },
    { start: 120, end: 122, text: '谢谢大家观看', chunk: 2 },
    { start: 122, end: 123, text: '嗯嗯', chunk: 2 },
  ]
  const warnings = speechWarnings(segments, { musicMinSeconds: 8, musicCharsPerSecond: 0.8 }).join('\n')
  assert.match(warnings, /疑似音乐：0 秒–60 秒/)
  assert.match(warnings, /疑似重复：「谢谢大家观看」在 60 秒 和 120 秒/)
  assert.doesNotMatch(warnings, /嗯嗯/)
})

test('引擎写出的句子都在分段音频结束之后：这一段记整段缺失区间，不当成没有声音的成功分段', async () => {
  const engine = { id: 'gemini', location: 'cloud', transcribe: async () => ({ timing: 'model', segments: [{ start: 60.5, end: 69, text: '多写的一句' }] }) }
  const config = { offlineOnly: false, asr: { gemini: { model: 'fake' } }, audio: { coverageToleranceSeconds: 15 } }
  const io = { withAudio: async (_path, _chunk, action) => action('/tail.wav') }
  const result = await runAsrChain([engine], { audioPath: '/a.wav', chunk: { index: 0, start: 0, end: 60 } }, { config, io, silence: [] })
  assert.deepEqual(result.gaps, [{ start: 0, end: 60, reason: '识别文字都在分段音频结束之后' }])
  assert.match(result.warnings.join(''), /句子时间都超出该段末尾/)
})
