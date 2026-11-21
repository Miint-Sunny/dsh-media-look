import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMoss, createMoss } from '../lib/asr/moss.js'
import { transcribeWithCoverage, speechWarnings } from '../lib/asr/index.js'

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
  await engine.transcribe({ audioPath: '/audio.wav', chunk: { start: 0, end: 600 }, config: { command: '/speech', maxTokensPerMinute: 700, timeoutSeconds: 900, model: 'int5' } })
  assert.deepEqual(calls[0].args.slice(0, 8), ['transcribe', '/audio.wav', '--engine', 'moss', '--backend', 'mlx', '--model', '/models/moss'])
  assert.ok(calls[0].args.includes('7000'))
  assert.deepEqual(calls[0].args.slice(-2), ['--kv-cache', 'fp16'])
  io.assertModel = async () => { throw Error('模型文件不完整') }
  await assert.rejects(engine.transcribe({ audioPath: '/audio.wav', chunk: { start: 0, end: 1 }, config: {} }), /不完整/)
  assert.equal(calls.length, 1)
})

test('尾部覆盖不足只重跑一次并把重跑时间偏移回原段', async () => {
  const starts = []
  const engine = { transcribe: async ({ chunk }) => { starts.push(chunk.start); return { timing: 'model', segments: [{ start: 0, end: 10, speaker: 'S01', text: '测试' }] } } }
  const io = { withAudio: async (_path, _chunk, action) => action('/tail.wav') }
  const result = await transcribeWithCoverage(engine, { audioPath: '/a.wav', chunk: { index: 0, start: 0, end: 60 }, config: {} }, { io, silence: [], toleranceSeconds: 15 })
  assert.equal(starts.length, 2)
  assert.deepEqual(result.segments.map(s => s.start), [0, 10])
  assert.deepEqual(result.gaps.map(g => [g.start, g.end]), [[20, 60]])
  assert.match(result.warnings.join(''), /重跑/)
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
