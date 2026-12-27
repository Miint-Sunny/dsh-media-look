import test from 'node:test'
import assert from 'node:assert/strict'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { LookError } from '../../lib/look/errors.js'
import { createDshModels, deriveKeyRef } from '../../lib/look/dsh-models.js'

const defaultConfig = (raw = {}) => createConfig(Schema).resolveConfig(raw)

function catalogEntries() {
  return [
    {
      provider: 'google',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'google'],
      defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
      nativeAuth: { env: ['GEMINI_API_KEY'] },
    },
    {
      provider: 'openai',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openai'],
      defaultBaseURL: 'https://api.openai.com/v1',
      nativeAuth: { env: ['OPENAI_API_KEY'] },
    },
    {
      provider: 'openai-codex',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openai-codex'],
      defaultBaseURL: 'https://chatgpt.com/backend-api',
      nativeAuth: { env: [] },
    },
    {
      provider: 'xiaomi',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'xiaomi'],
      defaultBaseURL: 'https://api.xiaomimimo.com/v1',
      nativeAuth: { env: ['XIAOMI_API_KEY'] },
    },
    {
      provider: 'xiaomi-token-plan-cn',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'xiaomi-token-plan-cn'],
      defaultBaseURL: 'https://token-plan-cn.xiaomimimo.com/v1',
      nativeAuth: { env: ['XIAOMI_TOKEN_PLAN_CN_API_KEY'] },
    },
    {
      provider: 'xiaomi-token-plan-sgp',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'xiaomi-token-plan-sgp'],
      defaultBaseURL: 'https://token-plan-sgp.xiaomimimo.com/v1',
      nativeAuth: { env: ['XIAOMI_TOKEN_PLAN_SGP_API_KEY'] },
    },
    {
      provider: 'xiaomi-token-plan-ams',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'xiaomi-token-plan-ams'],
      defaultBaseURL: 'https://token-plan-ams.xiaomimimo.com/v1',
      nativeAuth: { env: ['XIAOMI_TOKEN_PLAN_AMS_API_KEY'] },
    },
  ]
}

function makeHost({ providers = {}, keys = {}, models = {}, entries = catalogEntries(), activeProviders, throwLlm, throwSettings, throwCredentials } = {}) {
  const resolveCalls = []
  const describeCalls = []
  const setCalls = []
  const unsetCalls = []
  const credMap = new Map(Object.entries(keys))

  const llm = {
    listConfigurableProviders: () => { if (throwLlm) throw throwLlm; return entries },
    listProviders: () => (activeProviders ?? Object.keys(providers)).map(id => ({ id })),
    listModels: async route => models[route] ?? [],
  }
  const settings = {
    describe: () => {
      if (throwSettings) throw throwSettings
      const googleEntry = entries.find(e => e.provider === 'google')
      const ns = googleEntry?.settingsNs ?? 'llm-pi-ai'
      return [{ ns, value: { providers } }]
    },
  }
  const credentials = {
    describe: async ref => {
      describeCalls.push(ref)
      if (throwCredentials) throw throwCredentials
      return { configured: credMap.has(ref) && credMap.get(ref) !== '', writable: true }
    },
    resolve: async ref => {
      resolveCalls.push(ref)
      if (throwCredentials) throw throwCredentials
      return credMap.has(ref) ? { value: credMap.get(ref), source: 'env' } : undefined
    },
    set: async (ref, value) => {
      setCalls.push([ref, value])
      if (throwCredentials) throw throwCredentials
      credMap.set(ref, value)
    },
    unset: async ref => {
      unsetCalls.push(ref)
      if (throwCredentials) throw throwCredentials
      credMap.delete(ref)
    },
  }
  return {
    llm,
    settings,
    credentials,
    credMap,
    resolveCalls,
    describeCalls,
    setCalls,
    unsetCalls,
    dsh: createDshModels({ llm: () => llm, settings: () => settings, credentials: () => credentials, credentialRef: name => name }),
  }
}

test('deriveKeyRef 与 DSH 模型页命名规则一致', () => {
  assert.equal(deriveKeyRef('google'), 'GOOGLE_API_KEY')
  assert.equal(deriveKeyRef('openai'), 'OPENAI_API_KEY')
  assert.equal(deriveKeyRef('xiaomi'), 'XIAOMI_API_KEY')
  assert.equal(deriveKeyRef('xiaomi-token-plan-cn'), 'XIAOMI_TOKEN_PLAN_CN_API_KEY')
})

