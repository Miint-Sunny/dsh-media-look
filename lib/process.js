/** 无 shell 子进程，输出有界并过滤可能含凭据的环境变量。POSIX 上按进程组终止，Windows Office 转换用 taskkill 请求终止进程树。 */
import { execFile, spawn as nativeSpawn } from 'node:child_process'
import { win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function groupAlive(pid) {
  try { process.kill(-pid, 0); return true }
  catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

/** 去除可能含凭据的环境变量。
 * @param {object} env 父进程环境。
 * @returns {object} 子进程允许继承的变量。
 */
export function safeEnvironment(env) { return Object.fromEntries(Object.entries(env).filter(([key]) => !/key|secret|token|password/i.test(key))) }

// taskkill 在目标仍存活时枚举其子进程，须在结束 Node 进程之前启动。
function stopWindowsTree(child, env) {
  const command = win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  return new Promise(resolve => {
    execFile(command, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, env: safeEnvironment(env) }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      resolve(error)
    })
  })
}

/** 执行一个媒体命令；取消或超时后不提前交还临时目录所有权。
 * @param {string} command 可执行程序。
 * @param {string[]} args 参数数组。
 * @param {object} options 信号、超时、超时对应的配置项名称（默认 process.timeoutSeconds；null 时只写秒数）、输出上限及可注入进程 API；extraFds 将调用方持有的描述符依次继承到子进程 fd 3 起的位置；windowsTree 在 Windows 上请求终止目标进程树。
 * @returns {Promise<{stdout:string|Buffer,stderr:string}>} 完整且有界的输出。
 */
export function runProcess(command, args, { signal, timeoutMs, maxBytes, killGraceMs, cwd, encoding = 'utf8', env = process.env, spawn = nativeSpawn, extraFds = [], windowsTree = false, timeoutSetting = 'process.timeoutSeconds' }) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, cwd, detached: process.platform !== 'win32', env: safeEnvironment(env), stdio: ['ignore', 'pipe', 'pipe', ...extraFds] })
    const stdout = [], stderr = []; let bytes = 0, reason, spawnError, killer, treeStop
    const kill = value => {
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, value) } catch (error) { if (error.code !== 'ESRCH') spawnError = error }
      } else child.kill(value)
    }
    const stop = (kind, message) => {
      if (reason) return
      reason = {kind, message}
      if (process.platform === 'win32' && windowsTree && child.pid && child.exitCode === null && child.signalCode === null) {
        treeStop = stopWindowsTree(child, env)
      } else {
        kill('SIGTERM')
        killer = setTimeout(() => kill('SIGKILL'), killGraceMs)
      }
    }
    const aborted = () => stop('cancelled', '媒体处理已取消')
    const seconds = Number.isFinite(timeoutMs) ? Math.round(timeoutMs) / 1000 : timeoutMs
    const timeoutMessage = `媒体处理超时（上限 ${seconds} 秒${timeoutSetting ? `，配置项 ${timeoutSetting}` : ''}）`
    const timer = setTimeout(() => stop('timeout', timeoutMessage), timeoutMs)
    const collect = dest => data => { bytes += data.length; if (bytes > maxBytes) stop('output_limit', '媒体处理输出超过上限（配置项 process.maxOutputMB）'); else dest.push(Buffer.from(data)) }
    child.stdout.on('data', collect(stdout)); child.stderr.on('data', collect(stderr))
    child.on('error', error => { spawnError = error })
    child.once('close', async (code, exitSignal) => {
      clearTimeout(timer); signal?.removeEventListener('abort', aborted)
      try {
        // 后代可能已关闭输出管道；主进程 close 时仍须保留 SIGKILL 计时器。
        if (reason && process.platform !== 'win32' && child.pid) while (groupAlive(child.pid)) await delay(10)
      } catch (error) { spawnError = error }
      finally { clearTimeout(killer) }
      const treeStopError = await treeStop
      const bytesOut = Buffer.concat(stdout)
      const out = { stdout: encoding === 'buffer' ? bytesOut : bytesOut.toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }
      if (reason || spawnError || code !== 0) {
        const error = new Error(reason?.message ?? (spawnError ? `无法启动媒体程序：${spawnError.code ?? '未知错误'}` : `媒体程序失败（退出码 ${code}，信号 ${exitSignal ?? '无'}）`), { cause: spawnError })
        Object.assign(error, { code: reason ? 'PROCESS_INTERRUPTED' : 'PROCESS_FAILED', interruption: reason?.kind, exitCode: code, signal: exitSignal, ...(treeStopError ? { treeStopFailed: true } : {}), ...out })
        reject(error)
      } else resolve(out)
    })
    signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) aborted()
  })
}

/** 有界并发，任何失败都先等待已启动任务停稳。
 * @param {unknown[]} items 待处理项目。
 * @param {number} limit 最大并发数。
 * @param {Function} fn 单项处理器。
 * @returns {Promise<unknown[]>} 保持输入顺序的结果。
 */
export async function mapSettled(items, limit, fn) {
  if (!Number.isInteger(limit) || limit < 1) throw Error('并发数必须是正整数')
  return mapWithin(items, () => limit, fn)
}

/** 同 mapSettled，最大并发数由 limit() 给出，可以在处理途中改变；每完成一项按新的并发数补上后面的项。
 * @param {unknown[]} items 待处理项目。
 * @param {() => number} limit 当前的最大并发数，至少为 1。
 * @param {Function} fn 单项处理器。
 * @returns {Promise<unknown[]>} 保持输入顺序的结果。
 */
export async function mapWithin(items, limit, fn) {
  const output = new Array(items.length)
  let next = 0, active = 0, failure
  await new Promise(done => {
    async function run(index) {
      try { output[index] = await fn(items[index], index) } catch (error) { failure ??= { error } }
      active--
      fill()
    }
    function fill() {
      while (!failure && next < items.length && (!active || active < limit())) { active++; void run(next++) }
      if (!active) done()
    }
    fill()
  })
  if (failure) throw failure.error
  return output
}

/** 同时最多运行 limit 项，其余按先后排队。
 * @param {number} limit 最大并发数。
 * @returns {(work:() => Promise<unknown>, signal?:AbortSignal) => Promise<unknown>} 排到后执行 work，返回它的结果；排队期间取消的不再执行。
 */
export function limiter(limit) {
  const waiting = []
  let active = 0
  return async (work, signal) => {
    signal?.throwIfAborted()
    if (active < limit) active++
    else {
      const turn = Promise.withResolvers()
      const cancel = () => {
        const at = waiting.indexOf(turn)
        if (at >= 0) { waiting.splice(at, 1); turn.reject(signal.reason) }
      }
      waiting.push(turn)
      signal?.addEventListener('abort', cancel, { once: true })
      try { await turn.promise } finally { signal?.removeEventListener('abort', cancel) }
    }
    // 完成后把名额直接交给下一项，没有等待的才空出来。
    try { signal?.throwIfAborted(); return await work() }
    finally { if (waiting.length) waiting.shift().resolve(); else active-- }
  }
}
