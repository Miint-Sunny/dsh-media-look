import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Schema from '@deepseek-ai/schemastery'
import { createSettings } from '../../lib/look/settings.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'look-settings-race-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json'), keysFile = join(dir, 'fake-credentials.txt')
  const initial = { keysFile, offlineOnly: false, cloud: { maxCostPerDay: 1 } }
  await writeFile(file, JSON.stringify(initial))
  await writeFile(file + '.prev', JSON.stringify({ ...initial, cloud: { maxCostPerDay: 9 } }))
  await writeFile(keysFile, '')
  const { version } = await createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema }).read()
  return { dir, file, version, initial }
}

async function peer(t, dir, separateProcess, hold = false) {
  let held, release
  const holding = new Promise(resolve => { held = resolve })
  if (!separateProcess) {
    let waiting = hold ? new Promise(resolve => { release = resolve }) : undefined
    const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema, cordis: { cache: { dir: join(dir, hold ? 'first-cache' : 'second-cache') } },
      readCloud: async () => { if (waiting) { held(); await waiting } return { asr: [], ocr: [] } },
    })
    const resume = () => { release?.(); waiting = undefined }
    t.after(resume)
    return { holding, release: resume, invoke: (method, request) => settings[method](request).then(() => ({ ok: true }), error => ({ ok: false, code: error.code })) }
  }
  const childHome = join(dir, hold ? 'first-home' : 'second-home')
  await mkdir(childHome)
  const child = fork(new URL('./fixtures/settings-worker.mjs', import.meta.url), [dir], {
    execArgv: [], silent: true,
    env: { HOME: childHome, DSH_HOME: join(childHome, 'fake-dsh'), MEDIA_LOOK_HOME: dir, PATH: '/usr/bin:/bin' },
  })
  const ended = once(child, 'close'), pending = new Map()
  let id = 0, ready, stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const started = new Promise(resolve => { ready = resolve })
  child.on('message', message => {
    if (message.event === 'ready') ready()
    else if (message.event === 'holding') held()
    else { pending.get(message.id)?.(message.ok ? { ok: true } : { ok: false, code: message.code }); pending.delete(message.id) }
  })
  t.after(async () => { child.kill('SIGKILL'); await ended })
  await Promise.race([started, ended.then(() => { throw Error('配置测试进程提前退出：' + stderr) })])
  return { holding, release: () => child.send({ method: 'release' }), invoke: (method, request) => new Promise(resolve => {
    const requestId = ++id; pending.set(requestId, resolve); child.send({ id: requestId, method, request, hold })
  }) }
}

for (const separate of [false, true]) {
  const name = separate ? '跨进程' : '同进程'
  test(name + '两个页面同时保存：旧版本冲突，不覆盖已开启的仅本地处理', { timeout: 120000 }, async t => {
    const h = await fixture(t), first = await peer(t, h.dir, separate, true), second = await peer(t, h.dir, separate)
    const a = first.invoke('save', { version: h.version, changes: { offlineOnly: true } })
    await first.holding
    const b = second.invoke('save', { version: h.version, changes: { 'cloud.maxCostPerDay': 7 } })
    // 慢凭据查询期间另一页可发起保存；等待上限仅用于放行第一请求，不断言耗时。
    await Promise.race([b, delay(200)])
    first.release()
    assert.deepEqual(await a, { ok: true })
    assert.deepEqual(await b, { ok: false, code: 'conflict' })
    assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { ...h.initial, offlineOnly: true })
    assert.deepEqual(JSON.parse(await readFile(h.file + '.prev', 'utf8')), h.initial)
  })

  test(name + '保存后拒绝来自旧页面的恢复，主文件和上一版保持对应', { timeout: 120000 }, async t => {
    const h = await fixture(t), first = await peer(t, h.dir, separate, true), second = await peer(t, h.dir, separate)
    const a = first.invoke('save', { version: h.version, changes: { offlineOnly: true } })
    await first.holding
    const b = second.invoke('restore', { version: h.version })
    await Promise.race([b, delay(200)])
    first.release()
    assert.equal((await a).ok, true)
    assert.deepEqual(await b, { ok: false, code: 'conflict' })
    assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), { ...h.initial, offlineOnly: true })
    assert.deepEqual(JSON.parse(await readFile(h.file + '.prev', 'utf8')), h.initial)
  })
}

