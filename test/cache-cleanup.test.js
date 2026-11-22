import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createIo } from '../lib/io.js'
import { resolveConfig } from '../lib/dsh-config.js'

const HOUR = 3_600_000

for (const replacement of ['fresh-file', 'symlink']) {
  test(`媒体过期清理保留锁前${replacement === 'symlink' ? '换链指向的外部文件' : '已更新的文件'}`, async t => {
    const base = resolve('.local/review6/core')
    await fs.mkdir(base, { recursive: true })
    const area = await fs.mkdtemp(join(base, 'cache-cleanup-'))
    t.after(() => fs.rm(area, { recursive: true, force: true }))
    const root = join(area, 'cache'), group = join(root, 'media', 'owned'), outside = join(area, 'outside')
    await fs.mkdir(group, { recursive: true }); await fs.mkdir(outside)
    const file = join(group, 'audio.wav'), original = join(outside, 'audio.wav'), now = Date.now()
    await fs.writeFile(file, 'expired generated audio')
    await fs.writeFile(original, 'generated original')
    await fs.utimes(file, new Date(now - 26 * HOUR), new Date(now - 26 * HOUR))
    let changed = false
    const io = createIo({ cache: { dir: root, mediaFileTtlHours: 24 } }, { env: {}, lock: async (key, _signal, work) => {
      if (key === 'owned' && !changed) {
        changed = true
        if (replacement === 'symlink') {
          await fs.rename(group, join(root, 'held'))
          await fs.symlink(outside, group, 'dir')
        } else {
          await fs.writeFile(file, 'fresh generated audio')
          await fs.utimes(file, new Date(now), new Date(now))
        }
      }
      return work()
    } })
    await io.prune({ now, ttlMs: 14 * 24 * HOUR, maxBytes: 1e6 })
    assert.equal(changed, true)
    assert.equal(await fs.readFile(original, 'utf8'), 'generated original')
    if (replacement === 'fresh-file') assert.equal(await fs.readFile(file, 'utf8'), 'fresh generated audio')
  })
}

// 两个名字固定各注册一条；TMPDIR 没设时 tmpdir() 就是 /tmp，也不能少掉一条。
for (const [label, parent] of [['/tmp', '/tmp'], ['系统临时目录', tmpdir()]]) test(`配置临时目录原路径（${label}）后仍能初始化并回收过期缓存`, async t => {
  const root = await fs.mkdtemp(join(parent, 'media-look-cache-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const group = join(root, 'media', 'owned'), now = Date.now()
  await fs.mkdir(group, { recursive: true })
  const file = join(group, 'frame.jpg'), old = new Date(now - 30 * 24 * HOUR)
  await fs.writeFile(file, 'generated frame'); await fs.utimes(file, old, old)
  const io = createIo(resolveConfig({ cache: { dir: root } }), { env: {} })
  await io.initialize()
  await io.prune({ now, ttlMs: 14 * 24 * HOUR, maxBytes: 1e6 })
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  assert.equal(io.root, await fs.realpath(root))
  await io.temp(async path => { assert.ok(path.startsWith(io.root + '/tmp/')) })
})

test('初始化拒绝缓存根本身的符号链接', async t => {
  const base = resolve('.local/review6/core')
  await fs.mkdir(base, { recursive: true })
  const area = await fs.mkdtemp(join(base, 'cache-root-'))
  t.after(() => fs.rm(area, { recursive: true, force: true }))
  const actual = join(area, 'actual'), link = join(area, 'alias')
  await fs.mkdir(actual); await fs.symlink(actual, link, 'dir')
  const io = createIo(resolveConfig({ cache: { dir: link } }), { env: {} })
  await assert.rejects(io.initialize(), /符号链接/)
})

for (const link of [false, true]) test(`初始化后缓存根被${link ? '符号链接' : '其他目录'}替换，不采用替换对象清理`, async t => {
  const base = resolve('.local/review6/core')
  await fs.mkdir(base, { recursive: true })
  const area = await fs.mkdtemp(join(base, 'cache-root-replaced-'))
  t.after(() => fs.rm(area, { recursive: true, force: true }))
  const root = join(area, 'cache'), outside = join(area, 'outside'), now = Date.now()
  const io = createIo(resolveConfig({ cache: { dir: root } }), { env: {} })
  await io.initialize()
  const fixed = io.root, file = join(outside, 'media', 'owned', 'frame.jpg'), old = new Date(now - 30 * 24 * HOUR)
  await fs.mkdir(join(outside, 'media', 'owned'), { recursive: true })
  await fs.writeFile(file, 'generated original'); await fs.utimes(file, old, old)
  await fs.rename(root, join(area, 'held'))
  if (link) await fs.symlink(outside, root, 'dir')
  else await fs.rename(outside, root)
  await io.prune({ now, ttlMs: 14 * 24 * HOUR, maxBytes: 1e6 })
  assert.equal(io.root, fixed)
  assert.equal(await fs.readFile(join(link ? outside : root, 'media', 'owned', 'frame.jpg'), 'utf8'), 'generated original')
})
