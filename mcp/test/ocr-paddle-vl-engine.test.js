import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createPaddleVl, freeLoopbackPort, modelName } from '../../lib/look/ocr/paddle-vl-engine.js'
import { tryConnect } from './fixtures/paddle-vl/common.mjs'

const fixtures = fileURLToPath(new URL('./fixtures/paddle-vl/', import.meta.url))
const workerScript = fileURLToPath(new URL('../../lib/look/ocr/paddle_vl_worker.py', import.meta.url))
const launcherScript = fileURLToPath(new URL('../../lib/look/ocr/paddle_vl_server.py', import.meta.url))
const defaults = createConfig(Schema).resolveConfig({})
/** 把已发布的那一版（1.8 或 1.6）的 config.json 原样放进模型目录。 */
const release = (version, dir) => copyFile(join(fixtures, 'config-' + version + '.json'), join(dir, 'config.json'))

// 沙箱是这里要守的部分：两个假进程由引擎经真的 /usr/bin/sandbox-exec 和它生成的规则启动。
const sandboxSkip = (() => {
  if (process.platform !== 'darwin') return '只有 macOS 有 /usr/bin/sandbox-exec'
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding:'utf8' })
  return probe.status === 0 ? false : '无法运行 /usr/bin/sandbox-exec（' + (probe.error?.code ?? (probe.stderr.trim() || '退出码 ' + probe.status)) + '），例如测试本身在沙箱里，sandbox-exec 不能嵌套'
})()
const pythonSkip = (() => {
  if (process.platform === 'win32') return 'Windows 上没有 /usr/bin/python3'
  const probe = spawnSync('/usr/bin/python3', ['-I', '-c', 'import sys'], { timeout:60000 })
  return probe.status === 0 ? false : '无法运行 /usr/bin/python3'
})()

