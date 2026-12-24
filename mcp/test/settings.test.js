import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Schema from '@deepseek-ai/schemastery'
import { createSettings, EDITABLE } from '../../lib/look/settings.js'

async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), 'look-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const data = join(dir, '.media-look')
  await mkdir(data, { recursive: true })
  return { dir, data, file: join(data, 'config.json'), keys: join(data, 'private', 'keys.env'), env: { MEDIA_LOOK_HOME: data } }
}

test('没有配置文件时按默认值显示，密钥都未配置，没有上一版', async t => {
  const h = await home(t)
  const page = await createSettings({ home: h.dir, env: h.env, Schema }).read()
  assert.equal(page.values['router.cloudAsr'], 'gemini'); assert.equal(page.values['ocr.cloud.provider'], 'gemini'); assert.equal(page.values.offlineOnly, false)
  assert.equal(page.readOnly, false); assert.equal(page.hasPrevious, false); assert.deepEqual(page.overridden, [])
  assert.deepEqual(page.keys.map(k => [k.name, k.configured]), [['MIMO_API_KEY', false], ['OPENAI_API_KEY', false], ['GEMINI_API_KEY', false], ['MOSS_API_KEY', false]])
  assert.deepEqual(page.keys.find(k => k.name === 'GEMINI_API_KEY').uses, ['asr', 'ocr'])
  assert.equal('config' in page || 'content' in page, false)
})

test('保存只改给出的字段并留上一版；版本过期时拒绝覆盖，覆盖保存可以写；不在页面上的字段不收', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ download: { cookiesFile: '' }, router: { power: 'ac' } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const before = await settings.read()
  const after = await settings.save({ changes: { 'router.cloudAsr': 'gemini', 'cloud.maxCostPerDay': 5 }, version: before.version })
  assert.equal(after.values['router.cloudAsr'], 'gemini'); assert.equal(after.values['cloud.maxCostPerDay'], 5); assert.equal(after.hasPrevious, true)
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { download: { cookiesFile: '' }, router: { power: 'ac', cloudAsr: 'gemini' }, cloud: { maxCostPerDay: 5 } })
  await assert.rejects(settings.save({ changes: { offlineOnly: true }, version: before.version }), { code: 'conflict' })
  const forced = await settings.save({ changes: { offlineOnly: true }, version: before.version, force: true })
  assert.equal(forced.values.offlineOnly, true)
  await assert.rejects(settings.save({ changes: { keysFile: '/tmp/x' }, version: forced.version }), e => e.code === 'bad_config' && e.errors.keysFile.code === 'not_editable')
  const restored = await settings.restore({ version: forced.version })
  assert.equal(restored.values.offlineOnly, false); assert.equal(restored.values['router.cloudAsr'], 'gemini')
})

test('微博、小红书读取的三项能在配置页改：网站整组写入，未知网站和非正整数按字段报错，文件不变', async t => {
  const h = await home(t)
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const paths = ['web.social.enabled', 'web.social.sites', 'web.social.maxPerMinute']
  const before = await settings.read()
  assert.deepEqual(paths.map(path => before.values[path]), [false, [], 6])
  const after = await settings.save({ changes: { 'web.social.enabled': true, 'web.social.sites': ['weibo'], 'web.social.maxPerMinute': 3 }, version: before.version })
  assert.deepEqual(paths.map(path => after.values[path]), [true, ['weibo'], 3])
  const saved = { web: { social: { enabled: true, sites: ['weibo'], maxPerMinute: 3 } } }
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), saved)
  await assert.rejects(settings.save({ changes: { 'web.social.sites': ['twitter'], 'web.social.maxPerMinute': 0 }, version: after.version }),
    e => e.code === 'bad_config' && e.errors['web.social.sites'].code === 'invalid' && e.errors['web.social.maxPerMinute'].code === 'invalid')
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), saved)
})

test('数据目录里装着的 MCP 入口还不认识 web.social 时，配置页拒绝保存这几项并说明先更新安装包；更新后、或没装 MCP 入口时照常保存', async t => {
  const h = await home(t)
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const current = join(h.data, 'app', 'current')
  await mkdir(join(current, 'mcp'), { recursive: true })
  await writeFile(join(current, 'mcp/server.js'), '')
  const before = await settings.read()
  await assert.rejects(settings.save({ changes: { 'web.social.enabled': true, 'web.social.sites': ['weibo'], 'cloud.maxCostPerDay': 5 }, version: before.version }), e => {
    assert.equal(e.code, 'bad_config')
    assert.deepEqual(Object.keys(e.errors).sort(), ['web.social.enabled', 'web.social.sites'])
    assert.equal(e.errors['web.social.enabled'].code, 'mcp_outdated')
    assert.match(e.errors['web.social.sites'].message, /^先更新 MCP 安装包/)
    return true
  })
  await assert.rejects(readFile(h.file), { code: 'ENOENT' })
  // 别的字段照常保存。
  const other = await settings.save({ changes: { 'cloud.maxCostPerDay': 5 }, version: before.version })
  await mkdir(join(current, 'lib', 'look', 'web'), { recursive: true })
  await writeFile(join(current, 'lib', 'look', 'web', 'social.js'), '// 新版安装包\n')
  const updated = await settings.save({ changes: { 'web.social.enabled': true }, version: other.version })
  assert.equal(updated.values['web.social.enabled'], true)
  const bare = await home(t)
  const fresh = createSettings({ home: bare.dir, env: bare.env, Schema })
  assert.equal((await fresh.save({ changes: { 'web.social.enabled': true }, version: (await fresh.read()).version })).values['web.social.enabled'], true)
})