test('凭据查找遵循 显式 apiKeyEnv > 派生名 > nativeAuth.env，且写死 apiKeyEnv 时不回退；不匹配 openai-codex', async () => {
  // 1) 显式 apiKeyEnv 已配置
  const explicitHit = makeHost({
    providers: {
      google: { apiKeyEnv: 'CUSTOM_GOOGLE_KEY' },
      'openai-codex': {},
    },
    keys: { CUSTOM_GOOGLE_KEY: 'gk-explicit', OPENAI_API_KEY: 'ok-unused' },
  })
  const explicitKey = await explicitHit.dsh.resolveKey('gemini', defaultConfig())
  assert.equal(explicitKey.name, 'CUSTOM_GOOGLE_KEY')
  assert.equal(explicitKey.value, 'gk-explicit')
  assert.equal(explicitKey.baseURL, 'https://generativelanguage.googleapis.com/v1beta')
  const cloudOaiCodex = await explicitHit.dsh.readCloud(defaultConfig())
  assert.equal(cloudOaiCodex.asr.find(r => r.engine === 'openai').state, 'not_added')

  // 2) 显式 apiKeyEnv 未配置，哪怕 GOOGLE_API_KEY 和 GEMINI_API_KEY 存在也必须返回 unset，不能回退
  const explicitMiss = makeHost({
    providers: { google: { apiKeyEnv: 'CUSTOM_MISSING' } },
    keys: { GOOGLE_API_KEY: 'gk-derived', GEMINI_API_KEY: 'gk-native' },
  })
  const missKey = await explicitMiss.dsh.resolveKey('gemini', defaultConfig())
  assert.equal(missKey.name, 'CUSTOM_MISSING')
  assert.equal(missKey.value, undefined)
  const missCloud = await explicitMiss.dsh.readCloud(defaultConfig())
  assert.equal(missCloud.asr.find(r => r.engine === 'gemini').state, 'unset')

  // 3) 未写 apiKeyEnv 时，先查派生名 GOOGLE_API_KEY，再查 nativeAuth.env GEMINI_API_KEY
  const derivedHit = makeHost({
    providers: { google: {} },
    keys: { GOOGLE_API_KEY: 'gk-derived', GEMINI_API_KEY: 'gk-native' },
  })
  assert.equal((await derivedHit.dsh.resolveKey('gemini', defaultConfig())).name, 'GOOGLE_API_KEY')
  assert.equal((await derivedHit.dsh.resolveKey('gemini', defaultConfig())).where, 'DSH「模型」页中 Google（Gemini）的 API 密钥')

  const nativeHit = makeHost({
    providers: { google: {} },
    keys: { GEMINI_API_KEY: 'gk-native' },
  })
  const nk = await nativeHit.dsh.resolveKey('gemini', defaultConfig())
  assert.equal(nk.name, 'GEMINI_API_KEY')
  assert.equal(nk.value, 'gk-native')
})

test('接口地址优先取 profile.baseURL，留空用目录默认；settingsNs/settingsPath 从 listConfigurableProviders 读取不写死', async () => {
  const customEntries = [{
    provider: 'openai',
    settingsNs: 'custom-llm-ns',
    settingsPath: ['nested', 'accounts', 'oai'],
    defaultBaseURL: 'https://default-oai.example/v1',
    nativeAuth: { env: ['OPENAI_API_KEY'] },
  }]
  const settings = { describe: () => [{ ns: 'custom-llm-ns', value: { nested: { accounts: { oai: { baseURL: '  https://proxy-oai.example/v1  ' } } } } }] }
  const llm = { listConfigurableProviders: () => customEntries, listProviders: () => [{ id: 'openai' }], listModels: async () => [] }
  const credentials = { describe: async ref => ({ configured: ref === 'OPENAI_API_KEY' }), resolve: async ref => ({ value: ref === 'OPENAI_API_KEY' ? 'sk-custom' : undefined }) }
  const dsh = createDshModels({ llm: () => llm, settings: () => settings, credentials: () => credentials, credentialRef: x => x })
  const resolved = await dsh.resolveKey('openai', defaultConfig())
  assert.equal(resolved.baseURL, 'https://proxy-oai.example/v1')
  assert.equal(resolved.value, 'sk-custom')

  // 清空 custom baseURL 后自动回退目录默认地址
  settings.describe = () => [{ ns: 'custom-llm-ns', value: { nested: { accounts: { oai: { baseURL: '   ' } } } } }]
  assert.equal((await dsh.resolveKey('openai', defaultConfig())).baseURL, 'https://default-oai.example/v1')
})

