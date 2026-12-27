/** 解析线程。网页正文、Office 文档和大文本的解析是连续的计算，几 MB 的内容要算几秒。
 * 在工作线程里解析时，DSH 的其他会话和界面照常响应，取消也能立即生效。 */
import { Worker } from 'node:worker_threads'
import { limiter } from '../process.js'
import { LookError } from './errors.js'

/** 同时解析的项数。 */
const WORKERS = 2
/** 线程空闲这么久后退出，释放解析占用的内存。 */
const IDLE_MS = 60_000

const revive = ({ look, message, ...fields }) => look ? new LookError(fields.code, message) : Object.assign(new Error(message), fields)

/** 建一组解析线程。线程在用到时才启动，空闲时不阻止进程退出。
 * @param {{workers?:number,idleMs?:number,script?:URL}} [options] 同时解析的项数、空闲时限和线程脚本。
 * @returns {(task:string,input:object,scope?:{signal?:AbortSignal,timeoutMs?:number})=>Promise<unknown>} 执行 parse-worker.js 中的一项任务。
 *   输入和结果会复制到另一个线程，不能含函数。取消和超时会终止正在解析的线程；超时的错误带 parseTimeout。
 */
export function createParsePool({ workers = WORKERS, idleMs = IDLE_MS, script = new URL('./parse-worker.js', import.meta.url) } = {}) {
  const idle = [], turns = limiter(workers)

  function discard(slot) {
    clearTimeout(slot.timer)
    const at = idle.indexOf(slot)
    if (at >= 0) idle.splice(at, 1)
  }
  function start() {
    // 宿主的启动参数（例如 --input-type）不一定适用于线程，不继承。
    const worker = new Worker(script, { name: 'media-look-parse', execArgv: [] })
    const slot = { worker, job: undefined, timer: undefined }
    const failed = error => { discard(slot); slot.job?.reject(error) }
    worker.on('message', reply => slot.job?.resolve(reply))
    worker.on('error', error => failed(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new LookError('too_large', '内容过大，解析时内存不足。') : error))
    worker.on('exit', () => failed(new LookError('unsupported', '解析线程意外退出。')))
    return slot
  }
  function rest(slot) {
    slot.worker.unref()
    slot.timer = setTimeout(() => { discard(slot); void slot.worker.terminate() }, idleMs)
    slot.timer.unref()
    idle.push(slot)
  }

  return (task, input, { signal, timeoutMs } = {}) => turns(async () => {
    // 先用最近用过的线程：同一份大文本的后续查看可以沿用已经读入的内容。
    const slot = idle.pop() ?? start(), job = slot.job = Promise.withResolvers()
    clearTimeout(slot.timer)
    slot.worker.ref()
    const abort = () => job.reject(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const timer = timeoutMs && setTimeout(() => job.reject(Object.assign(new LookError('unsupported', `解析超过 ${timeoutMs / 1000} 秒，已停止。`), { parseTimeout: true })), timeoutMs)
    let reply
    try {
      slot.worker.postMessage({ task, input })
      reply = await job.promise
    } catch (error) {
      await slot.worker.terminate()
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      slot.job = undefined
    }
    rest(slot)
    if (reply.error) throw revive(reply.error)
    return reply.value
  }, signal)
}

/** 本进程共用的解析线程。 */
export const parse = createParsePool()
