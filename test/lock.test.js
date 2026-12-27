import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveConfig } from '../lib/dsh-config.js'
import { createIo, withDatabaseLock } from '../lib/io.js'
import { tempDir } from './support/temp-dir.js'

test('文件锁等待竞争者释放、记录到期时间、任务失败后释放资源', async () => {
  let now = 0, attempts = 0, expires, closed = false, rolledBack = false
  const db = { exec: sql => { if (sql === 'BEGIN IMMEDIATE' && attempts++ === 0) throw Error('database is locked'); if (sql === 'ROLLBACK') rolledBack = true }, prepare: () => ({ run: n => { expires = n } }), close: () => { closed = true } }
  await assert.rejects(withDatabaseLock({ db, now: () => now, leaseMs: 1000, waitMs: 500, sleep: async () => { now = 100 } }, async () => { throw Error('中断') }), /中断/)
  assert.equal(expires, 1100)
  assert.equal(attempts, 2)
  assert.equal(rolledBack, true)
  assert.equal(closed, true)
})

test('等待超时不抢占活跃锁', async () => {
  let now = 0, acquired = false, closed = false
  const db = { exec: () => { throw Error('database is locked') }, close: () => { closed = true } }
  await assert.rejects(withDatabaseLock({ db, now: () => now, leaseMs: 1000, waitMs: 100, sleep: async () => { now = 100 } }, async () => { acquired = true }), /等待超时/)
  assert.equal(acquired, false)
  assert.equal(closed, true)
})

test('共享锁可以同时有多个，独占锁等它们全部释放；普通锁互相排斥', async () => {
  const io = createIo(resolveConfig({ cache: { dir: await tempDir('look-lock-') } }))
  await io.initialize()
  const busy = { code: 'MEDIA_LOCK_BUSY' }, now = { waitMs: 0 }
  const hold = (key, options) => {
    const entered = Promise.withResolvers(), gate = Promise.withResolvers()
    const done = io.withLock(key, undefined, async () => { entered.resolve(); await gate.promise }, options)
    return { entered: entered.promise, release: async () => { gate.resolve(); await done } }
  }
  const first = hold('download-a', { mode: 'shared' }), second = hold('download-a', { mode: 'shared' })
  await Promise.all([first.entered, second.entered])
  await assert.rejects(io.withLock('download-a', undefined, () => assert.fail('仍有调用在使用'), { ...now, mode: 'exclusive' }), busy)
  await first.release()
  await assert.rejects(io.withLock('download-a', undefined, () => assert.fail('仍有调用在使用'), { ...now, mode: 'exclusive' }), busy)
  await second.release()
  const alone = hold('download-a', { mode: 'exclusive' })
  await alone.entered
  await assert.rejects(io.withLock('download-a', undefined, () => assert.fail('正在清理'), { ...now, mode: 'shared' }), busy)
  const waiting = io.withLock('download-a', undefined, async () => '等到了', { mode: 'shared' })
  await alone.release()
  assert.equal(await waiting, '等到了')

  const writer = hold('b')
  await writer.entered
  await assert.rejects(io.withLock('b', undefined, () => assert.fail('不应同时写'), now), busy)
  await writer.release()
})

test('另一个进程正在转写时，缓存回收不删除这份媒体的文件', async () => {
  const dir = await tempDir('look-lock-'), config = resolveConfig({ cache: { dir, pruneIntervalSeconds: 0 } })
  const mine = createIo(config), other = createIo(config), hash = 'a'.repeat(64)
  await mine.initialize(); await other.initialize()
  await mine.export(hash, { json: '{}', markdown: '', srt: '' })
  const group = join(mine.root, 'media', hash), expired = { now: Date.now() + 1e10, ttlMs: 1, maxBytes: 1e9 }
  await other.withLock(hash + '-transcript', undefined, async () => {
    await mine.prune(expired)
    assert.equal((await readdir(group)).length, 3)
  })
  await mine.prune(expired)
  await assert.rejects(readdir(group), { code: 'ENOENT' })
})
