import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const server = fileURLToPath(new URL('../server.js', import.meta.url))
const preload = fileURLToPath(new URL('./fixtures/entry-process-preload.mjs', import.meta.url))
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { if (error.code === 'ESRCH') return false; throw error } }

async function until(read, message) {
  const limit = Date.now() + 60000
  do {
    const value = await read()
    if (value) return value
    await delay(20)
  } while (Date.now() < limit)
  assert.fail(message)
}

// waitSeconds 和 process.timeoutSeconds 要比启动子进程久：调用转到后台、或子进程超时退出以后，看到的就不是取消的结果。
async function start(t, stage) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-entry-cancel-')))
  const eventsFile = join(dir, 'process-events.jsonl')
  await writeFile(eventsFile, '')
  await writeFile(join(dir, 'config.json'), JSON.stringify({
    keysFile: join(dir, 'fake-credentials.txt'), offlineOnly: true, router: { power: 'ac' },
    mcp: { allowedRoots: [dir], waitSeconds: 600 }, process: { timeoutSeconds: 600, killGraceMs: 100 },
    download: { cleanupIntervalSeconds: 3600 },
  }))
  await writeFile(join(dir, 'input.bmp'), 'synthetic image conversion input')
  const child = spawn(process.execPath, ['--import', preload, server], {
    cwd: dir, stdio: ['pipe', 'pipe', 'pipe'],
    env: { HOME: dir, DSH_HOME: join(dir, 'fake-dsh'), MEDIA_LOOK_HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin', MEDIA_LOOK_TEST_EVENTS: eventsFile, MEDIA_LOOK_TEST_STAGE: stage },
  })
  const ended = once(child, 'close'), waiting = new Map()
  const events = async () => (await readFile(eventsFile, 'utf8')).split('\n').slice(0, -1).filter(Boolean).map(JSON.parse)
  let buffer = '', stderr = '', id = 0
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.on('data', chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      waiting.get(message.id)?.(message); waiting.delete(message.id)
    }
  })
  t.after(async () => {
    for (const pid of new Set((await events()).map(event => event.pid))) {
      try { process.platform === 'win32' ? process.kill(pid, 'SIGKILL') : process.kill(-pid, 'SIGKILL') }
      catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
    try { await ended } finally { clearTimeout(timer); await rm(dir, { recursive: true, force: true }) }
  })
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  const request = (method, params) => {
    const requestId = ++id
    const response = new Promise(resolve => waiting.set(requestId, resolve))
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
    return { id: requestId, response }
  }
  const initialized = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'entry-cancel-test', version: '1' } }).response
  assert.ok(initialized.result, stderr)
  notify('notifications/initialized', {})
  return { dir, request, notify, events }
}

for (const stage of ['state', 'capture', 'convert']) {
  test('生产 MCP 入口取消 ' + stage + ' 后结束媒体子进程', { timeout: 180000 }, async t => {
    const mcp = await start(t, stage)
    const call = mcp.request('tools/call', { name: 'look', arguments: { target: stage === 'convert' ? join(mcp.dir, 'input.bmp') : 'screen' } })
    const started = await until(async () => (await mcp.events()).find(event => event.stage === stage && event.event === 'started'), '未进入合成媒体进程')
    mcp.notify('notifications/cancelled', { requestId: call.id, reason: '取消合成媒体测试' })
    await until(async () => (await mcp.events()).some(event => event.pid === started.pid && event.event === 'terminated'), '取消未终止 ' + stage + ' 子进程')
    await until(() => !alive(started.pid), '取消后子进程仍然存活')
  })
}
