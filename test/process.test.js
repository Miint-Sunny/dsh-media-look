import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runProcess, safeEnvironment } from '../lib/process.js'

function alive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

function kill(pid) {
  try { process.kill(pid, 'SIGKILL') }
  catch (error) { if (error.code !== 'ESRCH') throw error }
}

test('子进程环境剔除凭据', () => {
  assert.deepEqual(safeEnvironment({ PATH: '/bin', API_KEY: 'secret', token: 'secret', HOME: '/home' }), { PATH: '/bin', HOME: '/home' })
})

test('超时报错写实际秒数和调用方给的配置项；没有配置项时只写秒数', { skip: process.platform === 'win32', timeout: 20000 }, async () => {
  const run = extra => runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100, maxBytes: 1024, killGraceMs: 10, env: {}, ...extra })
  await assert.rejects(run({}), error => error.interruption === 'timeout' && error.message === '媒体处理超时（上限 0.1 秒，配置项 process.timeoutSeconds）')
  await assert.rejects(run({ timeoutSetting: 'asr.moss.timeoutSeconds' }), error => error.interruption === 'timeout' && error.message === '媒体处理超时（上限 0.1 秒，配置项 asr.moss.timeoutSeconds）')
  await assert.rejects(run({ timeoutSetting: null }), error => error.interruption === 'timeout' && error.message === '媒体处理超时（上限 0.1 秒）')
})

for (const [interruption, label] of [['cancelled', '取消'], ['timeout', '超时'], ['output_limit', '输出超限']]) {
  test(`${label}后主进程先退出，也会终止忽略 TERM 的后代再返回`, { skip: process.platform === 'win32', timeout: 120000 }, async t => {
    const abort = new AbortController()
    let leader, descendant, resolveReady, rejectReady
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    // 超时的一例接管总时限定时器，后代就绪后触发，结果与启动两个进程的快慢无关。
    const held = 617_000, real = globalThis.setTimeout
    let expire
    if (interruption === 'timeout') t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (ms !== held) return real(callback, ms, ...args)
      expire = callback
      return real(() => {}, 0)
    })
    const work = runProcess(process.execPath, [fileURLToPath(new URL('./support/process-tree.mjs', import.meta.url)), interruption], {
      env: {}, signal: abort.signal, timeoutMs: interruption === 'timeout' ? held : 60000,
      killGraceMs: 50, maxBytes: 1024,
      spawn: (command, args, options) => {
        leader = spawn(command, args, options)
        let output = ''
        leader.stdout.on('data', chunk => {
          output += chunk.toString()
          const match = output.match(/^ready (\d+)\n/)
          if (match) { descendant = Number(match[1]); resolveReady() }
        })
        leader.once('error', rejectReady)
        leader.once('close', () => { if (!descendant) rejectReady(Error('测试后代未就绪')) })
        return leader
      },
    }).then(value => ({ value }), error => ({ error }))
    t.after(async () => {
      abort.abort()
      if (leader?.pid) kill(-leader.pid)
      if (descendant) kill(descendant)
      await work
    })
    await ready
    if (interruption === 'cancelled') abort.abort()
    if (interruption === 'timeout') expire()
    const { error } = await work
    assert.equal(error?.code, 'PROCESS_INTERRUPTED')
    assert.equal(error.interruption, interruption)
    // 已结束后代的 PID 可短暂保留为僵尸记录；进程组消失才是这里检查的终止条件。
    assert.equal(alive(-leader.pid), false, '调用已返回，但进程组仍存在')
  })
}