const gone = pid => {
  try {process.kill(pid, 0);return false} catch (error) {return error.code === 'ESRCH'}
}
// 条件里含启动 sandbox-exec 和假进程，慢机器上要几十秒；期限只用于不一直等下去。
async function until(check, ms = 60000) {
  const deadline = Date.now() + ms
  while (!await check()) {
    if (Date.now() > deadline) throw Error('等待超过 ' + ms + ' 毫秒')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** 不经引擎、直接向本机服务发一次 GET /health，返回状态码。 */
function healthStatus(port, authorization) {
  return new Promise((resolve, reject) => {
    const sent = httpRequest({ host:'127.0.0.1', port, path:'/health', agent:false, headers:authorization ? { authorization } : {} }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    sent.once('error', reject)
    sent.end()
  })
}

/** 子进程退出后给出 stdout 和退出码；用于测试进程自己也要应答请求的场合（spawnSync 会挡住事件循环）。 */
function run(command, args, { env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio:['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => {stdout += chunk})
    child.stderr.on('data', chunk => {stderr += chunk})
    child.once('error', reject)
    child.once('exit', code => resolve({ code, stdout, stderr }))
    child.stdin.end(input)
  })
}

/** 假模型目录里的 fake.json 决定假服务和假版面检测进程的行为；两个假进程以可执行文件的形式代替两个 Python。 */
async function setup(t, control = {}, overrides = {}, { allocatePort } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'paddle-vl-engine-'))
  const model = join(dir, 'PaddleOCR-VL-1.8'), layout = join(dir, 'PP-DocLayoutV3'), report = join(dir, 'report'), tmp = join(dir, 'look-tmp')
  for (const path of [model, layout, report]) await mkdir(path)
  const write = value => writeFile(join(model, 'fake.json'), JSON.stringify({ report, ...value }))
  await write(control)
  const executable = async name => {
    const file = join(dir, name + '.cjs')
    await writeFile(file, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(join(fixtures, name + '.mjs')).href)})\n`)
    await chmod(file, 0o755)
    return file
  }
  const settings = { ...defaults.ocr.layout['paddle-vl'], python:await executable('fake-worker'), serverPython:await executable('fake-server'),
    modelDir:model, layoutModelDir:layout, ...overrides }
  const warnings = []
  const engine = createPaddleVl({ settings, killGraceMs:300, tmpDir:tmp, logger:{ warn:message => warnings.push(message) }, ...(allocatePort ? { allocatePort } : {}) })
  t.after(async () => {await engine.close();await rm(dir, { recursive:true, force:true })})
  const image = join(dir, 'page.png')
  await sharp({ create:{ width:300, height:200, channels:3, background:'white' } }).png().toFile(image)
  const events = async () => (await readFile(join(report, 'events.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  const starts = async role => (await events()).filter(e => e.role === role && e.event === 'start')
  const pids = async () => (await events()).filter(e => e.event === 'start').map(e => e.pid)
  const emptied = () => until(async () => (await readdir(tmp)).length === 0)
  return { dir, tmp, model, layout, settings, engine, image, write, events, starts, pids, emptied, warnings }
}

test('available 在两个 Python 可执行、两个模型目录有推理文件时可用；缺的项写进原因，原因里没有本机路径', async t => {
  const f = await setup(t)
  const missing = await f.engine.available()
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /^PaddleOCR-VL 未安装（缺 .+）。需经用户批准后运行 scripts\/install-ocr\.mjs --install$/)
  for (const file of ['config.json', 'model.safetensors', 'inference.json', 'inference.pdiparams', 'inference.yml']) assert.ok(missing.reason.includes(file), file)
  for (const file of ['config.json', 'model.safetensors']) await writeFile(join(f.model, file), 'x')
  for (const file of ['inference.json', 'inference.pdiparams', 'inference.yml']) await writeFile(join(f.layout, file), 'x')
  assert.deepEqual(await f.engine.available(), { ok:true, model:'PaddleOCR-VL' })
  await writeFile(join(f.model, 'model.safetensors'), '')
  const empty = await f.engine.available()
  assert.match(empty.reason, /PaddleOCR-VL-1\.8 的 model\.safetensors/)
  assert.doesNotMatch(empty.reason, /config\.json|inference/)
  const unset = createPaddleVl({ settings:{ ...f.settings, python:join(f.dir, 'missing', 'python'), serverPython:join(f.dir, 'page.png') }, killGraceMs:300, tmpDir:f.tmp })
  const reason = (await unset.available()).reason
  assert.match(reason, /ocr\.layout\.paddle-vl\.python 指向的 Python/)
  assert.match(reason, /ocr\.layout\.paddle-vl\.serverPython 指向的 Python/)
  for (const text of [missing.reason, empty.reason, reason]) assert.equal(text.includes(f.dir), false)
})

test('模型名按 config.json 认：和 1.8、1.6 的发布版逐字节相同时写那一版，其他内容或缺文件写 PaddleOCR-VL，不写目录名', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paddle-vl-release-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  // 目录名故意写成另一版，再带一个像用户名的段：名字只能来自 config.json。
  const model = join(dir, 'someone', 'PaddleOCR-VL-1.6')
  await mkdir(model, { recursive:true })
  assert.equal(await modelName(model), 'PaddleOCR-VL')
  await release('1.8', model)
  assert.equal(await modelName(model), 'PaddleOCR-VL-1.8')
  await release('1.6', model)
  assert.equal(await modelName(model), 'PaddleOCR-VL-1.6')
  // 1.6 的 config.json 只改 transformers_version 的一位，就不再算发布版。
  const edited = (await readFile(join(model, 'config.json'), 'utf8')).replace('"4.55.0"', '"4.55.1"')
  await writeFile(join(model, 'config.json'), edited)
  assert.equal(await modelName(model), 'PaddleOCR-VL')
})

test('available 能用时带模型目录里的模型名：1.8 是默认，1.6 照样能用', async t => {
  const f = await setup(t)
  await writeFile(join(f.model, 'model.safetensors'), 'x')
  for (const file of ['inference.json', 'inference.pdiparams', 'inference.yml']) await writeFile(join(f.layout, file), 'x')
  for (const version of ['1.8', '1.6']) {
    await release(version, f.model)
    assert.deepEqual(await f.engine.available(), { ok:true, model:'PaddleOCR-VL-' + version }, version)
  }
})

test('结果里的模型名是启动进程时认出的：同一套进程里改了目录也不变，重新启动后跟着变', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t)
  await release('1.6', f.model)
  assert.equal((await f.engine.recognize(f.image)).model, 'PaddleOCR-VL-1.6')
  await release('1.8', f.model)
  assert.equal((await f.engine.recognize(f.image)).model, 'PaddleOCR-VL-1.6', '进程还是加载 1.6 时起的那一套')
  await f.engine.close()
  const again = createPaddleVl({ settings:f.settings, killGraceMs:300, tmpDir:f.tmp })
  t.after(() => again.close())
  const r = await again.recognize(f.image)
  assert.deepEqual([r.model, r.cold], ['PaddleOCR-VL-1.8', true])
  await again.close()
})

test('一页往返：结果带引擎名和模型名，块按原图像素给框和页内位置，插图接着 firstFigure 编号，公式删除残留分隔符；之后的页复用进程', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t, { blocks:3, labels:['doc_title', 'image', 'display_formula'], contents:['标题', '', String.raw`x^2+y^2=1 \]`] })
  await release('1.8', f.model)
  const r = await f.engine.recognize(f.image, { page:3, firstFigure:5 })
  assert.deepEqual([r.engine, r.model, r.width, r.height, r.truncated, r.cold, r.attempts], ['PaddleOCR-VL', 'PaddleOCR-VL-1.8', 300, 200, false, true, 1])
  assert.deepEqual(r.blocks.map(b => b.type), ['text', 'figure', 'formula'])
  assert.deepEqual(r.blocks[0].box, [30, 20, 270, 20, 270, 70, 30, 70])
  assert.ok(r.blocks.every(b => b.anchor.startsWith('p3@')))
  assert.equal(r.blocks[1].id, 'img5')
  assert.equal(r.blocks[2].latex, 'x^2+y^2=1')
  assert.equal(r.text, '标题\n\n$$x^2+y^2=1$$')
  assert.deepEqual(r.calls.map(c => c.finish), ['stop', 'stop', 'stop'])
  assert.ok(Number.isFinite(r.startup.readyMs) && Number.isFinite(r.ms))
  const next = await f.engine.recognize(f.image)
  assert.deepEqual([next.cold, next.startup], [false, undefined])
  assert.deepEqual([(await f.starts('server')).length, (await f.starts('worker')).length], [1, 1])
})

test('两个进程按约定的命令行起在本次的临时目录里，环境变量只有约定的几项，看不到测试进程设的哨兵变量和密钥', { skip:sandboxSkip, timeout:120000 }, async t => {
  const planted = { MEDIA_LOOK_PADDLE_SENTINEL:'sentinel', EXAMPLE_API_KEY:'not-a-key', SESSION_TOKEN:'not-a-token', CLIENT_SECRET:'not-a-secret' }
  Object.assign(process.env, planted)
  t.after(() => {for (const name of Object.keys(planted)) delete process.env[name]})
  const f = await setup(t)
  await f.engine.recognize(f.image)
  // 假进程是 Node，macOS 的 CoreFoundation 在进程启动时自己写入 __CF_USER_TEXT_ENCODING；sandbox-exec 下的 /usr/bin/env 看不到它，不是从宿主带过去的。
  const [server, worker] = [...await f.starts('server'), ...await f.starts('worker')]
    .map(e => ({ ...e, env:e.env.filter(name => name !== '__CF_USER_TEXT_ENCODING') }))
  const shared = ['DO_NOT_TRACK', 'HF_HUB_DISABLE_TELEMETRY', 'HF_HUB_OFFLINE', 'HOME', 'LANG', 'NO_PROXY', 'PATH', 'PYTHONDONTWRITEBYTECODE', 'TRANSFORMERS_OFFLINE', 'no_proxy']
  assert.deepEqual(server.env, [...shared, 'HF_HOME'].sort())
  assert.deepEqual(worker.env, [...shared, 'PADDLE_PDX_CACHE_HOME', 'PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK'].sort())
  for (const names of [server.env, worker.env]) assert.equal(names.some(name => /sentinel|key|token|secret/i.test(name)), false)
  const port = server.argv[server.argv.indexOf('--port') + 1]
  assert.deepEqual(server.argv, ['-I', '-B', launcherScript, '--host', '127.0.0.1', '--port', port, '--model', f.model, '--max-num-seqs', '4'])
  assert.deepEqual(worker.argv, ['-I', '-B', workerScript, f.layout, f.model, `http://127.0.0.1:${port}/v1`, worker.pages, '120'])
  for (const path of [server.home, worker.home, worker.pages]) assert.ok(path.startsWith(f.tmp + '/'), path)
  assert.notEqual(server.home, worker.home)
  await f.engine.close()
  assert.deepEqual(await readdir(f.tmp), [])
})

