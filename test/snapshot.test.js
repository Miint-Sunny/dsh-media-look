import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createSourceCopies, snapshotSource } from '../lib/snapshot.js'

const sha = text => createHash('sha256').update(text).digest('hex')
const changed = () => Object.assign(Error('源文件在复制期间发生变化'), { code: 'changed' })

async function area(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-snapshot-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function snapshot(source, dest, options = {}) {
  const handle = await open(source)
  try { return await snapshotSource(handle, { source, dest, timeoutMs: 5000, changed, ...options }) }
  finally { await handle.close() }
}

test('快照内容和哈希与源文件一致，副本只有所有者可读写', async t => {
  const dir = await area(t), source = join(dir, 'clip.mp4')
  await writeFile(source, 'generated clip bytes', { mode: 0o644 })
  const result = await snapshot(source, join(dir, 'copy-1'))
  assert.deepEqual(result, { sha256: sha('generated clip bytes'), size: 20 })
  assert.equal(await readFile(join(dir, 'copy-1'), 'utf8'), 'generated clip bytes')
  assert.equal((await stat(join(dir, 'copy-1'))).mode & 0o777, 0o600)
})

test('同样大小的新内容即使把修改时间改回原值，哈希也按新内容计算', async t => {
  const dir = await area(t), source = join(dir, 'clip.mp4')
  // 整秒时间可以原样写回，两个版本只差变更时间。
  const second = 1_700_000_000
  await writeFile(source, 'first version 0001'); await utimes(source, second, second)
  const first = await snapshot(source, join(dir, 'copy-1'))
  assert.equal((await snapshot(source, join(dir, 'copy-2'))).sha256, first.sha256)
  await writeFile(source, 'other version 0002'); await utimes(source, second, second)
  const updated = await snapshot(source, join(dir, 'copy-3'))
  assert.equal(updated.sha256, sha('other version 0002'))
  assert.equal(await readFile(join(dir, 'copy-3'), 'utf8'), 'other version 0002')
})

test('打开源文件后路径被换成另一份文件时拒绝快照', async t => {
  const dir = await area(t), source = join(dir, 'clip.mp4'), other = join(dir, 'other.mp4')
  await writeFile(source, 'opened file'); await writeFile(other, 'replacement')
  const handle = await open(source)
  t.after(() => handle.close())
  await rename(other, source)
  await assert.rejects(snapshotSource(handle, { source, dest: join(dir, 'copy'), timeoutMs: 5000, changed }), { code: 'changed' })
})

test('文件开头检查不通过时不复制', async t => {
  const dir = await area(t), source = join(dir, 'list.m3u8'), dest = join(dir, 'copy')
  await writeFile(source, '#EXTM3U\nsegment.ts\n')
  await assert.rejects(snapshot(source, dest, { head: bytes => { if (bytes.toString().startsWith('#EXTM3U')) throw Error('不支持播放列表') } }), /不支持播放列表/)
  await assert.rejects(access(dest), { code: 'ENOENT' })
})

test('快照的目标已存在时拒绝复制并保留原内容', async t => {
  const dir = await area(t), source = join(dir, 'input'), dest = join(dir, 'copy')
  await writeFile(source, 'source')
  await writeFile(dest, 'keep')
  await assert.rejects(snapshot(source, dest), { code: 'EEXIST' })
  assert.equal(await readFile(dest, 'utf8'), 'keep')
})

const MB = 1024 * 1024
/** 副本放在 copies 目录；platform 取 linux 时按不能克隆处理，不必挂载另一个卷。 */
/** 删除在后台进行：等到断言通过，期限只用于不一直等下去。 */
async function eventually(check) {
  for (const deadline = Date.now() + 20000; ;) {
    try { return await check() }
    catch (error) { if (Date.now() >= deadline) throw error }
    await delay(10)
  }
}

async function copyArea(t, options = {}) {
  const dir = await area(t), root = join(dir, 'copies'), work = join(dir, 'work')
  await mkdir(root); await mkdir(work)
  const temp = async action => {
    const own = await mkdtemp(join(root, 'job-'))
    try { return await action(own) } finally { await rm(own, { recursive: true, force: true }) }
  }
  const copies = createSourceCopies({ temp, keepMs: 60_000, maxBytes: 100 * MB, platform: 'linux', ...options })
  t.after(() => copies.close())
  let serial = 0
  const acquire = async (source, extra = {}) => {
    const handle = await open(source)
    try { return await copies.acquire(handle, { source, dest: join(work, String(++serial), 'input.media'), timeoutMs: 5000, changed, ...extra }) }
    finally { await handle.close() }
  }
  const source = async (name, letter, size = 3 * MB) => {
    const path = join(dir, name)
    await writeFile(path, Buffer.alloc(size, letter)); await utimes(path, 1_700_000_000, 1_700_000_000)
    return path
  }
  const plain = async path => { await mkdir(join(work, String(serial + 1))); return acquire(path) }
  return { copies, acquire, plain, source, held: () => readdir(root) }
}

test('不能克隆的大文件在保留期内共用一份副本，源文件改变后重新复制，到期删除', async t => {
  const f = await copyArea(t, { keepMs: 300 }), path = await f.source('clip.mp4', 'a')
  const first = await f.acquire(path), second = await f.acquire(path)
  assert.equal(second.path, first.path)
  assert.deepEqual([first.sha256, first.size], [sha(Buffer.alloc(3 * MB, 'a')), 3 * MB])
  first.release()
  await delay(500)
  assert.equal((await readFile(second.path)).length, 3 * MB, '仍在使用的副本不能删除')
  second.release()
  const again = await f.acquire(path)
  assert.equal(again.path, first.path)
  again.release()
  // 大小和修改时间都不变，只有变更时间不同。
  await f.source('clip.mp4', 'b')
  const updated = await f.acquire(path)
  assert.notEqual(updated.path, first.path)
  assert.equal(updated.sha256, sha(Buffer.alloc(3 * MB, 'b')))
  updated.release()
  await eventually(async () => assert.deepEqual(await f.held(), []))
})

test('同时查看同一文件只复制一次；先开始的一方取消后，另一方仍能取得副本', async t => {
  const f = await copyArea(t), path = await f.source('clip.mp4', 'a', 40 * MB)
  const both = await Promise.all([f.acquire(path), f.acquire(path)])
  assert.equal(both[0].path, both[1].path)
  assert.equal((await f.held()).length, 1)
  for (const copy of both) copy.release()
  const other = await f.source('other.mp4', 'b', 40 * MB), controller = new AbortController()
  const cancelled = f.acquire(other, { signal: controller.signal }), waiting = f.acquire(other)
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  const copy = await waiting
  assert.equal(copy.sha256, sha(Buffer.alloc(40 * MB, 'b')))
  copy.release()
})

test('空闲副本超过总量时先删除最久未用的；关闭后全部删除', async t => {
  const f = await copyArea(t, { maxBytes: 7 * MB }), paths = []
  for (const letter of ['a', 'b', 'c']) {
    const copy = await f.acquire(await f.source(letter + '.mp4', letter))
    paths.push(copy.path); copy.release()
  }
  await eventually(() => assert.rejects(access(paths[0]), { code: 'ENOENT' }))
  for (const path of paths.slice(1)) await access(path)
  const busy = await f.acquire(await f.source('d.mp4', 'd'))
  await f.copies.close()
  assert.equal((await f.held()).length, 1, '正在使用的副本等用完再删除')
  busy.release()
  await eventually(async () => assert.deepEqual(await f.held(), []))
})

test('小文件、刚修改的文件、不保留副本时和 Windows 上，每次单独复制', async t => {
  const f = await copyArea(t), small = await f.source('small.mp3', 'a', 1000), fresh = await f.source('fresh.mp4', 'b')
  const now = new Date()
  await utimes(fresh, now, now)
  for (const path of [small, fresh]) {
    const first = await f.plain(path), second = await f.plain(path)
    assert.notEqual(first.path, second.path)
    assert.deepEqual(await readFile(first.path), await readFile(path))
  }
  assert.deepEqual(await f.held(), [])
  for (const options of [{ keepMs: 0 }, { platform: 'win32' }]) {
    const off = await copyArea(t, options), path = await off.source('clip.mp4', 'a')
    assert.notEqual((await off.plain(path)).path, (await off.plain(path)).path)
    assert.deepEqual(await off.held(), [])
  }
})

// Preboot 卷由系统挂载，和用户数据不在同一个卷上，用其中的系统文件作为其他卷上的源文件。
const otherVolume = process.platform !== 'darwin' ? undefined : await (async () => {
  const { dev } = await stat(tmpdir())
  for (const path of ['/System/Cryptexes/App/usr/libexec/SafariBookmarksSyncAgent', '/System/Cryptexes/OS/System/Library/dyld/dyld_shared_cache_arm64e.atlas']) {
    const info = await stat(path).catch(() => undefined)
    if (info?.size >= 2 * MB && info.dev !== dev) return realpath(path)
  }
})()
test('其他卷上的文件从已打开的句柄复制，内容、哈希和权限与源文件一致，并保留副本', { skip: !otherVolume }, async t => {
  const dir = await area(t), dest = join(dir, 'copy'), expected = sha(await readFile(otherVolume))
  assert.equal((await snapshot(otherVolume, dest)).sha256, expected)
  assert.equal(sha(await readFile(dest)), expected)
  assert.equal((await stat(dest)).mode & 0o777, 0o600)
  const f = await copyArea(t, { platform: 'darwin' })
  const first = await f.plain(otherVolume), second = await f.plain(otherVolume)
  assert.equal(first.path, second.path)
  // 同一个卷上可以克隆，不保留副本。
  const local = await f.source('clip.mp4', 'a')
  assert.notEqual((await f.plain(local)).path, (await f.plain(local)).path)
})
