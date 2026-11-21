import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdtemp, open, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshotSource } from '../lib/snapshot.js'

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
