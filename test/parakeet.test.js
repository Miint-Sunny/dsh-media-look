import test from 'node:test'
import assert from 'node:assert/strict'
import { parseParakeet, localManifestResponse, createParakeet } from '../lib/asr/parakeet.js'

test('Parakeet 只把 Result 行作为文字，时间精度为 chunk', () => {
  assert.deepEqual(parseParakeet('Loading model\nResult: Hello there.\n  Time: 0.1s, RTF: 0.01', 20), { timing: 'chunk', segments: [{ start: 0, end: 20, text: 'Hello there.' }], warnings: ['Parakeet CLI 只输出文字，时间按分段范围估计。'] })
  assert.throws(() => parseParakeet('Loading model\nError: failed', 20), /未返回识别结果/)
  assert.deepEqual(parseParakeet('Result: \n  Time: 0.1s, RTF: 0.01', 20).segments, [])
})

test('回环清单只回答固定模型的元数据，不提供下载、媒体或写接口', () => {
  const manifest = { model: 'owner/model', files: [{ type: 'file', path: 'config.json', size: 2 }] }
  assert.equal(localManifestResponse('GET', '/api/models/owner/model/tree/main?recursive=true', manifest).status, 200)
  for (const [method, url] of [['POST', '/api/models/owner/model/tree/main'], ['GET', '/owner/model/resolve/main/config.json'], ['GET', '/api/models/other/model/tree/main'], ['GET', '/../../secret']]) assert.equal(localManifestResponse(method, url, manifest).status, 403)
})

test('Parakeet 使用本地清单且模型不完整时不会启动识别', async () => {
  let calls = 0
  const io = { assertModel: async () => {}, withLocalManifest: async (manifest, work) => { assert.match(manifest.model, /Parakeet/); return work('http://127.0.0.1:12345') }, runLocal: async (_command, args, options) => { calls++; assert.equal(options.endpoint, 'http://127.0.0.1:12345'); assert.equal(options.timeoutSetting, 'asr.parakeet.timeoutSeconds'); assert.ok(args.includes('parakeet')); return { stdout: 'Result: Hello\n  Time: 0.1s' } } }
  const engine = createParakeet({ io, modelDir: '/models/parakeet', cacheRoot: '/cache' })
  const args = { audioPath: '/a.wav', chunk: { start: 0, end: 20 }, config: { command: '/speech', timeoutSeconds: 180 } }
  assert.equal((await engine.transcribe(args)).segments[0].end, 20)
  io.assertModel = async () => { throw Error('模型缺失') }
  await assert.rejects(engine.transcribe(args), /模型缺失/)
  assert.equal(calls, 1)
})
