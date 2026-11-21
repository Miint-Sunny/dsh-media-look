import test from 'node:test'
import assert from 'node:assert/strict'
import { startMaintenance } from '../lib/maintenance.js'

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

test('到期清理在加载 30 秒后才执行第一轮，之后按间隔执行；启动步骤只跑一次，单步失败不影响后面的步骤', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const calls = [], warnings = []
  const maintenance = startMaintenance([
    { label: '下载视频清理', work: async () => { calls.push('downloads'); throw Error('下载登记损坏') } },
    { label: '过期临时目录清理', work: async () => { calls.push('temp') }, startupOnly: true },
    { label: '缓存回收', work: async () => { calls.push('cache') } },
  ], { intervalMs: 60_000, warn: message => warnings.push(message) })
  t.mock.timers.tick(29_999); await settle()
  assert.deepEqual(calls, [])
  t.mock.timers.tick(1); await settle()
  assert.deepEqual(calls, ['downloads', 'temp', 'cache'])
  t.mock.timers.tick(30_000); await settle()
  assert.deepEqual(calls, ['downloads', 'temp', 'cache', 'downloads', 'cache'])
  assert.deepEqual(warnings, ['下载视频清理失败：下载登记损坏', '下载视频清理失败：下载登记损坏'])
  await maintenance.stop()
  t.mock.timers.tick(600_000); await settle()
  assert.equal(calls.length, 5)
})

test('停止时等待正在执行的一轮结束，之后的步骤不再执行', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let release
  const calls = []
  const maintenance = startMaintenance([
    { label: '缓存回收', work: () => { calls.push('cache'); return new Promise(resolve => { release = resolve }) } },
    { label: '屏幕截图清理', work: async () => { calls.push('screens') } },
  ], { intervalMs: 60_000, warn: () => {} })
  t.mock.timers.tick(30_000); await settle()
  let stopped = false
  const stopping = maintenance.stop().then(() => { stopped = true })
  await settle()
  assert.equal(stopped, false)
  release(); await stopping
  assert.deepEqual(calls, ['cache'])
})
