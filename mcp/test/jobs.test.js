import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createJobs } from '../../lib/look/jobs.js'

const execFileAsync = promisify(execFile)

async function assertResultsReleased({ keepMs, idleMs, retainResult = true }) {
  await execFileAsync(process.execPath, ['--expose-gc', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { setImmediate as turn, setTimeout as sleep } from 'node:timers/promises'
    import { createJobs } from ${JSON.stringify(new URL('../../lib/look/jobs.js', import.meta.url).href)}
    const { keepMs, idleMs, retainResult } = JSON.parse(process.argv[1])
    const jobs = createJobs({ keepMs })
    const references = []
    for (let index = 0; index < 16; index++) {
      await jobs.run(String(index), async () => {
        const value = Buffer.alloc(4 * 1024 * 1024, index)
        references.push(new WeakRef(value))
        return value
      }, { waitMs: 1000, retainResult })
    }
    await sleep(idleMs)
    for (let round = 0; round < 3; round++) {
      await turn()
      globalThis.gc()
    }
    assert.equal(references.filter(reference => reference.deref()).length, 0, '任务表仍保留结果 Buffer')
    assert.equal(jobs.busy(), false)
  `, JSON.stringify({ keepMs, idleMs, retainResult })], { timeout: 60000 })
}

test('做得完就直接给结果', async () => {
  const jobs = createJobs({ keepMs: 60000 })
  assert.deepEqual(await jobs.run('a', async () => 42, { waitMs: 1000 }), { state: 'done', value: 42 })
})

test('超过等待时间先返回进行中，再调一次拿到结果', async () => {
  const jobs = createJobs({ keepMs: 60000 })
  let calls = 0
  const task = async () => { calls++; await sleep(100); return 'ok' }
  const first = await jobs.run('slow', task, { waitMs: 20 })
  assert.equal(first.state, 'pending')
  assert.ok(first.elapsedMs >= 15)
  await sleep(120)
  assert.deepEqual(await jobs.run('slow', task, { waitMs: 20 }), { state: 'done', value: 'ok' })
  assert.equal(calls, 1)
})

test('同一个键同时调用两次只跑一份', async () => {
  const jobs = createJobs({ keepMs: 60000 })
  let calls = 0
  const task = async () => { calls++; await sleep(30); return calls }
  const [a, b] = await Promise.all([jobs.run('k', task, { waitMs: 1000 }), jobs.run('k', task, { waitMs: 1000 })])
  assert.deepEqual(a, { state: 'done', value: 1 })
  assert.deepEqual(b, { state: 'done', value: 1 })
  assert.equal(calls, 1)
})

test('失败的任务报告一次后清掉，下次重跑', async () => {
  const jobs = createJobs({ keepMs: 60000 })
  let calls = 0
  const task = async () => { calls++; if (calls === 1) throw Error('boom'); return 'second' }
  const first = await jobs.run('f', task, { waitMs: 1000 })
  assert.equal(first.state, 'failed')
  assert.equal(first.error.message, 'boom')
  assert.deepEqual(await jobs.run('f', task, { waitMs: 1000 }), { state: 'done', value: 'second' })
})

test('后台失败的任务在下次调用时报告一次', async () => {
  const jobs = createJobs({ keepMs: 60000 })
  let calls = 0
  const task = async () => { calls++; await sleep(40); if (calls === 1) throw Error('late'); return 'retry' }
  assert.equal((await jobs.run('g', task, { waitMs: 5 })).state, 'pending')
  await sleep(60)
  const second = await jobs.run('g', task, { waitMs: 5 })
  assert.equal(second.state, 'failed')
  assert.equal(second.error.message, 'late')
})

test('结果超过 keepMs 就清掉', async () => {
  let now = 0
  const jobs = createJobs({ keepMs: 1000, now: () => now })
  let calls = 0
  const task = async () => ++calls
  assert.deepEqual(await jobs.run('e', task, { waitMs: 100 }), { state: 'done', value: 1 })
  now = 500
  assert.deepEqual(await jobs.run('e', task, { waitMs: 100 }), { state: 'done', value: 1 })
  assert.equal(calls, 1)
  now = 2000
  assert.deepEqual(await jobs.run('e', task, { waitMs: 100 }), { state: 'done', value: 2 })
  assert.deepEqual(await jobs.run('e', task, { waitMs: 100 }), { state: 'done', value: 2 })
  assert.equal(calls, 2)
})

test('完成结果到期后释放 Buffer，无需再次访问任务表', async () => {
  await assertResultsReleased({ keepMs: 20, idleMs: 30 })
})

test('不保留结果时交付后释放 Buffer', async () => {
  await assertResultsReleased({ keepMs: 60000, idleMs: 0, retainResult: false })
})

test('运行中任务不受保留期影响，完成后仍可获取结果', async () => {
  const jobs = createJobs({ keepMs: 10 })
  let finish
  const completion = new Promise(resolve => { finish = resolve })
  let calls = 0
  const task = async () => { calls++; await completion; return 'ok' }
  const first = jobs.run('active', task, { waitMs: 1 })
  await sleep(30)
  assert.equal((await first).state, 'pending')
  assert.equal(jobs.busy(), true)
  const second = jobs.run('active', task, { waitMs: 1000 })
  finish()
  assert.deepEqual(await second, { state: 'done', value: 'ok' })
  assert.deepEqual(await jobs.run('active', task, { waitMs: 1000 }), { state: 'done', value: 'ok' })
  assert.equal(calls, 1)
  assert.equal(jobs.busy(), false)
})

test('长保留期不会因定时器时长上限提前到期', async () => {
  const jobs = createJobs({ keepMs: 2 ** 31 })
  let calls = 0
  const task = async () => ++calls
  assert.deepEqual(await jobs.run('long', task, { waitMs: 1000 }), { state: 'done', value: 1 })
  await sleep(10)
  assert.deepEqual(await jobs.run('long', task, { waitMs: 1000 }), { state: 'done', value: 1 })
})

test('进行中的结果带上任务最近报告的进度', async () => {
  const jobs = createJobs({ keepMs: 60000 })
  const task = async report => { report({ stage: 'transcribe', done: 2, total: 5 }); await sleep(80); return 'ok' }
  const first = await jobs.run('p', task, { waitMs: 20 })
  assert.equal(first.state, 'pending')
  assert.deepEqual(first.progress, { stage: 'transcribe', done: 2, total: 5 })
})
