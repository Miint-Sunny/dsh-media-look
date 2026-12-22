import test from 'node:test'
import assert from 'node:assert/strict'
import { runAsrChain } from '../lib/asr/index.js'
import { resolveConfig } from '../lib/dsh-config.js'

test('中英日韩默认 MOSS，其他受支持欧洲语言默认 Parakeet', () => {
  const c = resolveConfig({})
  for (const language of ['zh', 'en', 'ja', 'ko']) assert.equal(c.languageDefaults[language] ?? c.defaultAsr, 'moss')
  assert.equal(c.languageDefaults.de, 'parakeet')
})

test('只有显式 fallback 才换引擎，并保留来源和原因', async () => {
  let secondary = 0
  const primary = { id: 'moss', location: 'local', transcribe: async () => { throw Error('本地失败') } }
  const backup = { id: 'parakeet', location: 'local', transcribe: async () => { secondary++; return { timing: 'chunk', segments: [{ start: 0, end: 20, text: 'Hello' }] } } }
  const request = { chunk: { start: 0, end: 20 }, audioPath: '/a.wav' }
  await assert.rejects(runAsrChain([primary], request, { config: resolveConfig({}), io: {}, silence: [] }), /本地失败/)
  assert.equal(secondary, 0)
  const result = await runAsrChain([primary, backup], request, { config: resolveConfig({}), io: {}, silence: [] })
  assert.equal(result.engine, 'parakeet')
  assert.match(result.warnings.join(''), /moss.*parakeet/)
  assert.equal(secondary, 1)
})

test('offlineOnly 拒绝降级到云端，取消也不会触发降级', async () => {
  let cloudCalls = 0
  const local = { id: 'moss', location: 'local', transcribe: async () => { throw Error('本地失败') } }
  const cloud = { id: 'mimo', location: 'cloud', transcribe: async () => { cloudCalls++; return {} } }
  await assert.rejects(runAsrChain([local, cloud], { chunk: { start: 0, end: 20 } }, { config: resolveConfig({ offlineOnly: true }), io: {}, silence: [] }), /offlineOnly/)
  assert.equal(cloudCalls, 0)
  const abort = new AbortController()
  local.transcribe = async () => { abort.abort(); throw Error('中止') }
  await assert.rejects(runAsrChain([local, cloud], { signal: abort.signal, chunk: { start: 0, end: 20 } }, { config: resolveConfig({}), io: {}, silence: [] }))
  assert.equal(cloudCalls, 0)
})

test('只用本机时直接调用降级链也不提交云端', async () => {
  let calls = 0
  const local = { id: 'moss', location: 'local', transcribe: async () => { throw Error('本机未完成') } }
  const cloud = { id: 'mimo', location: 'cloud', transcribe: async () => { calls++; throw Error('不应调用') } }
  const config = resolveConfig({ router: { runLocation: 'local' } })
  await assert.rejects(runAsrChain([local, cloud], { chunk: { start: 0, end: 20 } }, { config, io: {}, silence: [] }), /只用本机/)
  assert.equal(calls, 0)
})
