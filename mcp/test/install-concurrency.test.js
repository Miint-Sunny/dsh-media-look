import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../manage.js'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await pause(10)
  }
  return check()
}

function spawnWorker(args, env = {}) {
  const proc = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  proc.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const exited = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal, stderr })))
  return { proc, exited }
}

async function fakePackage(root, name) {
  const dir = join(root, name)
  await mkdir(join(dir, 'mcp'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'media-look-mcp', version: name, mediaLookServerLease: 1 }))
  await writeFile(join(dir, 'mcp', 'server.js'), '')
  return dir
}

test('并发安装切换 current 时不会删除另一个进程刚切上的版本', async t => {
  const root = await mkdtemp(join(tmpdir(), 'look-install-lock-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const dataDir = join(root, 'data')
  const current = join(dataDir, 'app', 'current')
  const old = await fakePackage(root, '1.0.0')
  const first = await fakePackage(root, '1.1.0')
  const second = await fakePackage(root, '1.2.0')
  await install({ from: old, dataDir })

  const switched = join(root, 'first-switched')
  const release = join(root, 'release-first')
  const secondStarted = join(root, 'second-started')
  const secondDone = join(root, 'second-done')
  const worker = join(root, 'install-worker.mjs')
  const preload = join(root, 'pause-after-current.mjs')
  await writeFile(worker, `
    import { writeFile } from 'node:fs/promises'
    import { pathToFileURL } from 'node:url'
    const [manager, from, dataDir, started, done] = process.argv.slice(2)
    await writeFile(started, '')
    const { install } = await import(pathToFileURL(manager))
    await install({ from, dataDir })
    await writeFile(done, '')
  `)
  await writeFile(preload, `
    import { createRequire, syncBuiltinESMExports } from 'node:module'
    import { existsSync, writeFileSync } from 'node:fs'
    import { basename } from 'node:path'
    const fsp = createRequire(import.meta.url)('node:fs/promises')
    const rename = fsp.rename
    fsp.rename = async (from, to) => {
      const result = await rename(from, to)
      if (to === process.env.INSTALL_LOCK_TEST_CURRENT && basename(from).startsWith('.current.')) {
        writeFileSync(process.env.INSTALL_LOCK_TEST_SWITCHED, '')
        const cell = new Int32Array(new SharedArrayBuffer(4))
        const deadline = Date.now() + 120000
        while (!existsSync(process.env.INSTALL_LOCK_TEST_RELEASE)) {
          if (Date.now() >= deadline) throw new Error('测试同步点超时')
          Atomics.wait(cell, 0, 0, 10)
        }
      }
      return result
    }
    syncBuiltinESMExports()
  `)

  const common = [worker, join(repo, 'mcp', 'manage.js'), first, dataDir]
  const firstChild = spawnWorker(['--import', preload, ...common, join(root, 'first-started'), join(root, 'first-done')], {
    INSTALL_LOCK_TEST_CURRENT: current,
    INSTALL_LOCK_TEST_SWITCHED: switched,
    INSTALL_LOCK_TEST_RELEASE: release,
  })
  try {
    assert.equal(await waitFor(() => existsSync(switched)), true, '第一个进程应先切换 current 并停在清理前')
    const secondChild = spawnWorker([worker, join(repo, 'mcp', 'manage.js'), second, dataDir, secondStarted, secondDone])
    try {
      assert.equal(await waitFor(() => existsSync(secondStarted)), true, '第二个进程应已开始安装')
      // 未串行化时第二个安装会在第一个继续清理前完成；串行化时它会等第一个释放锁。
      await waitFor(() => existsSync(secondDone), 1500)
    } finally {
      writeFileSync(release, '')
    }

    const [firstExit, secondExit] = await Promise.all([firstChild.exited, secondChild.exited])
    assert.deepEqual([firstExit.code, secondExit.code], [0, 0], `${firstExit.stderr}\n${secondExit.stderr}`)
    const active = await readlink(current)
    assert.equal(existsSync(join(dirname(current), active, 'package.json')), true, `current 指向已删除的版本 ${active}`)
  } finally {
    writeFileSync(release, '')
    if (firstChild.proc.exitCode === null) firstChild.proc.kill('SIGTERM')
  }
})