function intercept(t, name, wrap) {
  const mock = t.mock.method(fs, name, wrap(fs[name]))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
}

test('外部写入夹在读取配置与计算版本之间时旧表单不能覆盖新值', async t => {
  const { dir, file, initial } = await fixture(t)
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema })
  let changed = false
  intercept(t, 'readFile', read => async (path, ...args) => {
    const data = await read(path, ...args)
    if (path === file && !changed) {
      changed = true
      await writeFile(file, JSON.stringify({ ...initial, cloud: { maxCostPerDay: 2 } }))
    }
    return data
  })
  const old = await settings.read(), latest = await settings.read()
  assert.deepEqual([old.values['cloud.maxCostPerDay'], latest.values['cloud.maxCostPerDay']], [1, 2])
  assert.notEqual(old.version, latest.version)
  await assert.rejects(settings.save({ version: old.version, changes: { 'cloud.maxCostPerDay': 3 } }), { code: 'conflict' })
})

test('恢复时当前文件发布失败，磁盘仍保留可再次恢复的上一版', async t => {
  const { dir, file } = await fixture(t)
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema })
  let fail = true
  intercept(t, 'rename', rename => async (from, to) => {
    if (fail && to === file) throw Object.assign(Error('提交失败'), { code: 'EIO' })
    return rename(from, to)
  })
  await assert.rejects(settings.restore({ version: (await settings.read()).version }), { code: 'EIO' })
  assert.equal(JSON.parse(await readFile(file)).cloud.maxCostPerDay, 1)
  assert.equal(JSON.parse(await readFile(file + '.prev')).cloud.maxCostPerDay, 9)
  fail = false
  assert.equal((await settings.restore({ version: (await settings.read()).version })).values['cloud.maxCostPerDay'], 9)
})

test('备份暂存写入中断时保留两版配置并移除残片', async t => {
  const { dir, file } = await fixture(t)
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema })
  const previous = await readFile(file + '.prev')
  const current = await readFile(file)
  intercept(t, 'writeFile', write => async (path, data, ...args) => {
    if (typeof path === 'string' && path.startsWith(file + '.') && path.includes('.prev')) {
      await write(path, data.slice(0, 5), ...args)
      throw Object.assign(Error('备份写入中断'), { code: 'ENOSPC' })
    }
    return write(path, data, ...args)
  })
  await assert.rejects(settings.restore({ version: (await settings.read()).version }), { code: 'ENOSPC' })
  assert.deepEqual(await readFile(file), current)
  assert.deepEqual(await readFile(file + '.prev'), previous)
  assert.deepEqual((await fs.readdir(dir)).filter(name => name.startsWith('config.json.')), ['config.json.prev'])
})

for (const op of ['restore', 'save']) test(op + ' 读取当前配置失败时保留当前版和上一版原文', async t => {
  const { dir, file } = await fixture(t)
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema })
  const originals = await Promise.all([file, file + '.prev'].map(path => readFile(path)))
  let fail = true
  intercept(t, 'readFile', read => async (path, ...args) => {
    if (path === file && fail) throw Object.assign(Error('读取失败'), { code: 'EIO' })
    return read(path, ...args)
  })
  const result = await settings[op]({ changes: { offlineOnly: true }, force: true }).catch(error => error)
  fail = false
  assert.deepEqual(await Promise.all([file, file + '.prev'].map(path => readFile(path))), originals)
  assert.equal(result.code, 'EIO')
  assert.equal((await settings.restore({ version: (await settings.read()).version })).values['cloud.maxCostPerDay'], 9)
})

test('恢复能读取的坏 JSON 包括空文件时备份原文，缺失时保留原备份', async t => {
  const { dir, file } = await fixture(t)
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema })
  const valid = await readFile(file + '.prev', 'utf8')
  for (const raw of ['{broken\n', '', undefined]) {
    await writeFile(file + '.prev', valid)
    if (raw === undefined) await fs.unlink(file)
    else await writeFile(file, raw)
    assert.equal((await settings.restore({ version: (await settings.read()).version })).values['cloud.maxCostPerDay'], 9)
    assert.equal(await readFile(file + '.prev', 'utf8'), raw ?? valid)
  }
})