test('每次启动生成一个口令，只经 stdin 第一行交给两个进程，不进命令行参数、环境变量和日志；服务拒绝不带口令或口令不对的请求，版面检测进程带着口令的请求成功；重新启动换新口令', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t)
  assert.equal((await f.engine.recognize(f.image)).engine, 'PaddleOCR-VL')
  const [server] = await f.starts('server'), [worker] = await f.starts('worker')
  assert.match(server.key, /^[0-9a-f]{64}$/)
  assert.equal(worker.key, server.key)
  for (const started of [server, worker]) {
    assert.equal(started.argv.some(arg => arg.includes(server.key)), false, started.role + ' 的命令行参数里有口令')
    assert.equal(started.envText.includes(server.key), false, started.role + ' 的环境变量里有口令')
  }
  const port = Number(server.argv[server.argv.indexOf('--port') + 1])
  assert.deepEqual([await healthStatus(port), await healthStatus(port, 'Bearer ' + '0'.repeat(64)), await healthStatus(port, 'Bearer ' + server.key)], [401, 401, 200])
  assert.equal((await f.events()).filter(e => e.event === 'unauthorized').length, 2, '被拒绝的只有测试自己的两次请求，版面检测进程的请求都带着口令')
  await f.write({ workerError:'ValueError: 换一套进程' })
  await assert.rejects(f.engine.recognize(f.image), { message:'解析出错（ValueError）' })
  await f.write({})
  await f.engine.recognize(f.image)
  const keys = (await f.starts('server')).map(e => e.key)
  assert.equal(keys.length, 2)
  assert.notEqual(keys[0], keys[1])
  for (const key of keys) assert.equal(f.warnings.join('\n').includes(key), false, '日志里有口令')
})

