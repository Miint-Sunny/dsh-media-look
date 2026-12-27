/** 运行正式插件的 apply 和注册的 look 工具。宿主提供的 peer 用最小替身代替；llm、settings 和 credentials 替身模拟 DSH「模型」页，每次调用前切换路由与 API 地址。
 * 临时 config.json 里 dsh.keySource 为 file 时，插件应只读密钥文件，模型页的替身不被问到。 */
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
// 只由 entry-keys.test.js 带临时 MEDIA_LOOK_HOME 启动；没有它时 apply 会读写用户的真实配置和缓存。
if (!process.env.MEDIA_LOOK_HOME) { process.stderr.write('ocr-keys-dsh.mjs 只由 entry-keys.test.js 启动，需要临时 MEDIA_LOOK_HOME\n'); process.exit(2) }
const sharpUrl = pathToFileURL(createRequire(import.meta.url).resolve('sharp')).href
registerHooks({
  resolve(id, context, next) {
    if (id === 'sharp') return { url: sharpUrl, shortCircuit: true }
    const peers = { '@deepseek-ai/dsh-tools': 'export const defineTool = tool => tool', '@deepseek-ai/dsh-credentials': 'export const credentialRef = name => name' }
    if (Object.hasOwn(peers, id)) return { url: 'data:text/javascript,' + encodeURIComponent(peers[id]), shortCircuit: true }
    return next(id, context)
  },
})
const { apply } = await import('../../../lib/index.js')
const dir = process.env.MEDIA_LOOK_HOME, port = process.env.DSH_MODELS_PORT
const fromFile = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')).dsh?.keySource === 'file'
const registry = new Map(), routes = new Map(), dispose = [], asked = []
let currentProviders = {}, keyValues = {}
const llm = {
  listConfigurableProviders: () => [
    { provider: 'xiaomi', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'xiaomi'], defaultBaseURL: `http://127.0.0.1:${port}/default-unused/v1`, nativeAuth: { env: ['XIAOMI_API_KEY'] } },
    { provider: 'xiaomi-token-plan-cn', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'xiaomi-token-plan-cn'], defaultBaseURL: `http://127.0.0.1:${port}/models-p2/v1`, nativeAuth: { env: ['XIAOMI_TOKEN_PLAN_CN_API_KEY'] } },
    { provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], defaultBaseURL: 'https://api.openai.com/v1', nativeAuth: { env: ['OPENAI_API_KEY'] } },
    { provider: 'google', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'google'], defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta', nativeAuth: { env: ['GEMINI_API_KEY'] } },
  ],
  listProviders: () => Object.keys(currentProviders).map(id => ({ id })),
  listModels: async () => [],
}
const settings = { describe: () => [{ ns: 'llm-pi-ai', value: { providers: currentProviders } }] }
const credentials = {
  describe: async ref => ({ configured: Boolean(keyValues[ref]), writable: true }),
  resolve: async ref => { asked.push(ref); return keyValues[ref] ? { value: keyValues[ref], source: 'file' } : undefined },
  set: async (ref, value) => { keyValues[ref] = value },
  unset: async ref => { delete keyValues[ref] },
}
const questions = []
const services = { credentials, llm, settings, userQuestions: {
  async ask({questions:[question],signal}) {
    signal.throwIfAborted()
    questions.push(question)
    return {answers:[{id:question.id,selected:['允许']}]}
  },
} }
const ctx = {
  logger: { warn() {} },
  effect(fn) { dispose.push(fn()) },
  provide() { return () => {} },
  on() { return () => {} },
  inject(deps, fn) {
    if (Array.isArray(deps) && deps.includes('connection')) {
      fn({ connection: { fetch: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } } } })
    }
  },
  fiber: { restart: async () => {} },
  get(name) { return services[name] },
  tools: { register(spec) { registry.set(spec.name, spec); return () => registry.delete(spec.name) } },
}
try {
  await apply(ctx, {})
  if (process.env.REFUSED_TARGET) {
    // 提供方拒绝密钥：只查看一次，把结果交给测试核对。
    currentProviders = { google: { baseURL: `http://127.0.0.1:${port}/v1beta` } }
    keyValues = { GOOGLE_API_KEY: 'host-refused' }
    const data = await registry.get('look').execute({ target: process.env.REFUSED_TARGET, engine: 'gemini' }, { signal: new AbortController().signal })
    for (const fn of dispose.reverse()) await fn?.()
    process.stdout.write(JSON.stringify(data), () => process.exit(0))
    await new Promise(() => {})
  }
  const steps = [
    { providers: { xiaomi: { baseURL: `http://127.0.0.1:${port}/models-p1/v1` } }, keys: { XIAOMI_API_KEY: 'host-first' } },
    { providers: { 'xiaomi-token-plan-cn': {} }, keys: { XIAOMI_TOKEN_PLAN_CN_API_KEY: 'host-second' } },
  ]
  for (const [i, step] of steps.entries()) {
    await writeFile(join(dir, 'test-keys.env'), 'MIMO_API_KEY=file-' + i)
    currentProviders = step.providers
    keyValues = step.keys
    const data = await registry.get('look').execute({ target: join(dir, i + '.wav'), engine: 'mimo' }, { signal: new AbortController().signal })
    assert.match(JSON.stringify(data.material), /offline-fixture-text/)
  }
  assert.equal(questions.length,fromFile?0:1)
  if(!fromFile){
    assert.deepEqual(questions[0].options.map(item=>item.label),['允许','只用本机'])
    assert.match(questions[0].detail,/音频/)
    assert.match(questions[0].detail,/每日/)
    assert.match(questions[0].detail,/估算/)
    assert.match(questions[0].question,/127\.0\.0\.1/)
  }
  // 只看两次 look 问没问模型页；配置页两种来源的状态都要算（页面上切换时直接显示），读配置页时照样会问。
  assert.deepEqual([...new Set(asked)], fromFile ? [] : ['XIAOMI_API_KEY', 'XIAOMI_TOKEN_PLAN_CN_API_KEY'])

  const settingsRes = await (await routes.get('/api/media-look.settings').fetch(new Request('http://127.0.0.1:3091/api/media-look.settings', { headers: { host: '127.0.0.1:3091' } }))).json()
  assert.equal(settingsRes.ok, true)
  assert.equal('ocrPrices' in settingsRes.status, false)
  assert.equal(settingsRes.values['dsh.keySource'], fromFile ? 'file' : 'models')
  assert.deepEqual(settingsRes.fileCloud.asr.find(r => r.engine === 'mimo'), { engine: 'mimo', kind: 'file', credential: 'MIMO_API_KEY', state: 'configured', baseURL: `http://127.0.0.1:${port}/v1`, models: [{ id: 'mimo-v2.5-asr', yuanPerHour: 0.5 }] })
  if (fromFile) {
    const saved = await (await routes.get('/api/media-look.save').fetch(new Request('http://127.0.0.1:3091/api/media-look.save', {
      method: 'POST',
      headers: { host: '127.0.0.1:3091', 'content-type': 'application/json' },
      body: JSON.stringify({ version: settingsRes.version, changes: {}, keys: { set: { OPENAI_API_KEY: 'fixture-openai-secret' }, unset: [] } }),
    }))).json()
    assert.equal(saved.ok, true)
    assert.equal(saved.fileCloud.asr.find(r => r.engine === 'openai').state, 'configured')
    assert.equal(JSON.stringify(saved).includes('fixture-openai-secret'), false)
    process.exit(0)
  }
  assert.equal(settingsRes.cloud.asr.find(r => r.engine === 'moss-pro').state, 'unset')
  const saveRes = await (await routes.get('/api/media-look.save').fetch(new Request('http://127.0.0.1:3091/api/media-look.save', {
    method: 'POST',
    headers: { host: '127.0.0.1:3091', 'content-type': 'application/json' },
    body: JSON.stringify({ version: settingsRes.version, changes: { 'asr.openai.model': 'gpt-4o-transcribe-diarize' }, dshKeys: { set: { MOSS_API_KEY: 'fixture-moss-secret' }, unset: [] } }),
  }))).json()
  assert.equal(saveRes.ok, true)
  assert.equal(saveRes.applied.dshKeys, true)
  assert.equal(saveRes.values['asr.openai.model'], 'gpt-4o-transcribe-diarize')
  assert.equal(saveRes.cloud.asr.find(r => r.engine === 'moss-pro').state, 'configured')
  assert.equal(JSON.stringify(saveRes).includes('fixture-moss-secret'), false)
} finally {
  for (const fn of dispose.reverse()) await fn?.()
}