test('运行位置三项都能在配置页改；旧文件里的 ocr.layout.preference 按运行位置显示，保存时换成 runLocation', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ ocr: { layout: { preference: 'local', lighton: { timeoutSeconds: 300 } } } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const before = await settings.read()
  assert.deepEqual(['router.runLocation', 'ocr.runLocation', 'ocr.layout.runLocation'].map(path => before.values[path]), ['auto', 'auto', 'local'])
  const after = await settings.save({ changes: { 'router.runLocation': 'cloud', 'ocr.layout.runLocation': 'cloud' }, version: before.version })
  assert.deepEqual(['router.runLocation', 'ocr.runLocation', 'ocr.layout.runLocation'].map(path => after.values[path]), ['cloud', 'auto', 'cloud'])
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { ocr: { layout: { lighton: { timeoutSeconds: 300 }, runLocation: 'cloud' } }, router: { runLocation: 'cloud' } })
  await assert.rejects(settings.save({ changes: { 'ocr.runLocation': 'remote' }, version: after.version }), e => e.code === 'bad_config' && e.errors['ocr.runLocation'].code === 'invalid')
})

test('保存时把直接写在 ocr.layout 下的 LightOnOCR-3 字段挪进 ocr.layout.lighton，两处都写了的留 lighton 的值，生效的配置不变；页面以外的字段原样保留', async t => {
  const h = await home(t)
  const flat = { python: '~/venvs/vlm/bin/python', modelsDir: '/fixture/models/LightOn', maxTokens: 2048, temperature: 0, topP: 1, timeoutSeconds: 400 }
  await writeFile(h.file, JSON.stringify({ ocr: { layout: { enabled: false, ...flat, lighton: { maxTokens: 1024 } }, local: { idleSeconds: 60 } }, cache: { ttlDays: 7 } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const before = await settings.read()
  const effective = (await settings.resolved()).ocr
  assert.equal(effective.layout.lighton.maxTokens, 1024)
  const after = await settings.save({ changes: { 'cloud.maxCostPerDay': 5 }, version: before.version })
  assert.equal(after.values['cloud.maxCostPerDay'], 5)
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), {
    ocr: { layout: { enabled: false, lighton: { ...flat, maxTokens: 1024 } }, local: { idleSeconds: 60 } }, cache: { ttlDays: 7 }, cloud: { maxCostPerDay: 5 },
  })
  assert.deepEqual((await settings.resolved()).ocr, effective)
})

test('DSH 配置用旧写法写了 config.json 里也有的 LightOnOCR-3 字段时，生效的是 DSH 配置的值；保存无关字段前后不变', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ ocr: { layout: { maxTokens: 1024, lighton: { python: '/fixture/file/python' } } } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema, cordis: { ocr: { layout: { maxTokens: 2048, python: '/fixture/cordis/python' } } } })
  const before = await settings.read()
  const effective = (await settings.resolved()).ocr.layout
  assert.deepEqual([effective.lighton.maxTokens, effective.lighton.python], [2048, '/fixture/cordis/python'])
  await settings.save({ changes: { 'cloud.maxCostPerDay': 5 }, version: before.version })
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')).ocr, { layout: { lighton: { maxTokens: 1024, python: '/fixture/file/python' } } })
  assert.deepEqual((await settings.resolved()).ocr.layout, effective)
})

test('DSH 配置里只写 `lighton:` 或 `layout:`（null）时，不算覆盖，config.json 的设置照常生效、仍可在页面修改', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ ocr: { layout: { runLocation: 'cloud', lighton: { maxTokens: 1024 } } } }))
  for (const cordis of [{ ocr: { layout: { lighton: null } } }, { ocr: { layout: null } }]) {
    const settings = createSettings({ home: h.dir, env: h.env, Schema, cordis })
    const page = await settings.read()
    assert.deepEqual(page.overridden, [], JSON.stringify(cordis)); assert.equal(page.values['ocr.layout.runLocation'], 'cloud')
    assert.equal((await settings.resolved()).ocr.layout.lighton.maxTokens, 1024, JSON.stringify(cordis))
    await settings.save({ changes: { 'ocr.layout.runLocation': 'local' }, version: page.version })
    assert.equal((await settings.read()).values['ocr.layout.runLocation'], 'local')
    await settings.save({ changes: { 'ocr.layout.runLocation': 'cloud' }, version: (await settings.read()).version })
  }
})