test('两个进程在生成的沙箱规则下运行：只通本次分到的端口，连 1.1.1.1:443、连本机别的端口和监听别的端口都被拒', { skip:sandboxSkip, timeout:120000 }, async t => {
  const other = createServer(socket => socket.destroy())
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => other.close(resolve)))
  const f = await setup(t, { probe:true, otherPort:other.address().port })
  await f.engine.recognize(f.image)
  const [server] = await f.starts('server'), [worker] = await f.starts('worker')
  assert.deepEqual(worker.probe, { outbound:'EPERM', otherPort:'EPERM' })
  assert.deepEqual(server.probe, { listenOther:'EPERM', outbound:'EPERM' })
  assert.equal(await tryConnect(other.address().port, '127.0.0.1'), 'connected')
})

test('两页同时提交时排队串行：第二页在第一页返回后才发给版面检测进程，只起一套进程', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t)
  const [a, b] = await Promise.all([f.engine.recognize(f.image), f.engine.recognize(f.image)])
  const order = (await f.events()).filter(e => e.role === 'worker' && ['received', 'reply'].includes(e.event)).map(e => e.event)
  assert.deepEqual(order, ['received', 'reply', 'received', 'reply'])
  assert.deepEqual([a.cold, b.cold], [true, false])
  assert.deepEqual([(await f.starts('server')).length, (await f.starts('worker')).length], [1, 1])
})

test('close 先关版面检测进程的 stdin 再关服务的，各给 killGraceMs 宽限后 SIGKILL，不发 SIGTERM；都退出后删除临时目录，之后拒绝新页（空闲到期和插件重新加载都调用 close）', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t)
  await f.engine.recognize(f.image)
  const pids = await f.pids()
  await f.engine.close()
  assert.ok(pids.every(gone))
  assert.deepEqual(await readdir(f.tmp), [])
  const firstStop = role => f.events().then(all => all.find(e => e.role === role && ['term', 'stdin-end'].includes(e.event)))
  assert.ok((await firstStop('worker')).at <= (await firstStop('server')).at)
  // PaddlePaddle 的崩溃信号处理收到 SIGTERM 时会自己触发 SIGSEGV，留下崩溃报告，所以关闭只靠 stdin 和 SIGKILL。
  assert.equal((await f.events()).some(e => e.event === 'term'), false)
  await assert.rejects(f.engine.recognize(f.image), { message:'版面解析已关闭' })

  const stubborn = await setup(t, { ignoreStop:true })
  await stubborn.engine.recognize(stubborn.image)
  const stubbornPids = await stubborn.pids()
  const begun = Date.now()
  await stubborn.engine.close()
  assert.ok(Date.now() - begun >= 550)
  assert.ok(stubbornPids.every(gone))
  assert.deepEqual(await readdir(stubborn.tmp), [])
  const all = await stubborn.events(), stop = role => all.find(e => e.role === role && e.event === 'stdin-end')
  assert.ok(stop('server').at - stop('worker').at >= 250, '服务在版面检测进程的宽限期过后才收到关闭请求')
  assert.equal(all.some(e => e.event === 'term'), false)
})

