import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, copyFile, symlink, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { freeLoopbackPort } from '../../lib/look/ocr/paddle-vl-engine.js'
import { createPaddleVlCandidate } from '../../scripts/ocr-bench-paddle-vl.mjs'

const fixtures = fileURLToPath(new URL('./fixtures/paddle-vl/', import.meta.url))

// 两个假进程由基准经真的 /usr/bin/env -i 和 /usr/bin/sandbox-exec 启动，和跑基准时一样。
const sandboxSkip = (() => {
  if (process.platform !== 'darwin') return '只有 macOS 有 /usr/bin/sandbox-exec'
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding:'utf8' })
  return probe.status === 0 ? false : '无法运行 /usr/bin/sandbox-exec（' + (probe.error?.code ?? (probe.stderr.trim() || '退出码 ' + probe.status)) + '），例如测试本身在沙箱里，sandbox-exec 不能嵌套'
})()

const gone = pid => {
  try {process.kill(pid, 0);return false} catch (error) {return error.code === 'ESRCH'}
}
/** close 在 ms 毫秒内没有返回就失败：关不掉进程时测试报错，不一直等下去。 */
async function within(promise, ms, message) {
  let timer
  try {return await Promise.race([promise, new Promise((_, reject) => {timer = setTimeout(() => reject(Error(message)), ms)})])} finally {clearTimeout(timer)}
}

/** 假模型目录里的 fake.json 决定假 worker 是否理会 stdin 关闭；两个假进程以可执行文件的形式代替两个 Python。 */
async function setup(t, control = {}, create = createPaddleVlCandidate) {
  const dir = await mkdtemp(join(tmpdir(), 'paddle-vl-bench-'))
  const model = join(dir, 'PaddleOCR-VL-1.8'), report = join(dir, 'report')
  for (const path of [model, report]) await mkdir(path)
  await writeFile(join(model, 'fake.json'), JSON.stringify({ report, ...control }))
  const executable = async name => {
    const file = join(dir, name + '.cjs')
    await writeFile(file, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(join(fixtures, name + '.mjs')).href)})\n`)
    await chmod(file, 0o755)
    return file
  }
  const candidate = create({ serverPython:await executable('bench-server'), python:await executable('bench-worker'),
    layoutDir:join(dir, 'PP-DocLayoutV3'), modelDir:model, port:await freeLoopbackPort(), chart:false, killGraceMs:300, readySeconds:600, timeoutSeconds:600 })
  const events = async () => (await readFile(join(report, 'events.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  t.after(async () => {
    // close 关不掉进程时（测试要拦的情况）最多等 60 秒，再用 SIGKILL 清掉留下的假进程。
    await within(candidate.close(), 60000, '').catch(() => {})
    for (const { pid } of (await events()).filter(e => e.event === 'start')) {
      try {process.kill(pid, 'SIGKILL')} catch {/* 进程已经退出（ESRCH） */}
    }
    await rm(dir, { recursive:true, force:true })
  })
  const image = join(dir, 'page.png')
  await writeFile(image, 'x')
  return { candidate, image, events }
}

// PaddlePaddle 的崩溃信号处理（glog 的 FailureSignalHandler）收到 SIGTERM 时会自己触发 SIGSEGV，每次关闭都在诊断报告目录留下 Python 崩溃报告。
test('基准候选关闭时不发 SIGTERM：worker 在 stdin 关闭后自己退出，服务随后被 SIGKILL，两个进程都退出', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t)
  const page = await f.candidate.recognize(f.image)
  assert.equal(page.truncated, false)
  const pids = (await f.events()).filter(e => e.event === 'start').map(e => e.pid)
  assert.equal(pids.length, 2)
  await within(f.candidate.close(), 60000, '基准没有关掉两个进程')
  assert.ok(pids.every(gone))
  const all = await f.events()
  assert.deepEqual(all.filter(e => e.event === 'term').map(e => e.role), [])
  assert.ok(all.some(e => e.role === 'worker' && e.event === 'stdin-end'))
})

test('worker 关了 stdin 仍不退出时，基准在 killGraceMs 后 SIGKILL 它，也不发 SIGTERM', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t, { ignoreStop:true })
  await f.candidate.recognize(f.image)
  const pids = (await f.events()).filter(e => e.event === 'start').map(e => e.pid)
  const begun = Date.now()
  await within(f.candidate.close(), 60000, '宽限期过后基准没有结束 worker')
  assert.ok(Date.now() - begun >= 250, 'worker 在宽限期内被结束')
  assert.ok(pids.every(gone))
  assert.deepEqual((await f.events()).filter(e => e.event === 'term').map(e => e.role), [])
})

test('含中文和空格的基准目录能找到 Python 脚本', {skip:sandboxSkip,timeout:120000}, async t => {
  const root = await mkdtemp(join(tmpdir(), '基准 测试-'))
  t.after(() => rm(root, { recursive:true, force:true }))
  const dir = join(root, 'scripts')
  await mkdir(dir)
  await symlink(new URL('../../lib/', import.meta.url), join(root, 'lib'), 'dir')
  for (const name of ['ocr-bench-paddle-vl.mjs', 'ocr-bench-paddle-vl.py']) {
    await copyFile(new URL('../../scripts/' + name, import.meta.url), join(dir, name))
  }
  const module = await import(pathToFileURL(join(dir, 'ocr-bench-paddle-vl.mjs')))
  const f = await setup(t, {}, module.createPaddleVlCandidate)
  await f.candidate.recognize(f.image)
  const worker = (await f.events()).find(e => e.role === 'worker' && e.event === 'start')
  assert.equal(await readFile(worker.script, 'utf8'), await readFile(join(dir, 'ocr-bench-paddle-vl.py'), 'utf8'))
})

for (const close of [false, true]) {
  test('基准健康检查受' + (close ? '关闭信号' : '启动期限') + '约束', { skip: sandboxSkip, timeout: 120000 }, async t => {
    const started = Promise.withResolvers()
    let aborted = false
    t.mock.method(globalThis, 'fetch', async (_url, { signal } = {}) => {
      started.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ ok: false }), 200)
        signal?.addEventListener('abort', () => { aborted = true; clearTimeout(timer); reject(signal.reason) }, { once: true })
      })
    })
    const f = await setup(t, {}, args => createPaddleVlCandidate({ ...args, readySeconds: close ? 0.6 : 0.04 }))
    const task = assert.rejects(f.candidate.recognize(f.image), close ? /关闭/ : /启动超时/)
    await started.promise
    if (close) await f.candidate.close()
    await task
    assert.equal(aborted, true)
    assert.ok((await f.events()).filter(e => e.event === 'start').every(e => gone(e.pid)))
  })
}