test('DSH 配置里写的是旧字段 ocr.layout.preference 时，运行位置按它显示并且只读', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ ocr: { layout: { runLocation: 'cloud' } } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema, cordis: { ocr: { layout: { preference: 'local' } } } })
  const page = await settings.read()
  assert.deepEqual(page.overridden, ['ocr.layout.runLocation']); assert.equal(page.values['ocr.layout.runLocation'], 'local')
  await assert.rejects(settings.save({ changes: { 'ocr.layout.runLocation': 'auto' }, version: page.version }), e => e.code === 'bad_config' && e.errors['ocr.layout.runLocation'].code === 'overridden')
})

test('校验失败时每一格各报各的原因，文件不变；DSH 配置覆盖的字段只读', async t => {
  const h = await home(t)
  const settings = createSettings({ home: h.dir, env: h.env, Schema, cordis: { router: { cloudAsr: 'openai' } } })
  const page = await settings.read()
  assert.deepEqual(page.overridden, ['router.cloudAsr']); assert.equal(page.values['router.cloudAsr'], 'openai')
  await assert.rejects(settings.save({ changes: { 'cloud.maxCostPerDay': -1, 'web.allowedPorts': [0], 'router.cloudAsr': 'gemini' }, version: page.version }), e => {
    assert.equal(e.code, 'bad_config')
    assert.deepEqual(Object.keys(e.errors).sort(), ['cloud.maxCostPerDay', 'router.cloudAsr', 'web.allowedPorts'])
    assert.equal(e.errors['router.cloudAsr'].code, 'overridden'); assert.equal(e.errors['cloud.maxCostPerDay'].code, 'invalid')
    return true
  })
  await assert.rejects(readFile(h.file), { code: 'ENOENT' })
})