/** pid 所在的进程组号。 */
const processGroup = pid => Number(spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], { encoding:'utf8' }).stdout.trim())

test('两个进程各在自己的进程组里，和起它们的进程不在一组', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t)
  await f.engine.recognize(f.image)
  const own = processGroup(process.pid), pids = await f.pids()
  assert.equal(pids.length, 2)
  for (const pid of pids) assert.notEqual(processGroup(pid), own, '进程 ' + pid + ' 和测试进程在同一个进程组')
})

// 停宿主时整个进程组收到的 SIGTERM 若到了版面检测进程，PaddlePaddle 的崩溃信号处理会自己触发 SIGSEGV，留下 Python 崩溃报告。
test('宿主所在的进程组收到 SIGTERM 时两个进程收不到；宿主退出后它们的 stdin 读到结束，自己退出', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t)
  const host = spawn(process.execPath, [join(fixtures, 'fake-host.mjs'), JSON.stringify({ settings:f.settings, tmpDir:f.tmp, image:f.image })],
    { detached:true, stdio:['ignore', 'pipe', 'pipe'] })
  t.after(async () => {
    // 测试要拦的情况下进程可能还在，用 SIGKILL 清掉，不留下假进程。
    for (const pid of [host.pid, ...await f.pids()]) {
      try {process.kill(pid, 'SIGKILL')} catch {/* 进程已经退出（ESRCH） */}
    }
  })
  const exited = new Promise(resolve => host.once('exit', (code, signal) => resolve({ code, signal })))
  await new Promise((resolve, reject) => {
    createInterface({ input:host.stdout }).once('line', resolve)
    host.once('exit', code => reject(Error('宿主在解析完一页之前退出，退出码 ' + code)))
  })
  const pids = await f.pids()
  assert.equal(pids.length, 2)
  process.kill(-host.pid, 'SIGTERM')
  assert.deepEqual(await exited, { code:null, signal:'SIGTERM' })
  await until(() => pids.every(gone))
  const all = await f.events()
  assert.deepEqual(all.filter(e => e.event === 'term').map(e => e.role), [])
  assert.deepEqual(all.filter(e => e.event === 'stdin-end').map(e => e.role).sort(), ['server', 'worker'])
})

test('超时时两个进程都被终止，本页报「版面解析超时」；第一页的时限是启动加解析，之后每页只算解析；下一页重新启动', { skip:sandboxSkip, timeout:120000 }, async t => {
  // 接管引擎按页设置的定时器：记下时长，由用例在请求到达服务后触发，结果与进程启动快慢无关。两个时长取引擎和假进程里没有别处用到的值。
  const startup = 700, parse = 600, limits = [], real = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms !== parse * 1000 && ms !== (startup + parse) * 1000) return real(callback, ms, ...args)
    limits.push({ ms, expire:callback })
    return real(() => {}, 0)
  })
  const f = await setup(t, {}, { timeoutSeconds:parse, startupTimeoutSeconds:startup })
  const completions = async () => (await f.events()).filter(e => e.event === 'completion').length
  /** 发一页，等服务收到它的块请求后触发时限。 */
  const expire = async count => {
    const rejected = assert.rejects(f.engine.recognize(f.image), { message:'版面解析超时' })
    await until(async () => await completions() === count)
    limits.at(-1).expire()
    await rejected
  }
  await f.engine.recognize(f.image)
  await f.write({ hang:true })
  await expire(2)
  const first = await f.pids()
  await until(() => first.every(gone))
  await f.emptied()
  await expire(3)
  assert.deepEqual(limits.map(limit => limit.ms / 1000), [startup + parse, parse, startup + parse])
  await f.write({})
  const r = await f.engine.recognize(f.image)
  assert.equal(r.cold, true)
  assert.equal((await f.starts('server')).length, 3)
  const before = (await f.pids()).slice(0, 4)
  assert.ok(before.every(gone))
  assert.ok(f.warnings.some(line => line.startsWith('PaddleOCR-VL 版面解析超时')))
})

