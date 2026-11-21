import test from 'node:test'
import assert from 'node:assert/strict'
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
  test(name + '两个页面同时保存：旧版本冲突，不覆盖已开启的仅本地处理', { timeout: 15000 }, async t => {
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

  test(name + '保存与恢复上一版串行完成，主文件和上一版保持对应', { timeout: 15000 }, async t => {
    const h = await fixture(t), first = await peer(t, h.dir, separate, true), second = await peer(t, h.dir, separate)
    const a = first.invoke('save', { version: h.version, changes: { offlineOnly: true } })
    await first.holding
    const b = second.invoke('restore')
    await Promise.race([b, delay(200)])
    first.release()
    assert.equal((await a).ok, true)
    assert.equal((await b).ok, true)
    assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')), h.initial)
    assert.deepEqual(JSON.parse(await readFile(h.file + '.prev', 'utf8')), { ...h.initial, offlineOnly: true })
  })
}