test('MiMo 支持 Token Plan 多路由及 endpoint_mismatch 检查；优先选择无误的可用路由', async () => {
  // 1) 普通 xiaomi 路由配 tp- 密钥但仍用默认按量地址 → configured + tokenPlan:true + problem: endpoint_mismatch
  const mismatch = makeHost({
    providers: { xiaomi: {} },
    keys: { XIAOMI_API_KEY: 'tp-fake-mimo' },
  })
  const mismatchRow = (await mismatch.dsh.readCloud(defaultConfig())).asr.find(r => r.engine === 'mimo')
  assert.deepEqual({ state: mismatchRow.state, tokenPlan: mismatchRow.tokenPlan, problem: mismatchRow.problem }, { state: 'configured', tokenPlan: true, problem: 'endpoint_mismatch' })

  // 2) 普通 xiaomi 路由改了自定义 Token Plan baseURL → 无 mismatch
  const customUrl = makeHost({
    providers: { xiaomi: { baseURL: 'https://token-plan-cn.xiaomimimo.com/v1' } },
    keys: { XIAOMI_API_KEY: 'tp-fake-mimo' },
  })
  const customRow = (await customUrl.dsh.readCloud(defaultConfig())).asr.find(r => r.engine === 'mimo')
  assert.equal(customRow.tokenPlan, true)
  assert.equal(customRow.problem, undefined)

  // 3) 同时添加了 xiaomi（mismatch）和 xiaomi-token-plan-cn（可用无误）→ 选中 xiaomi-token-plan-cn
  const dual = makeHost({
    providers: { xiaomi: {}, 'xiaomi-token-plan-cn': {} },
    keys: { XIAOMI_API_KEY: 'tp-old', XIAOMI_TOKEN_PLAN_CN_API_KEY: 'tp-cn-good' },
  })
  const dualRow = (await dual.dsh.readCloud(defaultConfig())).asr.find(r => r.engine === 'mimo')
  assert.equal(dualRow.state, 'configured')
  assert.equal(dualRow.tokenPlan, true)
  assert.equal(dualRow.problem, undefined)
  const resolved = await dual.dsh.resolveKey('mimo', defaultConfig())
  assert.equal(resolved.name, 'XIAOMI_TOKEN_PLAN_CN_API_KEY')
  assert.equal(resolved.value, 'tp-cn-good')
  assert.equal(resolved.baseURL, 'https://token-plan-cn.xiaomimimo.com/v1')
})

test('readCloud 对 OpenAI、Gemini、MOSS Pro 只调 credentials.describe 不调 resolve；仅在 MiMo configured 时 resolve 测 Token Plan', async () => {
  const host = makeHost({
    providers: { xiaomi: {}, openai: {}, google: {} },
    keys: { XIAOMI_API_KEY: 'payg-key', OPENAI_API_KEY: 'oai-secret', GOOGLE_API_KEY: 'gem-secret', MOSS_API_KEY: 'moss-secret' },
  })
  const cloud = await host.dsh.readCloud(defaultConfig())
  assert.equal(cloud.asr.find(r => r.engine === 'openai').state, 'configured')
  assert.equal(cloud.asr.find(r => r.engine === 'gemini').state, 'configured')
  assert.equal(cloud.asr.find(r => r.engine === 'moss-pro').state, 'configured')
  assert.deepEqual(host.resolveCalls, ['XIAOMI_API_KEY'])
  assert.equal(cloud.asr.find(r => r.engine === 'mimo').tokenPlan, false)
})

test('模型服务或设置服务不可用时带 cloud.error 且各提供方 state 为 unavailable；凭据服务不可用时不设 cloud.error 但状态为 unavailable', async () => {
  const brokenLlm = makeHost({ throwLlm: Error('llm down') })
  const llmRes = await brokenLlm.dsh.readCloud(defaultConfig())
  assert.ok(typeof llmRes.error === 'string' && llmRes.error.length > 0)
  assert.ok(llmRes.asr.every(r => r.models.length > 0))
  assert.ok(llmRes.asr.filter(r => r.kind === 'model').every(r => r.state === 'unavailable'))
  assert.ok(llmRes.ocr.every(r => r.state === 'unavailable' && r.models.length >= 1))

  const brokenSettings = makeHost({ throwSettings: Error('settings down') })
  const settingsRes = await brokenSettings.dsh.readCloud(defaultConfig())
  assert.ok(typeof settingsRes.error === 'string' && settingsRes.error.length > 0)
  assert.ok(settingsRes.ocr.every(r => r.state === 'unavailable'))

  const brokenCreds = makeHost({ providers: { xiaomi: {}, google: {}, openai: {} }, throwCredentials: Error('creds down') })
  const credsRes = await brokenCreds.dsh.readCloud(defaultConfig())
  assert.equal(credsRes.error, undefined)
  assert.ok(credsRes.asr.every(r => r.state === 'unavailable'))
  assert.ok(credsRes.ocr.every(r => r.state === 'unavailable'))
  assert.equal(credsRes.asr.find(r => r.engine === 'moss-pro').kind, 'own')
  assert.equal(credsRes.asr.find(r => r.engine === 'moss-pro').credential, 'MOSS_API_KEY')
})