test('取消时立刻抛出取消原因，两个进程都被终止且不写日志；下一页重新启动', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t, { hang:true })
  const controller = new AbortController(), reason = Error('测试取消')
  const pending = f.engine.recognize(f.image, { signal:controller.signal })
  await until(async () => (await f.events()).some(e => e.event === 'completion'))
  const begun = Date.now()
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  assert.ok(Date.now() - begun < 1000)
  const pids = await f.pids()
  await until(() => pids.every(gone))
  await f.emptied()
  assert.deepEqual(f.warnings, [])
  await f.write({})
  assert.equal((await f.engine.recognize(f.image)).cold, true)
  await assert.rejects(f.engine.recognize(f.image, { signal:AbortSignal.abort(reason) }), error => error === reason)
})

test('服务在页中途退出时等待中的页立刻失败，不等超时；服务就绪前退出时说明是启动失败；版面检测进程也被终止', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t, { exitOnCall:1, waitOnServerError:true }, { timeoutSeconds:60 })
  // 报错写服务退出、不是「版面解析超时」，说明没有等到时限。
  await assert.rejects(f.engine.recognize(f.image), { message:'服务已退出（退出码 7）' })
  const pids = await f.pids()
  await until(() => pids.every(gone))
  await f.emptied()
  assert.ok(f.warnings.some(line => line.startsWith('PaddleOCR-VL 服务已退出（退出码 7）')))
  const crashed = await setup(t, { crashOnStart:true }, { timeoutSeconds:60 })
  await assert.rejects(crashed.engine.recognize(crashed.image), { message:'服务启动失败（退出码 4）' })
})

test('版面检测进程回报错时本页失败：说明只写错误类型，原文只进日志；两个进程都被终止', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t, { workerError:"ModuleNotFoundError: No module named 'paddleocr' (/fixture/private/site-packages)" })
  await assert.rejects(f.engine.recognize(f.image), { message:'解析出错（ModuleNotFoundError）' })
  assert.ok(f.warnings.some(line => line.includes('/fixture/private/site-packages')))
  const pids = await f.pids()
  await until(() => pids.every(gone))
  await f.write({ workerError:'ServerNotReady: 服务在启动时限内未就绪' })
  await assert.rejects(f.engine.recognize(f.image), { message:'服务启动失败（120 秒内未就绪）' })
  await f.write({ workerError:'WrongServer: 端口上的服务加载的不是这个模型目录' })
  await assert.rejects(f.engine.recognize(f.image), { message:'服务启动失败（端口上不是本次启动的服务）' })
  await f.write({ workerError:'not a traceback' })
  await assert.rejects(f.engine.recognize(f.image), { message:'解析出错（未知错误）' })
})

test('分到的端口在服务绑定前被占用时换一个端口重来一次，再被占用就报错', { skip:sandboxSkip, timeout:120000 }, async t => {
  const held = []
  t.after(() => Promise.all(held.map(server => new Promise(resolve => server.close(resolve)))))
  const occupy = async port => {
    const server = createServer(socket => socket.destroy())
    await new Promise((resolve, reject) => {server.once('error', reject);server.listen(port, '127.0.0.1', resolve)})
    held.push(server)
  }
  let calls = 0
  const f = await setup(t, {}, {}, { allocatePort:async () => {const port = await freeLoopbackPort();if (++calls === 1) await occupy(port);return port} })
  const r = await f.engine.recognize(f.image)
  assert.equal(r.engine, 'PaddleOCR-VL')
  assert.equal(calls, 2)
  const ports = (await f.starts('server')).map(e => e.argv[e.argv.indexOf('--port') + 1])
  assert.equal(new Set(ports).size, 2)
  assert.ok(f.warnings.some(line => line.startsWith('PaddleOCR-VL 服务启动失败（本机端口被占用）')))
  let tries = 0
  const busy = await setup(t, {}, {}, { allocatePort:async () => {const port = await freeLoopbackPort();tries++;await occupy(port);return port} })
  await assert.rejects(busy.engine.recognize(busy.image), { message:'服务启动失败（本机端口被占用）' })
  assert.equal(tries, 2)
})

