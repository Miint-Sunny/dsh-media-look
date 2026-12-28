/** PaddleOCR-VL 本机版面引擎（默认模型 PaddleOCR-VL-1.8）：mlx_vlm.server 和 PaddleX 版面检测进程一起起停，各在只放行 127.0.0.1 上一个端口的 sandbox-exec 里运行，一次解析一页。 */
import { spawn as spawnProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { formatRegion } from '../anchor.js'
import { ocrInstall } from '../install-hints.js'
import { errorType } from './layout.js'
import { cleanFormula, paddleBlocks, truncated } from './paddle-vl.js'

const launcher = fileURLToPath(new URL('./paddle_vl_server.py', import.meta.url))
const worker = fileURLToPath(new URL('./paddle_vl_worker.py', import.meta.url))
// install-ocr.mjs 不带参数只做预检，安装要加 --install。
const install = ocrInstall('--install')
const deny = '(version 1)(allow default)(deny network*)'
const blockText = block => block.latex ? '$$' + block.latex + '$$' : block.markdown || block.text || ''
const positive = value => Number.isSafeInteger(value) && value > 0
/** 已发布的两版模型的 config.json（git blob SHA-1，和安装清单里的写法相同）对应的模型名；两版的 config.json 内容只差 transformers_version。 */
const RELEASES = {
  f11966ef00420bf924f98667625da2fd15f17ba3:'PaddleOCR-VL-1.8',
  c54711466ae75457f8e57b909a49dae570bfa5c5:'PaddleOCR-VL-1.6',
}

/** 认出模型目录里是哪一版：config.json 和已发布的哪一版逐字节相同，就返回那一版的名字；都不是或读不了时返回 PaddleOCR-VL。不用目录名，因为它可能带用户名。
 * @param {string} dir 模型目录。
 * @returns {Promise<string>} 模型名。
 */
export async function modelName(dir) {
  let bytes
  try {bytes = await readFile(join(dir, 'config.json'))} catch {return 'PaddleOCR-VL'} // 缺文件由 available() 报告，这里只定名字。
  return RELEASES[createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')] ?? 'PaddleOCR-VL'
}

/** 服务进程的沙箱规则：只能在 127.0.0.1 的 port 上监听和接受连接，其余网络一律拒绝。
 * @param {number} port 本次启动分到的端口。
 * @returns {string} sandbox-exec -p 的规则文本。
 */
const serverProfile = port => `${deny}(allow network-bind (local ip "localhost:${port}"))(allow network-inbound (local ip "localhost:${port}"))`

/** 版面检测进程的沙箱规则：只能连 127.0.0.1 的 port，其余网络一律拒绝。
 * @param {number} port 本次启动分到的端口。
 * @returns {string} sandbox-exec -p 的规则文本。
 */
export const workerProfile = port => `${deny}(allow network-outbound (remote ip "localhost:${port}"))`

/** 在 127.0.0.1 上取一个当前空闲的端口。端口关闭后才交给服务，服务加载完权重才绑定，这段时间里可能被别的进程占用，所以服务报「address already in use」时换端口重来一次。
 * @returns {Promise<number>} 端口号。
 */
export async function freeLoopbackPort() {
  const probe = createServer()
  await new Promise((resolve, reject) => {probe.once('error', reject);probe.listen(0, '127.0.0.1', resolve)})
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  return port
}

/** 两个进程共用的环境变量；spawn 的 env 不继承父进程。-I 让 Python 忽略 PYTHON* 变量，不写字节码靠命令行的 -B。 */
function environment(home, extra) {
  return { PATH:'/usr/bin:/bin:/usr/sbin', LANG:'en_US.UTF-8', NO_PROXY:'127.0.0.1,localhost', no_proxy:'127.0.0.1,localhost',
    HF_HUB_OFFLINE:'1', TRANSFORMERS_OFFLINE:'1', HF_HUB_DISABLE_TELEMETRY:'1', DO_NOT_TRACK:'1', PYTHONDONTWRITEBYTECODE:'1', HOME:home, ...extra }
}

function describe(exit) {
  return exit.code !== null ? '退出码 ' + exit.code : exit.signal ? '信号 ' + exit.signal : '无法启动'
}

function validReply(r) {
  return positive(r.width) && positive(r.height) && positive(r.inputWidth) && positive(r.inputHeight) && Number.isFinite(r.ms) &&
    Array.isArray(r.parsing) && r.parsing.every(b => typeof b?.block_label === 'string' && (typeof b.block_content === 'string' || b.block_content === null) &&
      Array.isArray(b.block_bbox) && b.block_bbox.length === 4 && b.block_bbox.every(Number.isFinite)) &&
    Array.isArray(r.calls) && r.calls.every(c => typeof c?.finish === 'string' || c?.finish === null) &&
    (r.startup === undefined || Number.isFinite(r.startup?.pipelineMs) && Number.isFinite(r.startup.readyMs))
}

/**
 * 创建 PaddleOCR-VL 引擎，模型是 settings.modelDir 里的那一版（默认 PaddleOCR-VL-1.8）。第一页到来时同时起服务和版面检测进程，之后常驻，直到 close()；空闲多久关闭由调用方（运行时的版面引擎链）决定。
 * 平台和 ocr.layout.enabled 也由调用方检查。超时、取消、任一进程退出或某一页报错时两个进程都发 SIGKILL，本页失败，下一页重新启动。
 * 每次启动生成一个口令（32 个随机字节的十六进制），只作为 stdin 的第一行交给两个进程：服务拒绝不带 Authorization: Bearer 口令的请求，
 * 本机别的进程和网页就不能借它读本机图片；口令不进命令行参数（ps 能看到）、环境变量和日志。
 * 进程的 stderr 末尾只写进 logger，不进错误说明，因为里面可能有带用户名的路径。
 * 两个进程各在自己的进程组里（spawn 的 detached），宿主所在的进程组收到的信号到不了它们；宿主退出后，它们的 stdin 读到结束，自己退出。
 * @param {{settings:object,killGraceMs:number,tmpDir:string,logger?:{warn:(message:string)=>void},spawn?:Function,allocatePort?:()=>Promise<number>}} options
 *   settings 是配置里的 ocr.layout['paddle-vl']；killGraceMs 是 process.killGraceMs；tmpDir 是本次加载独占的工作目录，每次启动在下面建一个子目录，进程退出后删除；
 *   spawn 和 allocatePort 默认用 node:child_process 的 spawn 和 freeLoopbackPort。
 * @returns {{available:()=>Promise<{ok:boolean,reason?:string,model?:string}>,recognize:(image:string,options?:{page?:number,firstFigure?:number,signal?:AbortSignal})=>Promise<object>,close:()=>Promise<void>}}
 *   available 能用时带 model（modelName 认出的模型名）。
 *   recognize 串行处理，返回 {engine:'PaddleOCR-VL', model, width, height, text, blocks, ms, truncated, cold, attempts, calls, startup?}：model 是启动进程时 modelName 认出的模型名；
 *   blocks 与 LightOnOCR 的块字段相同，公式已清理；有块达到输出上限时整页重新解析 truncatedRetries 次，truncated 指最后一次；ms 是本页从调用到返回的总耗时，
 *   cold 表示本页启动了进程，startup 是这次启动里版面检测进程建好管线和等到服务就绪的毫秒数（从它自己启动算起）。
 *   失败时错误的 message 是原因短语，不带引擎名，调用方在前面写「PaddleOCR-VL 未完成：」；取消时抛出 signal 的 reason。
 */
export function createPaddleVl({ settings, killGraceMs, tmpDir, logger, spawn = spawnProcess, allocatePort = freeLoopbackPort }) {
  let current, teardown = Promise.resolve(), queue = Promise.resolve(), closed = false
  const tail = proc => proc.tail.trim().slice(-1500) || '（无）'
  const failures = {
    ServerNotReady: () => '服务启动失败（' + settings.startupTimeoutSeconds + ' 秒内未就绪）',
    WrongServer: () => '服务启动失败（端口上不是本次启动的服务）',
  }

  /**
   * stdout 为 true 时标准输出也进 tail；版面检测进程的标准输出是回复，不进日志。
   * detached 只为让进程自成一个进程组：停宿主时发给整个进程组的 SIGTERM 若到了版面检测进程，PaddlePaddle 的崩溃信号处理会接住它、
   * 自己触发 SIGSEGV，留下 Python 崩溃报告。
   */
  function launch(profile, args, home, env, { stdout = false } = {}) {
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, ...args], { cwd:home, env:environment(home, env), stdio:['pipe', 'pipe', 'pipe'], detached:true })
    const proc = { child, tail:'', exit:undefined }
    proc.exited = new Promise(resolve => {
      const done = (code, signal) => {if (!proc.exit) {proc.exit = { code, signal };resolve(proc.exit)}}
      child.once('exit', done)
      child.once('error', error => {proc.tail += error.message;done(null, null)})
    })
    const keep = chunk => {proc.tail = (proc.tail + chunk).slice(-4000)}
    child.stderr.on('data', keep)
    if (stdout) child.stdout.on('data', keep)
    child.stdin.on('error', () => {}) // 写入失败时进程已退出，由 exit 事件报告。
    return proc
  }

  /** 两个进程都发 SIGKILL，等待中的页以 error 失败；quiet 用于取消，不写日志；detail 是版面检测进程回的原始错误，只进日志。 */
  function fail(state, error, { quiet = false, detail } = {}) {
    if (state.dead) return
    state.dead = true
    state.error = error
    if (current === state) current = undefined
    for (const proc of [state.worker, state.server]) if (!proc.exit) proc.child.kill('SIGKILL')
    if (!quiet) logger?.warn('PaddleOCR-VL ' + error.message + (detail ? '：' + detail : '') + '。服务输出末尾：' + tail(state.server) + '\n版面检测进程输出末尾：' + tail(state.worker))
    state.pending?.reject(error)
  }

  /**
   * 关 stdin 让进程自己退出：版面检测进程解析完手上的页就退出，服务由启动器退出；killGraceMs 后还在就 SIGKILL。
   * 不发 SIGTERM：PaddlePaddle 装的崩溃信号处理（glog 的 FailureSignalHandler）会接住它，打印堆栈时自己触发 SIGSEGV，
   * 每次关闭都会在用户的诊断报告目录留下一份 Python 崩溃报告。
   */
  async function terminate(proc) {
    if (proc.exit) return
    proc.child.stdin.end()
    const timer = setTimeout(() => proc.child.kill('SIGKILL'), killGraceMs)
    await proc.exited
    clearTimeout(timer)
  }

  /** 先关版面检测进程，再关服务，各给 killGraceMs 的宽限后 SIGKILL；两个都退出后删除这次启动的临时目录。 */
  async function stop(state) {
    if (!state.dead) {
      state.dead = true
      state.error = Error('版面解析已关闭')
      if (current === state) current = undefined
      state.pending?.reject(state.error)
      await terminate(state.worker)
      await terminate(state.server)
    }
    await state.stopped
  }

  async function start() {
    await teardown
    await mkdir(tmpDir, { recursive:true, mode:0o700 })
    const dir = await mkdtemp(join(tmpDir, 'paddle-vl-'))
    let port
    try {
      for (const name of ['server', 'worker', 'pages']) await mkdir(join(dir, name), { mode:0o700 })
      port = await allocatePort()
    } catch (error) {await rm(dir, { recursive:true, force:true });throw error}
    const model = await modelName(settings.modelDir)
    const key = randomBytes(32).toString('hex')
    const server = launch(serverProfile(port), [settings.serverPython, '-I', '-B', launcher, '--host', '127.0.0.1', '--port', String(port),
      '--model', settings.modelDir, '--max-num-seqs', String(settings.maxConcurrentBlocks)], join(dir, 'server'), { HF_HOME:join(dir, 'server', 'hf') }, { stdout:true })
    // uvicorn 绑定端口后写这一行；在这之前退出算启动失败，端口被占也只会发生在这之前。
    for (const stream of [server.child.stdout, server.child.stderr]) stream.on('data', () => {server.ready ||= /Uvicorn running on/.test(server.tail)})
    const proc = launch(workerProfile(port), [settings.python, '-I', '-B', worker, settings.layoutModelDir, settings.modelDir, `http://127.0.0.1:${port}/v1`,
      join(dir, 'pages'), String(settings.startupTimeoutSeconds)], join(dir, 'worker'),
    { PADDLE_PDX_CACHE_HOME:join(dir, 'worker', 'paddlex'), PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK:'True' })
    for (const { child } of [server, proc]) child.stdin.write(key + '\n')
    const state = { server, worker:proc, pending:null, dead:false, model }
    state.stopped = Promise.all([server.exited, proc.exited]).then(() => rm(dir, { recursive:true, force:true }))
      .catch(error => logger?.warn('PaddleOCR-VL 临时目录未能删除：' + error.message))
    teardown = state.stopped
    server.exited.then(exit => {
      const busy = !server.ready && /address already in use/i.test(server.tail)
      fail(state, Object.assign(Error(busy ? '服务启动失败（本机端口被占用）' : (server.ready ? '服务已退出（' : '服务启动失败（') + describe(exit) + '）'), { portInUse:busy }))
    })
    proc.exited.then(exit => fail(state, Error('版面检测进程已退出（' + describe(exit) + '）')))
    createInterface({ input:proc.child.stdout }).on('line', line => {
      let reply
      try {reply = JSON.parse(line)} catch {reply = undefined}
      if (!state.pending || reply?.id !== state.pending.id) return fail(state, Error('版面检测进程的响应无效'))
      if (typeof reply.error === 'string') {
        const type = errorType(reply.error)
        return fail(state, Error(failures[type]?.() ?? '解析出错（' + (type ?? '未知错误') + '）'), { detail:reply.error })
      }
      if (!validReply(reply)) return fail(state, Error('版面检测进程的响应无效'))
      state.pending.resolve(reply)
    })
    current = state
    return state
  }

  function ask(state, request, seconds, signal) {
    if (state.dead) return Promise.reject(state.error)
    return new Promise((resolve, reject) => {
      const aborted = () => fail(state, signal.reason, { quiet:true })
      const timer = setTimeout(() => fail(state, Error('版面解析超时')), seconds * 1000)
      const settle = () => {clearTimeout(timer);signal?.removeEventListener('abort', aborted);state.pending = null}
      state.pending = { id:request.id, resolve:value => {settle();resolve(value)}, reject:error => {settle();reject(error)} }
      signal?.addEventListener('abort', aborted, { once:true })
      state.worker.child.stdin.write(JSON.stringify(request) + '\n')
    })
  }

  async function recognize(image, { page = 1, firstFigure = 1, signal } = {}) {
    if (closed) throw Error('版面解析已关闭')
    if (!isAbsolute(image)) throw Error('本机图像路径无效')
    signal?.throwIfAborted()
    const begun = performance.now()
    let reply, startup, model, cold = false, attempts = 0, portRetried = false
    for (;;) {
      let state = current
      const fresh = !state
      if (fresh) {
        state = await start()
        if (closed) {await stop(state);throw Error('版面解析已关闭')}
        cold = true
      }
      model = state.model
      if (signal?.aborted) {fail(state, signal.reason, { quiet:true });throw signal.reason}
      const request = { id:randomUUID(), image, maxEdge:settings.maxEdge, chart:settings.chart, maxBlockTokens:settings.maxBlockTokens }
      try {
        reply = await ask(state, request, (fresh ? settings.startupTimeoutSeconds : 0) + settings.timeoutSeconds, signal)
      } catch (error) {
        if (!error.portInUse || portRetried) throw error
        portRetried = true
        continue
      }
      attempts++
      startup ??= reply.startup
      if (!truncated(reply.calls) || attempts > settings.truncatedRetries) break
    }
    const blocks = paddleBlocks(reply, { firstFigure }).map(block => {
      const [x, y, w, h] = block.area
      return { ...block, ...(block.latex === undefined ? {} : { latex:cleanFormula(block.latex) }), anchor:'p' + page + formatRegion({ x, y, w, h }) }
    })
    return { engine:'PaddleOCR-VL', model, width:reply.width, height:reply.height, text:blocks.map(blockText).filter(Boolean).join('\n\n'),
      blocks, ms:Math.round(performance.now() - begun), truncated:truncated(reply.calls), cold, attempts, calls:reply.calls,
      ...(startup ? { startup } : {}) }
  }

  return {
    /** 不起进程，只查两个 Python 能否执行、两个模型目录里推理要用的文件在不在；都在时用 modelName 认出模型目录里是哪一版。缺文件时按默认模型的名字写。 */
    async available() {
      const missing = []
      for (const [path, field] of [[settings.python, 'python'], [settings.serverPython, 'serverPython']]) {
        try {await access(path, constants.X_OK)} catch {missing.push('ocr.layout.paddle-vl.' + field + ' 指向的 Python')}
      }
      for (const [dir, model, files] of [[settings.modelDir, 'PaddleOCR-VL-1.8', ['config.json', 'model.safetensors']],
        [settings.layoutModelDir, 'PP-DocLayoutV3', ['inference.json', 'inference.pdiparams', 'inference.yml']]]) {
        for (const file of files) {
          try {
            const info = await stat(join(dir, file))
            if (!info.isFile() || !info.size) throw Error('空文件')
          } catch {missing.push(model + ' 的 ' + file)}
        }
      }
      return missing.length ? { ok:false, reason:'PaddleOCR-VL 未安装（缺少 ' + missing.join('、') + '）。' + install } : { ok:true, model:await modelName(settings.modelDir) }
    },
    recognize(image, options) {
      const job = queue.then(() => recognize(image, options))
      queue = job.catch(() => {})
      return job
    },
    /** 拒绝新页，关闭两个进程并等它们退出、临时目录删除；空闲到期和插件重新加载都调用它。 */
    async close() {
      closed = true
      if (current) await stop(current)
      await queue
      if (current) await stop(current)
      await teardown
    },
  }
}