test('OCR 模型列表：推荐排第一并标明 onModelPage，后跟支持图片的模型；选中模型失效或不支持图片时回退推荐模型并按推荐价计费', async () => {
  const host = makeHost({
    providers: { google: {}, openai: {} },
    keys: { GOOGLE_API_KEY: 'gk', OPENAI_API_KEY: 'ok' },
    models: {
      google: [
        { provider: 'google', id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', inputModalities: ['text', 'image'] },
        { provider: 'google', id: 'gemini-text-only', name: 'Gemini Text', inputModalities: ['text'] },
        { provider: 'google', id: 'gemini-experimental-vision', name: 'Gemini Exp Vision', inputModalities: ['image'] },
        { provider: 'google', id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite', inputModalities: ['text', 'image'] },
      ],
      openai: [
        // 目录里故意不含 gpt-6.1-terra，也不含已配置的 gpt-6.1-sol（被删）
        { provider: 'openai', id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', inputModalities: ['text', 'image'] },
        { provider: 'openai', id: 'gpt-text', name: 'GPT Text', inputModalities: ['text'] },
      ],
    },
  })
  const cfg = defaultConfig({ ocr: { cloud: { gemini: { model: 'gemini-3.5-flash' }, openai: { model: 'gpt-6.1-sol' } } } })
  const cloud = await host.dsh.readCloud(cfg)

  const gOcr = cloud.ocr.find(r => r.engine === 'gemini')
  assert.equal(gOcr.recommended, 'gemini-3.1-flash-lite')
  assert.equal(gOcr.effective, 'gemini-3.5-flash')
  assert.equal(gOcr.models[0].id, 'gemini-3.1-flash-lite')
  assert.equal(gOcr.models[0].onModelPage, true)
  assert.equal(gOcr.models[0].yuanPerPage, 0.02)
  assert.equal(gOcr.models.some(m => m.id === 'gemini-text-only'), false)
  assert.equal(gOcr.models.find(m => m.id === 'gemini-experimental-vision').yuanPerPage, null)
  assert.equal(gOcr.models.find(m => m.id === 'gemini-3.5-flash').yuanPerPage, 0.24)

  const oOcr = cloud.ocr.find(r => r.engine === 'openai')
  assert.equal(oOcr.recommended, 'gpt-6.1-terra')
  assert.equal(oOcr.effective, 'gpt-6.1-terra')
  assert.equal(oOcr.models[0].id, 'gpt-6.1-terra')
  assert.equal(oOcr.models[0].onModelPage, false)
  assert.equal(oOcr.models[0].yuanPerPage, 0.15)
  assert.deepEqual(oOcr.models.slice(1).map(m => m.id), ['gpt-5.4-mini'])

  // 运行时 resolveOcr：Gemini 用选中模型和 0.24，OpenAI 回退到 gpt-6.1-terra 和 0.15
  const rGem = await host.dsh.resolveOcr('gemini', cfg)
  assert.deepEqual({ model: rGem.model, yuanPerPage: rGem.yuanPerPage, fallback: rGem.fallback }, { model: 'gemini-3.5-flash', yuanPerPage: 0.24, fallback: false })
  const rOai = await host.dsh.resolveOcr('openai', cfg)
  assert.deepEqual({ model: rOai.model, yuanPerPage: rOai.yuanPerPage, fallback: rOai.fallback }, { model: 'gpt-6.1-terra', yuanPerPage: 0.15, fallback: true })

  // 如果 gemini-3.5-flash 变得只收 text 不收 image，也必须回退到推荐模型
  host.llm.listModels = async route => route === 'google' ? [{ provider: 'google', id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', inputModalities: ['text'] }] : []
  const textFallback = await host.dsh.resolveOcr('gemini', cfg)
  assert.equal(textFallback.model, 'gemini-3.1-flash-lite')
  assert.equal(textFallback.yuanPerPage, 0.02)
  assert.equal(textFallback.fallback, true)
})

test('MOSS Pro 走 DSH 凭据服务读写与移除，异常不泄露密钥原文', async () => {
  const cfg = defaultConfig({ asr: { 'moss-pro': { apiKeyEnv: 'CUSTOM_MOSS_KEY' } } })
  const host = makeHost()
  assert.equal((await host.dsh.readCloud(cfg)).asr.find(r => r.engine === 'moss-pro').state, 'unset')
  assert.equal((await host.dsh.readCloud(cfg)).asr.find(r => r.engine === 'moss-pro').credential, 'CUSTOM_MOSS_KEY')

  await host.dsh.writeDshKeys({ set: { CUSTOM_MOSS_KEY: 'secret-moss-fixture' }, unset: [] })
  assert.deepEqual(host.setCalls, [['CUSTOM_MOSS_KEY', 'secret-moss-fixture']])
  assert.equal((await host.dsh.readCloud(cfg)).asr.find(r => r.engine === 'moss-pro').state, 'configured')
  const k = await host.dsh.resolveKey('moss-pro', cfg)
  assert.equal(k.name, 'CUSTOM_MOSS_KEY')
  assert.equal(k.value, 'secret-moss-fixture')
  assert.equal(k.where, 'media look 配置页中 MOSS Pro 的 API 密钥')
  assert.equal(k.baseURL, 'https://api.mosi.cn/v1')

  await host.dsh.writeDshKeys({ set: {}, unset: ['CUSTOM_MOSS_KEY'] })
  assert.deepEqual(host.unsetCalls, ['CUSTOM_MOSS_KEY'])
  assert.equal((await host.dsh.readCloud(cfg)).asr.find(r => r.engine === 'moss-pro').state, 'unset')

  const echoHost = makeHost({ throwCredentials: new LookError('bad_config', 'disk error near secret-moss-fixture') })
  await assert.rejects(echoHost.dsh.writeDshKeys({ set: { CUSTOM_MOSS_KEY: 'secret-moss-fixture' }, unset: [] }), error => {
    return error.code === 'bad_config' && !error.message.includes('secret-moss-fixture')
  })
})

test('只有小米国内 Token Plan 时，状态和转写都使用该线路的凭据和目录地址', async () => {
  const host = makeHost({ providers: { 'xiaomi-token-plan-cn': {} }, keys: { XIAOMI_TOKEN_PLAN_CN_API_KEY: 'tp-fixture-cn' } })
  const config = defaultConfig()
  const row = (await host.dsh.readCloud(config)).asr.find(r => r.engine === 'mimo')
  assert.equal(row.state, 'configured')
  assert.equal(row.tokenPlan, true)
  assert.equal(row.problem, undefined)
  const key = await host.dsh.resolveKey('mimo', config)
  assert.equal(key.value, 'tp-fixture-cn')
  assert.equal(key.baseURL, 'https://token-plan-cn.xiaomimimo.com/v1')
})

test('一个 OCR 目录读取失败时明确显示不可用，不能改用别的模型提交', async () => {
  const host = makeHost({ providers: { google: {}, openai: {} }, keys: { GOOGLE_API_KEY: 'fixture', OPENAI_API_KEY: 'fixture' } })
  host.llm.listModels = async route => {
    if (route === 'google') throw Error('provider failed')
    return []
  }
  const config = defaultConfig({ ocr: { cloud: { gemini: { model: 'gemini-3.5-flash' } } } })
  const page = await host.dsh.readCloud(config)
  assert.equal(page.ocr.find(r => r.engine === 'gemini').state, 'unavailable')
  assert.equal(page.asr.find(r => r.engine === 'gemini').state, 'configured')
  assert.equal(page.ocr.find(r => r.engine === 'openai').state, 'configured')
  await assert.rejects(host.dsh.resolveOcr('gemini', config), /模型/)
})

test('模型页显式指定的有效凭据名可以含 OAUTH 字样', async () => {
  const host = makeHost({ providers: { openai: { apiKeyEnv: 'TEAM_NOOAUTH_KEY' } }, keys: { TEAM_NOOAUTH_KEY: 'fixture' } })
  const result = await host.dsh.resolveKey('openai', defaultConfig())
  assert.equal(result.name, 'TEAM_NOOAUTH_KEY')
  assert.equal(result.value, 'fixture')
})