test('有块达到输出上限时整页重新解析：重新解析不再截断就用它的结果，仍截断时返回 truncated；truncatedRetries 为 0 时不重新解析；块请求带 maxBlockTokens', { skip:sandboxSkip, timeout:120000 }, async t => {
  const f = await setup(t, { finish:['length', 'stop'], contents:['第一遍', '第二遍'] })
  const fixed = await f.engine.recognize(f.image)
  assert.deepEqual([fixed.truncated, fixed.attempts, fixed.text], [false, 2, '第二遍'])
  assert.deepEqual((await f.events()).filter(e => e.event === 'completion').map(e => e.maxTokens), [4096, 4096])
  const stuck = await setup(t, { finish:['length', 'length'] })
  const still = await stuck.engine.recognize(stuck.image)
  assert.deepEqual([still.truncated, still.attempts], [true, 2])
  const once = await setup(t, { finish:['length'] }, { truncatedRetries:0, maxBlockTokens:1024 })
  const kept = await once.engine.recognize(once.image)
  assert.deepEqual([kept.truncated, kept.attempts, kept.calls[0].tokens], [true, 1, 1024])
  assert.deepEqual((await once.events()).filter(e => e.event === 'completion').map(e => e.maxTokens), [1024])
})

test('版面检测进程的协议（系统 python3 -I，不装 PaddleX）：stdin 第一行不是口令时退出码 2；拒绝相对路径、远程地址和越界参数，逐行报错后继续响应，stdin 关闭就退出', { skip:pythonSkip, timeout:120000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paddle-vl-worker-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const pages = join(dir, 'pages'), image = join(dir, 'page.png')
  await mkdir(pages)
  await writeFile(image, 'x')
  const env = { PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8' }
  const args = (url, scratch = pages) => ['-I', '-B', workerScript, join(dir, 'layout'), join(dir, 'model'), url, scratch, '5']
  const child = spawn('/usr/bin/python3', args('http://127.0.0.1:9/v1'), { env, stdio:['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL')) // 断言先失败时 worker 还在等 stdin，不结束它测试进程会一直挂着。
  const replies = []
  createInterface({ input:child.stdout }).on('line', line => replies.push(JSON.parse(line)))
  const request = (id, extra) => JSON.stringify({ id, image, maxEdge:2048, chart:false, maxBlockTokens:4096, ...extra })
  child.stdin.write([randomBytes(32).toString('hex'), '不是 JSON', request('relative', { image:'page.png' }), request('remote', { image:'https://example.com/page.png' }),
    request('edge', { maxEdge:100 }), request('tokens', { maxBlockTokens:0 }), request('valid')].join('\n') + '\n')
  await until(() => replies.length === 6)
  child.stdin.end()
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0)
  assert.deepEqual(replies.map(r => r.id), [null, 'relative', 'remote', 'edge', 'tokens', 'valid'])
  assert.match(replies[0].error, /^JSONDecodeError/)
  for (const reply of replies.slice(1, 3)) assert.match(reply.error, /绝对路径/)
  assert.match(replies[3].error, /maxEdge/)
  assert.match(replies[4].error, /maxBlockTokens/)
  assert.match(replies[5].error, /^ModuleNotFoundError/, '通过校验后才报出 PaddleX 未安装')
  assert.deepEqual(await readdir(pages), [])
  for (const url of ['http://1.1.1.1:443/v1', 'https://127.0.0.1:9/v1', 'http://localhost:9/v1', 'http://127.0.0.1:9/v1/chat']) {
    const refused = spawnSync('/usr/bin/python3', args(url), { env, input:'', encoding:'utf8' })
    assert.equal(refused.status, 2, url)
    assert.match(refused.stderr, /http:\/\/127\.0\.0\.1:端口\/v1/)
  }
  const relative = spawnSync('/usr/bin/python3', args('http://127.0.0.1:9/v1', 'pages'), { env, input:'', encoding:'utf8' })
  assert.equal(relative.status, 2)
  assert.match(relative.stderr, /绝对路径/)
  for (const input of ['', request('first') + '\n', 'A'.repeat(64) + '\n']) {
    const keyless = spawnSync('/usr/bin/python3', args('http://127.0.0.1:9/v1'), { env, input, encoding:'utf8' })
    assert.equal(keyless.status, 2, JSON.stringify(input.slice(0, 20)))
    assert.match(keyless.stderr, /口令/)
  }
})

test('版面检测进程等服务就绪时带上口令（系统 python3 -I）：口令对时返回；服务回 401 时立刻报 WrongServer，不等到启动时限', { skip:pythonSkip, timeout:120000 }, async t => {
  const key = randomBytes(32).toString('hex'), model = '/models/PaddleOCR-VL-1.8', seen = []
  const server = createHttpServer((request, response) => {
    seen.push(request.headers.authorization)
    if (request.headers.authorization !== 'Bearer ' + key) {response.writeHead(401);return response.end('{"detail":"Invalid API key"}')}
    response.writeHead(200, { 'content-type':'application/json' })
    response.end(JSON.stringify({ status:'healthy', loaded_model:model }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  // 只取 worker 里等服务就绪的那个函数来跑，PaddleX 不用装。
  const probe = ['import importlib.util, sys, time', 'from urllib.parse import urlsplit',
    'spec = importlib.util.spec_from_file_location("worker", sys.argv[1])', 'worker = importlib.util.module_from_spec(spec)', 'spec.loader.exec_module(worker)',
    'started = time.monotonic()', 'try:', '    worker.wait_for_server(urlsplit(sys.argv[2]), sys.argv[3], started + 120, sys.argv[4])', '    print("ready", time.monotonic() - started)',
    'except Exception as error:', '    print(type(error).__name__, time.monotonic() - started)'].join('\n')
  const wait = async token => (await run('/usr/bin/python3', ['-I', '-B', '-c', probe, workerScript, `http://127.0.0.1:${server.address().port}/v1`, model, token],
    { env:{ PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8' } })).stdout.trim().split(' ')
  assert.equal((await wait(key))[0], 'ready')
  assert.deepEqual([...new Set(seen)], ['Bearer ' + key])
  const [outcome, seconds] = await wait('0'.repeat(64))
  assert.equal(outcome, 'WrongServer')
  assert.ok(Number(seconds) < 60, '服务回 401 后又等了 ' + seconds + ' 秒')
})

test('服务启动器（系统 python3 -I，假的 mlx_vlm.server）：先从 stdin 第一行读口令并在进程里加上 --api-key，ps 看到的参数里没有口令；之后 stdin 关闭就退出；没有口令或口令不对时退出码 2', { skip:pythonSkip, timeout:120000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paddle-vl-launcher-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const site = join(dir, 'site'), server = join(site, 'mlx_vlm', 'server')
  await mkdir(server, { recursive:true })
  await writeFile(join(site, 'mlx_vlm', '__init__.py'), '')
  await writeFile(join(server, '__init__.py'), '')
  await writeFile(join(server, '__main__.py'), 'import json, sys, threading\nprint(json.dumps(sys.argv[1:]), flush=True)\nthreading.Event().wait()\n')
  // -I 下 Python 不读 PYTHONPATH，由这段引导代码把假包放进 sys.path，再像直接运行脚本那样运行启动器。
  const boot = 'import runpy, sys\nsys.path.insert(0, sys.argv[1])\nsys.argv = sys.argv[2:]\nrunpy.run_path(sys.argv[0], run_name="__main__")'
  const args = ['--host', '127.0.0.1', '--port', '9', '--model', '/models/PaddleOCR-VL-1.8', '--max-num-seqs', '4']
  const env = { PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8' }, key = randomBytes(32).toString('hex')
  const child = spawn('/usr/bin/python3', ['-I', '-B', '-c', boot, site, launcherScript, ...args], { env, stdio:['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL')) // 断言先失败时假服务一直等着，不结束它测试进程会一直挂着。
  const lines = []
  createInterface({ input:child.stdout }).on('line', line => lines.push(line))
  child.stdin.write(key + '\n')
  await until(() => lines.length === 1)
  assert.deepEqual(JSON.parse(lines[0]), [...args, '--api-key', key])
  const shown = spawnSync('/bin/ps', ['-o', 'args=', '-p', String(child.pid)], { encoding:'utf8' }).stdout
  assert.match(shown, /--max-num-seqs 4/)
  assert.equal(shown.includes(key), false)
  child.stdin.end()
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0)
  for (const input of ['', 'not-a-key\n', key.toUpperCase() + '\n']) {
    const refused = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', boot, site, launcherScript, ...args], { env, input, encoding:'utf8', timeout:60000 })
    assert.equal(refused.status, 2, JSON.stringify(input.slice(0, 20)))
    assert.match(refused.stderr, /口令/)
  }
})
