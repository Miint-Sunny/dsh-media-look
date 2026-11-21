import test from 'node:test'
import assert from 'node:assert/strict'
import { withDatabaseLock } from '../lib/io.js'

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
