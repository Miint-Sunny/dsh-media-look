import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { snapshotOwnedDirectory, removeOwnedFiles, removeOwnedDirectory } from '../lib/owned-directory.js'

async function fixture(t) {
  const base = resolve('.local/review6/core')
  await fs.mkdir(base, { recursive: true })
  const area = await fs.mkdtemp(join(base, 'owned-directory-'))
  t.after(() => fs.rm(area, { recursive: true, force: true }))
  const root = join(area, 'owned'), outside = join(area, 'outside'), group = join(root, 'group')
  await fs.mkdir(group, { recursive: true }); await fs.mkdir(outside)
  await fs.writeFile(join(group, 'audio.wav'), 'generated cache')
  await fs.writeFile(join(outside, 'audio.wav'), 'generated original')
  return { area, root, group, outside }
}

for (const change of ['content', 'hardlink', 'new-file']) test(`目录清理保留快照后变化：${change}`, async t => {
  const { area, group } = await fixture(t)
  const snapshot = await snapshotOwnedDirectory(group), file = join(group, 'audio.wav')
  if (change === 'content') {
    await fs.writeFile(file, 'different cache')
    await fs.utimes(file, new Date(snapshot.files[0].mtimeMs), new Date(snapshot.files[0].mtimeMs))
  } else if (change === 'hardlink') await fs.link(file, join(area, 'shared.wav'))
  else await fs.writeFile(join(group, 'new.txt'), 'new generated content')
  const result = await removeOwnedDirectory(group, snapshot)
  assert.equal(result.removed, false)
  assert.equal(result.bytes, 0)
  assert.ok((await fs.stat(file)).size > 0)
})

test('祖先符号链接和已换位的父目录不能被认作固定根目录', async t => {
  const { area, root, group, outside } = await fixture(t)
  const rootSnapshot = await snapshotOwnedDirectory(root)
  await fs.symlink(root, join(area, 'alias'), 'dir')
  assert.equal(await snapshotOwnedDirectory(join(area, 'alias', 'group')), null)
  await fs.rename(root, join(area, 'held'))
  await fs.mkdir(join(outside, 'group'))
  await fs.rename(outside, root)
  assert.equal(await snapshotOwnedDirectory(group, { parentIdentity: rootSnapshot.directory }), null)
})

for (const swapParent of [false, true]) test(`快照后${swapParent ? '父目录' : '目录'}被换成指向外部的链接，外部同名文件保留`, async t => {
  const { area, root, group, outside } = await fixture(t)
  if (swapParent) {
    await fs.mkdir(join(outside, 'group'))
    await fs.writeFile(join(outside, 'group', 'audio.wav'), 'generated original')
  }
  const rootSnapshot = await snapshotOwnedDirectory(root)
  const snapshot = await snapshotOwnedDirectory(group, { parentIdentity: rootSnapshot.directory })
  const swapped = swapParent ? root : group
  await fs.rename(swapped, join(area, 'held'))
  await fs.symlink(outside, swapped, 'dir')
  const result = swapParent
    ? await removeOwnedDirectory(group, snapshot, { parentIdentity: rootSnapshot.directory })
    : await removeOwnedFiles(group, snapshot.directory, snapshot.files, { parentIdentity: rootSnapshot.directory })
  assert.equal(result.bytes, 0)
  assert.equal(await fs.readFile(join(outside, ...(swapParent ? ['group'] : []), 'audio.wav'), 'utf8'), 'generated original')
})

test('普通平铺目录删除后父目录与其他文件保留', async t => {
  const { root, group, outside } = await fixture(t)
  const rootSnapshot = await snapshotOwnedDirectory(root)
  const snapshot = await snapshotOwnedDirectory(group, { parentIdentity: rootSnapshot.directory })
  const result = await removeOwnedDirectory(group, snapshot, { parentIdentity: rootSnapshot.directory })
  assert.equal(result.removed, true)
  await assert.rejects(fs.stat(group), { code: 'ENOENT' })
  assert.ok((await fs.stat(root)).isDirectory())
  assert.equal(await fs.readFile(join(outside, 'audio.wav'), 'utf8'), 'generated original')
})

test('快照后目录被换成另一个目录时不删除其中的文件', async t => {
  const { area, group, outside } = await fixture(t)
  const snapshot = await snapshotOwnedDirectory(group)
  await fs.rename(group, join(area, 'held'))
  await fs.rename(outside, group)
  const result = await removeOwnedFiles(group, snapshot.directory, snapshot.files)
  assert.equal(result.bytes, 0)
  assert.equal(await fs.readFile(join(group, 'audio.wav'), 'utf8'), 'generated original')
})

test('连续清理不同目录，前一目录删除后仍能处理后一目录', async t => {
  const { root, group } = await fixture(t)
  const next = join(root, 'next')
  await fs.mkdir(next); await fs.writeFile(join(next, 'frame.jpg'), 'generated frame')
  const first = await snapshotOwnedDirectory(group), second = await snapshotOwnedDirectory(next)
  assert.equal((await removeOwnedDirectory(group, first)).removed, true)
  assert.equal((await removeOwnedDirectory(next, second)).removed, true)
  assert.deepEqual(await fs.readdir(root), [])
})
