import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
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
  assert.equal(page.values['router.cloudAsr'], 'mimo'); assert.equal(page.values['ocr.cloud.provider'], 'gemini'); assert.equal(page.values.offlineOnly, false)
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
  const restored = await settings.restore()
  assert.equal(restored.values.offlineOnly, false); assert.equal(restored.values['router.cloudAsr'], 'gemini')
})

test('运行位置三项都能在配置页改；旧文件里的 ocr.layout.preference 按运行位置显示，保存时换成 runLocation', async t => {
  const h = await home(t)
  await writeFile(h.file, JSON.stringify({ ocr: { layout: { preference: 'local', timeoutSeconds: 300 } } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const before = await settings.read()
  assert.deepEqual(['router.runLocation', 'ocr.runLocation', 'ocr.layout.runLocation'].map(path => before.values[path]), ['auto', 'auto', 'local'])
  const after = await settings.save({ changes: { 'router.runLocation': 'cloud', 'ocr.layout.runLocation': 'cloud' }, version: before.version })
  assert.deepEqual(['router.runLocation', 'ocr.runLocation', 'ocr.layout.runLocation'].map(path => after.values[path]), ['cloud', 'auto', 'cloud'])
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { ocr: { layout: { timeoutSeconds: 300, runLocation: 'cloud' } }, router: { runLocation: 'cloud' } })
  await assert.rejects(settings.save({ changes: { 'ocr.runLocation': 'remote' }, version: after.version }), e => e.code === 'bad_config' && e.errors['ocr.runLocation'].code === 'invalid')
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

test('配置文件无效时页面只读，保存被拒，可以恢复上一版', async t => {
  const h = await home(t)
  await writeFile(h.file + '.prev', JSON.stringify({ cloud: { maxCostPerDay: 3 } }))
  await writeFile(h.file, JSON.stringify({ web: { typo: 1 } }))
  const settings = createSettings({ home: h.dir, env: h.env, Schema })
  const page = await settings.read()
  assert.equal(page.readOnly, true); assert.match(page.invalid, /web\.typo/)
  await assert.rejects(settings.save({ changes: { offlineOnly: true }, version: page.version }), { code: 'bad_config' })
  const restored = await settings.restore()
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