test('密钥来源 dsh.keySource 在配置页上改：默认 models，存成 file 时一并去掉旧的 dsh.keys；取值不对按字段报错；DSH 配置覆盖时只读', async t => {
  const h = await home(t)
  assert.ok(EDITABLE.includes('dsh.keySource'))
  await writeFile(h.file, JSON.stringify({ dsh: { keys: { mimo: 'XIAOMI_API_KEY' } } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const page = await settings.read()
  assert.equal(page.values['dsh.keySource'], 'models')
  await assert.rejects(settings.save({ changes: { 'dsh.keySource': 'keys' }, version: page.version }), e => e.code === 'bad_config' && e.errors['dsh.keySource'].code === 'invalid')
  const saved = await settings.save({ changes: { 'dsh.keySource': 'file' }, version: page.version })
  assert.equal(saved.values['dsh.keySource'], 'file')
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { dsh: { keySource: 'file' } })
  const pinned = createSettings({ home: h.dir, env: h.env, Schema, cordis: { dsh: { keySource: 'models' } } })
  const read = await pinned.read()
  assert.deepEqual(read.overridden, ['dsh.keySource']); assert.equal(read.values['dsh.keySource'], 'models')
  await assert.rejects(pinned.save({ changes: { 'dsh.keySource': 'file' }, version: read.version }), e => e.errors['dsh.keySource'].code === 'overridden')
})

test('选「密钥文件」时的云端状态 fileCloud：按配置里的凭据名看密钥文件，API 地址是配置里的；MiMo 的 Token Plan 密钥配了别的地址时标出来；文字识别列推荐模型和单价表里的模型', async t => {
  const h = await home(t)
  await mkdir(join(h.data, 'private'), { recursive: true })
  await writeFile(h.keys, 'MIMO_API_KEY=tp-fixture\nMY_GEMINI=fixture-gemini\nOPENAI_API_KEY=  \n')
  await writeFile(h.file, JSON.stringify({ asr: { gemini: { apiKeyEnv: 'MY_GEMINI' } }, ocr: { cloud: { gemini: { keyEnv: 'MY_GEMINI', model: 'gemini-custom', prices: { 'gemini-custom': 0.05 } }, openai: { baseURL: 'https://proxy.example/v1' } } } }))
  const page = await createSettings({ home: h.dir, env: h.env, Schema }).read()
  assert.equal('keysError' in page, false)
  assert.deepEqual(page.fileCloud.asr.map(row => [row.engine, row.kind, row.credential, row.state, row.baseURL, row.problem]), [
    ['gemini', 'file', 'MY_GEMINI', 'configured', 'https://generativelanguage.googleapis.com/v1beta', undefined],
    ['openai', 'file', 'OPENAI_API_KEY', 'unset', 'https://api.openai.com/v1', undefined],
    ['mimo', 'file', 'MIMO_API_KEY', 'configured', 'https://api.xiaomimimo.com/v1', 'endpoint_mismatch'],
    ['moss-pro', 'file', 'MOSS_API_KEY', 'unset', 'https://api.mosi.cn/v1', undefined],
  ])
  assert.deepEqual(page.fileCloud.asr[1].models, [{ id: 'gpt-transcribe', yuanPerHour: 2.16 }, { id: 'gpt-4o-transcribe-diarize', yuanPerHour: 2.88, retires: '2027-02-26' }])
  const [gemini, openai] = page.fileCloud.ocr
  assert.deepEqual([gemini.credential, gemini.state, gemini.recommended, gemini.effective], ['MY_GEMINI', 'configured', 'gemini-3.1-flash-lite', 'gemini-custom'])
  assert.deepEqual(gemini.models.map(model => [model.id, model.name, model.yuanPerPage]), [
    ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite', 0.02], ['gemini-custom', 'gemini-custom', 0.05], ['gemini-flash-lite-latest', 'gemini-flash-lite-latest', 0.07], ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', 0.07],
    ['gemini-3.8-flash', 'gemini-3.8-flash', 0.21], ['gemini-3.5-flash', 'gemini-3.5-flash', 0.24], ['gemini-flash-latest', 'gemini-flash-latest', 0.24], ['gemini-4-argon', 'gemini-4-argon', 0.55],
  ])
  assert.deepEqual([openai.state, openai.baseURL, openai.effective, openai.models.map(model => model.id)], ['unset', 'https://proxy.example/v1', 'gpt-6.1-terra', ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.4-mini', 'gpt-6.1-sol']])
  assert.equal(JSON.stringify(page).includes('fixture'), false)
  await writeFile(h.file, JSON.stringify({ asr: { mimo: { baseURL: 'https://token-plan-sgp.xiaomimimo.com/v1' } } }))
  assert.equal('problem' in (await createSettings({ home: h.dir, env: h.env, Schema }).read()).fileCloud.asr.find(row=>row.engine==='mimo'), false)
})

test('密钥文件无法读取时配置页照常打开：写明错误码，各家无法读取，不能保存密钥，别的设置照常保存', async t => {
  const h = await home(t)
  await mkdir(join(h.data, 'private'), { recursive: true })
  await writeFile(h.keys, 'MIMO_API_KEY=fixture-mimo\n')
  await chmod(h.keys, 0o000)
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const page = await settings.read()
  assert.equal(page.keysError, 'EACCES')
  assert.deepEqual(page.keys.map(row => row.configured), [false, false, false, false])
  assert.deepEqual([...page.fileCloud.asr, ...page.fileCloud.ocr].map(row => row.state), ['unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable', 'unavailable'])
  await assert.rejects(settings.save({ version: page.version, keys: { set: { OPENAI_API_KEY: 'fixture-openai' } } }), e => e.code === 'bad_config' && /无法读取（EACCES），不能保存密钥/.test(e.message) && !e.message.includes('fixture'))
  await assert.rejects(readFile(h.file), { code: 'ENOENT' })
  const saved = await settings.save({ version: page.version, changes: { 'dsh.keySource': 'file' } })
  assert.equal(saved.values['dsh.keySource'], 'file'); assert.equal(saved.keysError, 'EACCES')
  await chmod(h.keys, 0o600)
  assert.equal(await readFile(h.keys, 'utf8'), 'MIMO_API_KEY=fixture-mimo\n')
})

test('配置文件无效时页面只读，保存被拒，可以恢复上一版', async t => {
  const h = await home(t)
  await writeFile(h.file + '.prev', JSON.stringify({ cloud: { maxCostPerDay: 3 } }))
  await writeFile(h.file, JSON.stringify({ web: { cacheMinute: 1 } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const page = await settings.read()
  assert.equal(page.readOnly, true); assert.match(page.invalid, /web\.cacheMinute/)
  await assert.rejects(settings.save({ changes: { offlineOnly: true }, version: page.version }), { code: 'bad_config' })
  const restored = await settings.restore({ version: page.version })
  assert.equal(restored.readOnly, false); assert.equal(restored.values['cloud.maxCostPerDay'], 3)
})

test('密钥只收不回：保留注释和别的名字，移除只删那一行，有坏值时字段和密钥一样都不写，文件权限 600', async t => {
  const h = await home(t)
  await mkdir(join(h.data, 'private'), { recursive: true })
  await writeFile(h.keys, '# synthetic fixture comment\nOTHER_TOKEN=keep-me\nMIMO_API_KEY=old-value\n')
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const page = await settings.read()
  const saved = await settings.save({ version: page.version, keys: { set: { GEMINI_API_KEY: '  fixture-gemini-value  ', OPENAI_API_KEY: '' }, unset: ['MIMO_API_KEY'] } })
  assert.equal(JSON.stringify(saved).includes('fixture-gemini-value'), false)
  assert.deepEqual(saved.keys.map(k => [k.name, k.configured]), [['MIMO_API_KEY', false], ['OPENAI_API_KEY', false], ['GEMINI_API_KEY', true], ['MOSS_API_KEY', false]])
  assert.equal(await readFile(h.keys, 'utf8'), '# synthetic fixture comment\nOTHER_TOKEN=keep-me\nGEMINI_API_KEY=fixture-gemini-value\n')
  assert.equal((await stat(h.keys)).mode & 0o777, 0o600)
  await assert.rejects(settings.save({ version: saved.version, changes: { 'cloud.maxCostPerDay': 7 }, keys: { set: { MIMO_API_KEY: 'tp-fixture', OPENAI_API_KEY: 'sk 中文', HOME_SECRET: 'x' } } }), e => {
    assert.equal('MIMO_API_KEY' in e.errors, false); assert.equal(e.errors.OPENAI_API_KEY.code, 'key_ascii'); assert.equal(e.errors.HOME_SECRET.code, 'unknown_key')
    assert.equal(JSON.stringify(e.errors).includes('fixture') || e.message.includes('fixture'), false)
    return true
  })
  assert.equal(await readFile(h.keys, 'utf8'), '# synthetic fixture comment\nOTHER_TOKEN=keep-me\nGEMINI_API_KEY=fixture-gemini-value\n')
  await assert.rejects(readFile(h.file), { code: 'ENOENT' })
})

test('DSH 入口的配置页返回 cloud（模型页状态与模型表），去掉 dsh.keys；可选 6 个云端模型并在保存时校验表限制与去除旧 dsh.keys', async t => {
  const h = await home(t)
  for (const p of ['asr.mimo.model', 'asr.openai.model', 'asr.gemini.model', 'asr.moss-pro.model', 'ocr.cloud.gemini.model', 'ocr.cloud.openai.model']) {
    assert.ok(EDITABLE.includes(p), p)
  }
  for (const p of ['dsh.keys.gemini', 'dsh.keys.openai', 'dsh.keys.mimo', 'dsh.keys.moss-pro']) {
    assert.equal(EDITABLE.includes(p), false, p)
  }

  const sampleCloud = {
    asr: [
      { engine: 'mimo', kind: 'model', state: 'configured', tokenPlan: false, models: [{ id: 'mimo-v2.5-asr', yuanPerHour: 0.5 }] },
      { engine: 'openai', kind: 'model', state: 'unset', models: [{ id: 'gpt-transcribe', yuanPerHour: 2.16 }, { id: 'gpt-4o-transcribe-diarize', yuanPerHour: 2.88, retires: '2027-02-26' }] },
      { engine: 'gemini', kind: 'model', state: 'not_added', models: [{ id: 'gemini-3.5-transcribe', yuanPerHour: 1.44 }] },
      { engine: 'moss-pro', kind: 'own', credential: 'MOSS_API_KEY', state: 'unset', models: [{ id: 'moss-transcribe-diarize-pro', yuanPerHour: 2 }] },
    ],
    ocr: [
      { engine: 'gemini', kind: 'model', state: 'configured', recommended: 'gemini-3.1-flash-lite', effective: 'gemini-3.1-flash-lite', models: [{ id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite', yuanPerPage: 0.02, onModelPage: true }] },
      { engine: 'openai', kind: 'model', state: 'unset', recommended: 'gpt-6.1-terra', effective: 'gpt-6.1-terra', models: [{ id: 'gpt-6.1-terra', name: 'GPT 6.1 Terra', yuanPerPage: 0.15, onModelPage: false }] },
    ],
  }

  // 旧 config.json 带着 dsh.keys 时照常可读，保存后从文件移除
  await writeFile(h.file, JSON.stringify({ dsh: { keys: { gemini: 'GOOGLE_API_KEY', mimo: 'XIAOMI_API_KEY' } }, cloud: { maxCostPerDay: 5 } }))
  let mossConfigured = false
  const writeOps = []
  const settings = createSettings({
    home: h.dir,
    env: h.env,
    Schema,
    readCloud: async () => ({
      ...sampleCloud,
      asr: sampleCloud.asr.map(row => row.engine === 'moss-pro' ? { ...row, state: mossConfigured ? 'configured' : 'unset' } : row),
    }),
    writeDshKeys: async ops => {
      writeOps.push(ops)
      if (ops.set?.MOSS_API_KEY) mossConfigured = true
      if (ops.unset?.includes('MOSS_API_KEY')) mossConfigured = false
    },
  })
  const page = await settings.read()
  assert.equal(page.readOnly, false)
  assert.equal('dshKeys' in page, false)
  assert.equal(page.cloud.asr[0].engine, 'mimo')
  assert.equal(page.values['asr.openai.model'], 'gpt-transcribe')
  assert.equal(page.values['ocr.cloud.gemini.model'], 'gemini-3.1-flash-lite')

  // 保存 6 个模型里允许的模型成功，且把旧的 dsh.keys 从 config.json 去掉
  const modelSaved = await settings.save({
    version: page.version,
    changes: { 'asr.openai.model': 'gpt-4o-transcribe-diarize', 'ocr.cloud.gemini.model': 'gemini-3.5-flash' },
  })
  assert.equal(modelSaved.values['asr.openai.model'], 'gpt-4o-transcribe-diarize')
  assert.equal(modelSaved.values['ocr.cloud.gemini.model'], 'gemini-3.5-flash')
  const diskAfterSave = JSON.parse(await readFile(h.file, 'utf8'))
  assert.equal('dsh' in diskAfterSave, false)
  assert.equal(diskAfterSave.cloud.maxCostPerDay, 5)

  // 存表里没有的模型按字段报错；修改 dsh.keys.* 拒绝
  await assert.rejects(settings.save({
    version: modelSaved.version,
    changes: { 'asr.openai.model': 'whisper-1', 'ocr.cloud.openai.model': 'unknown-ocr', 'dsh.keys.gemini': 'GEMINI_PAID_KEY' },
  }), e => e.code === 'bad_config' && e.errors['asr.openai.model'].code === 'invalid' && e.errors['ocr.cloud.openai.model'].code === 'invalid' && e.errors['dsh.keys.gemini'].code === 'not_editable')

  // dshKeys 只收 kind: 'own'（MOSS_API_KEY），写与移除走 writeDshKeys，值不进返回、日志和报错
  const keySaved = await settings.save({
    version: modelSaved.version,
    dshKeys: { set: { MOSS_API_KEY: '  fixture-moss-secret  ' }, unset: [] },
  })
  assert.deepEqual(writeOps.at(-1), { set: { MOSS_API_KEY: 'fixture-moss-secret' }, unset: [] })
  assert.equal(keySaved.cloud.asr.find(r => r.engine === 'moss-pro').state, 'configured')
  assert.equal(JSON.stringify(keySaved).includes('fixture-moss-secret'), false)

  const keyRemoved = await settings.save({
    version: keySaved.version,
    dshKeys: { set: {}, unset: ['MOSS_API_KEY'] },
  })
  assert.deepEqual(writeOps.at(-1), { set: {}, unset: ['MOSS_API_KEY'] })
  assert.equal(keyRemoved.cloud.asr.find(r => r.engine === 'moss-pro').state, 'unset')

  // 拒绝非 own 凭据与非法 ASCII，错误里不带密钥值，且不调用 writeDshKeys
  const opsBeforeError = writeOps.length
  await assert.rejects(settings.save({
    version: keyRemoved.version,
    dshKeys: { set: { OPENAI_API_KEY: 'sk-other', MOSS_API_KEY: 'bad 中文 secret' }, unset: ['GEMINI_API_KEY'] },
  }), e => {
    assert.equal(e.code, 'bad_config')
    assert.equal(e.errors.OPENAI_API_KEY.code, 'unknown_key')
    assert.equal(e.errors.GEMINI_API_KEY.code, 'unknown_key')
    assert.equal(e.errors.MOSS_API_KEY.code, 'key_ascii')
    assert.equal(JSON.stringify(e.errors).includes('secret') || e.message.includes('secret'), false)
    return true
  })
  assert.equal(writeOps.length, opsBeforeError)

  // readCloud 抛错时带 cloud.error 且各提供方为 unavailable；凭据服务不可用时写 dshKeys 在修改 config.json 前被拒；未传 readCloud（MCP 入口）时不带 cloud
  const unavailableOwn = createSettings({
    home: h.dir,
    env: h.env,
    Schema,
    readCloud: async () => ({
      ...sampleCloud,
      asr: sampleCloud.asr.map(row => row.engine === 'moss-pro' ? { ...row, state: 'unavailable' } : row),
    }),
    writeDshKeys: async () => { throw Error('should not be called') },
  })
  const uPage = await unavailableOwn.read()
  const beforeDisk = await readFile(h.file, 'utf8')
  await assert.rejects(unavailableOwn.save({
    version: uPage.version,
    changes: { 'cloud.maxCostPerDay': 9 },
    dshKeys: { set: { MOSS_API_KEY: 'fixture-moss-secret' }, unset: [] },
  }), { code: 'bad_config' })
  assert.equal(await readFile(h.file, 'utf8'), beforeDisk)

  const broken = createSettings({ home: h.dir, env: h.env, Schema, readCloud: async () => { throw Error('模型服务出错') } })
  const brokenPage = await broken.read()
  assert.ok(typeof brokenPage.cloud.error === 'string' && brokenPage.cloud.error.length > 0)
  assert.ok(brokenPage.cloud.asr.every(row => row.state === 'unavailable'))
  assert.equal('cloud' in await createSettings({ home: h.dir, env: h.env, Schema }).read(), false)
})

test('DSH 凭据服务拒绝保存时，其他修改仍可按原版本重试', async t => {
  const h = await home(t)
  await writeFile(h.file, '{"cloud":{"maxCostPerDay":4}}')
  const settings = createSettings({ home: h.dir, env: h.env, Schema,
    readCloud: async () => ({ asr: [{ kind: 'own', credential: 'MOSS_API_KEY', state: 'unset' }] }),
    writeDshKeys: async () => { throw Error('write refused') },
  })
  const before = await settings.read()
  await assert.rejects(settings.save({ version: before.version, changes: { 'cloud.maxCostPerDay': 7 },
    keys: { set: { OPENAI_API_KEY: 'fixture-mcp' } }, dshKeys: { set: { MOSS_API_KEY: 'fixture-own' } } }))
  const after = await settings.read()
  assert.equal(after.version, before.version)
  assert.equal(after.hasPrevious, false)
  assert.equal(after.keys.find(k => k.name === 'OPENAI_API_KEY').configured, false)
})

test('MOSS Pro 只保存字符串密钥，错误不含提交的值', async t => {
  const h = await home(t)
  const settings = createSettings({ home: h.dir, env: h.env, Schema,
    readCloud: async () => ({ asr: [{ kind: 'own', credential: 'MOSS_API_KEY', state: 'unset' }] }),
    writeDshKeys: async () => {},
  })
  const { version } = await settings.read()
  for (const dshKeys of [{ set: 'fixture-private' }, { unset: 'MOSS_API_KEY' }]) {
    await assert.rejects(settings.save({ version, dshKeys }), { code: 'bad_config' })
  }
  for (const value of [null, 123, ['fixture-private']]) {
    await assert.rejects(settings.save({ version, dshKeys: { set: { MOSS_API_KEY: value } } }),
      e => e.errors?.MOSS_API_KEY && !JSON.stringify(e.errors).includes('fixture-private'))
  }
})

test('旧配置的单价留给原模型，设置页换模型后按新模型扣费', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ asr: { openai: { yuanPerMinute: 0.01 } },
    ocr: { cloud: { openai: { yuanPerPage: 0.03 } } } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const { version } = await settings.read()
  await settings.save({ version, changes: { 'asr.openai.model': 'gpt-4o-transcribe-diarize', 'ocr.cloud.openai.model': 'gpt-6.1-sol' } })
  const config = await settings.resolved()
  assert.equal(config.asr.openai.yuanPerMinute, 0.048)
  assert.equal(config.asr.openai.models['gpt-transcribe'].yuanPerMinute, 0.01)
  assert.equal(config.ocr.cloud.openai.yuanPerPage, 0.36)
  assert.equal(config.ocr.cloud.openai.prices['gpt-6.1-terra'], 0.03)
})

test('版面解析的首选引擎整组写进 ocr.layout.engines：空、重复、未知引擎和不是数组的值按字段报错，文件不变；DSH 配置覆盖时只读，保存被拒', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ ocr: { layout: { runLocation: 'local' } } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const before = await settings.read()
  assert.deepEqual(before.values['ocr.layout.engines'], ['paddle-vl', 'lighton'])
  const after = await settings.save({ changes: { 'ocr.layout.engines': ['lighton', 'paddle-vl'] }, version: before.version })
  assert.deepEqual(after.values['ocr.layout.engines'], ['lighton', 'paddle-vl'])
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { ocr: { layout: { runLocation: 'local', engines: ['lighton', 'paddle-vl'] } } })
  assert.deepEqual((await settings.resolved()).ocr.layout.engines, ['lighton', 'paddle-vl'])
  const written = await readFile(h.file, 'utf8')
  for (const engines of [[], ['lighton', 'lighton'], ['lighton', 'tesseract'], 'lighton']) {
    await assert.rejects(settings.save({ changes: { 'ocr.layout.engines': engines }, version: after.version }),
      e => e.code === 'bad_config' && e.errors['ocr.layout.engines'].code === 'invalid', JSON.stringify(engines))
  }
  assert.equal(await readFile(h.file, 'utf8'), written)
  const pinned = createSettings({ home: h.dir, env: h.env, Schema, cordis: { ocr: { layout: { engines: ['lighton'] } } } })
  const page = await pinned.read()
  assert.deepEqual(page.overridden, ['ocr.layout.engines']); assert.deepEqual(page.values['ocr.layout.engines'], ['lighton'])
  await assert.rejects(pinned.save({ changes: { 'ocr.layout.engines': ['paddle-vl', 'lighton'] }, version: page.version }), e => e.errors['ocr.layout.engines'].code === 'overridden')
  assert.equal(await readFile(h.file, 'utf8'), written)
})

test('Intel Mac 的配置页数据写明没有本机版面解析，文字行识别和其他本机功能照旧', async t => {
  const h = await home(t)
  for (const [arch, localLayout] of [['x64', false], ['arm64', true]]) {
    const { capabilities } = await createSettings({ home: h.dir, env: h.env, Schema, platform: 'darwin', arch }).read()
    assert.deepEqual(capabilities, { screen: true, localAsr: true, localOcr: true, localLayout, iWork: true, pdf: true }, arch)
  }
})

for (const [path, cordis] of [
  ['asr.openai.model', { asr: { openai: { models: { custom: { yuanPerMinute: 1 } } } } }],
  ['ocr.cloud.openai.model', { ocr: { cloud: { openai: { prices: { custom: 1 } } } } }],
]) {
  test(path + ' 仅由 Cordis 提供单价时不能写入共享配置', async t => {
    const h = await home(t)
    const settings = createSettings({ home: h.dir, env: h.env, Schema, cordis })
    const { version } = await settings.read()
    await assert.rejects(settings.save({ changes: { [path]: 'custom' }, version }),
      error => error.code === 'bad_config' && error.errors[path].code === 'invalid')
    await assert.rejects(readFile(h.file), { code: 'ENOENT' })
  })
}

test('恢复要求页面版本，主文件或备份已更改时保留两个文件', async t => {
  const h = await home(t)
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  for (const change of ['missing', 'current', 'previous']) {
    await writeFile(h.file, '{')
    await writeFile(h.file + '.prev', '{"offlineOnly":false}')
    const page = await settings.read()
    if (change === 'current') await writeFile(h.file, '{"offlineOnly":true,"cloud":{"maxCostPerDay":1}}')
    if (change === 'previous') await writeFile(h.file + '.prev', '{"offlineOnly":true}')
    const both = () => Promise.all([h.file, h.file + '.prev'].map(path => readFile(path, 'utf8')))
    const before = await both()
    await assert.rejects(settings.restore(change === 'missing' ? {} : { version: page.version, force: true }), { code: 'conflict' })
    assert.deepEqual(await both(), before)
  }
})

test('恢复与保存都检查旧版 MCP 支持的配置，失败时保留主文件和备份', async t => {
  const h = await home(t), current = join(h.data, 'app/current')
  await mkdir(join(current, 'mcp'), { recursive: true })
  await writeFile(join(current, 'mcp/server.js'), '')
  await writeFile(h.file, '{')
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const previous = '{"web":{"social":{"enabled":false,"sites":["weibo"]}}}'
  await writeFile(h.file + '.prev', previous)
  const { version } = await settings.read()
  await assert.rejects(settings.restore({ version }), { code: 'mcp_outdated' })
  assert.equal(await readFile(h.file, 'utf8'), '{')
  assert.equal(await readFile(h.file + '.prev', 'utf8'), previous)
  await mkdir(join(current, 'lib/look/web'), { recursive: true })
  await writeFile(join(current, 'lib/look/web/social.js'), '')
  assert.deepEqual((await settings.restore({ version })).values['web.social.sites'], ['weibo'])
  assert.equal(await readFile(h.file + '.prev', 'utf8'), '{')
})

test('恢复前拒绝顶层不是对象的备份', async t => {
  const h = await home(t)
  await writeFile(h.file, '{')
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  for (const previous of ['null', '[]', 'false']) {
    await writeFile(h.file + '.prev', previous)
    await assert.rejects(settings.restore(await settings.read()), { code: 'bad_config' })
    assert.equal(await readFile(h.file, 'utf8'), '{')
  }
})

test('配置页保留原有未知字段，不向共用文件添加新版专用字段', async t => {
  const h = await home(t)
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const raw = { web: { futureSetting: { mode: 1 } } }
  await writeFile(h.file, JSON.stringify(raw))
  const page = await settings.read()
  assert.deepEqual(page.ignoredFields, ['web.futureSetting'])
  assert.equal(page.readOnly, false)
  const saved = await settings.save({ version: page.version, changes: { offlineOnly: true } })
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { ...raw, offlineOnly: true })
  await assert.rejects(settings.save({ version: saved.version, changes: { defaultDeniedPathExceptions: [] } }), { code: 'bad_config' })
  for (const unsupported of [{ defaultDeniedPathExceptions: [] }, { futureGroup: 1 }]) {
    await writeFile(h.file + '.prev', JSON.stringify(unsupported))
    const { version } = await settings.read()
    await assert.rejects(settings.restore({ version }), { code: 'manual_config' })
    assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { ...raw, offlineOnly: true })
  }
})

test('残留的安装目录没有 MCP 入口时不阻止保存已有设置', async t => {
  const h = await home(t)
  await mkdir(join(h.data, 'app/current/lib/look/web'), { recursive: true })
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  await settings.save({ version: (await settings.read()).version, changes: { 'web.social.enabled': true } })
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { web: { social: { enabled: true } } })
})
