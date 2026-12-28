/** 用断网的常驻进程识别本地 PNG。一次只向进程提交一页。 */
import { spawn as spawnProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Cache, cacheKey } from '../../cache.js'
import { platformError } from '../capabilities.js'
import { FileStore } from '../../io.js'
import { ocrInstall } from '../install-hints.js'
import { errorType } from './layout.js'

const script = fileURLToPath(new URL('./paddle_worker.py', import.meta.url))
const languages = new Set(['auto', 'zh', 'ja', 'en', 'fr', 'de', 'it', 'ko'])
// install-ocr.mjs 不带参数只做预检，安装要加 --install。
const install = ocrInstall('--install')
const policy = '(version 1)(allow default)(deny network*)'

function modelNames(lang, model) {
  return lang === 'ko' ? ['PP-OCRv5_mobile_det', 'korean_PP-OCRv5_mobile_rec'] :
    ['PP-OCRv6_' + model + '_det', 'PP-OCRv6_' + model + '_rec']
}

function validResult(r) {
  return Number.isSafeInteger(r?.width) && r.width > 0 && Number.isSafeInteger(r.height) && r.height > 0 &&
    Number.isFinite(r.ms) && r.ms >= 0 && Array.isArray(r.lines) && r.lines.every(line =>
      typeof line?.text === 'string' && Number.isFinite(line.score) && line.score >= 0 && line.score <= 1 &&
      Array.isArray(line.box) && line.box.length === 8 && line.box.every(Number.isFinite))
}

async function digest(file) {
  const h = createHash('sha256')
  for await (const chunk of createReadStream(file)) h.update(chunk)
  return h.digest('hex')
}

/** 返回 available()、recognize(PNG 路径, {lang, model, signal})、close()。结果的框使用原始图片像素。
 * worker 对某一页回报错时，错误说明只写异常类型；报错原文里可能有带用户名的路径，只经 logger.warn 写进插件日志。
 * @param {object} options 已展开的完整配置，可注入进程启动函数、实际识别耗时记录器和 logger（{warn}）。
 * @returns {object} 顺序处理请求的本地文字识别器。
 */
export function createLocalOcr({ config, spawn = spawnProcess, recordSpeed, logger, platform = process.platform }) {
  const { ocr } = config, { local } = ocr
  const cache = new Cache({ store: new FileStore(join(config.cache.dir, 'ocr')), now: Date.now,
    ttlMs: config.cache.ttlDays * 86400000, maxBytes: config.cache.maxGB * 1e9, pruneIntervalMs: config.cache.pruneIntervalSeconds * 1000 })
  let active, idle, queue = Promise.resolve(), closed = false

  /** 不起进程，只查 Python 能否执行、这一语言和模型要用的模型文件在不在。缺的项写进原因，原因里不写本机路径：它会进给模型的说明。 */
  async function available({ lang = 'auto', model = local.model } = {}) {
    if (platform !== 'darwin') return { ok: false, reason: platformError(platform, 'ocr').message }
    if (!languages.has(lang)) return { ok: false, reason: '本机文字识别只支持 ' + [...languages].join('、') + '；该语言请改用云端，或直接查看页面图。' }
    if (!['small','medium'].includes(model)) return { ok: false, reason: '本机 OCR 不可用（模型无效）。请把 ocr.local.model 改为 small 或 medium。' }
    if (!['onnxruntime', 'paddle'].includes(local.engine)) return { ok: false, reason: '本机 OCR 不可用（引擎无效）。请把 ocr.local.engine 改为 onnxruntime 或 paddle。' }
    const missing = [], onnx = local.engine === 'onnxruntime'
    try { await access(local.python, constants.X_OK) } catch { missing.push('ocr.local.python 指向的 Python') }
    for (const n of modelNames(lang, model)) {
      const name = n + (onnx ? '_onnx' : '')
      const files = ['inference.yml', onnx ? 'inference.onnx' : 'inference.pdiparams']
      if (!onnx || n.startsWith('PP-OCRv6')) files.push('inference.json')
      for (const file of files) {
        try {
          const info = await stat(join(local.modelsDir, 'official_models', name, file))
          if (!info.isFile() || !info.size) throw Error('空文件')
        } catch { missing.push(name + ' 的 ' + file) }
      }
    }
    return missing.length ? { ok: false, reason: '本机 OCR 不可用（缺少 ' + missing.join('、') + '）。' + install } : { ok: true }
  }

  /** Python 带 -I -B 启动：-I 让它忽略 PYTHONDONTWRITEBYTECODE，不往 venv 里写字节码靠 -B。 */
  function launch() {
    const child = spawn('/usr/bin/sandbox-exec', ['-p', policy, local.python, '-I', '-B', script], {
      stdio: ['pipe','pipe','ignore'], cwd:dirname(local.modelsDir),
      env: { PATH:'/usr/bin:/bin', HOME:join(dirname(local.modelsDir),'worker-home'), LANG:'en_US.UTF-8',
        PADDLE_PDX_CACHE_HOME:local.modelsDir, PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK:'True', HF_HUB_OFFLINE:'1',
        MEDIA_LOOK_OCR_ENGINE:local.engine, MEDIA_LOOK_OCR_PIXELS:String(ocr.maxInputPixels) },
    })
    const state = { child, pending:null }
    state.closed = new Promise(resolve => child.once('close', resolve))
    const gone = message => {
      if (active === state) active = undefined
      state.pending?.reject(Object.assign(Error('识别进程已退出（退出码、信号或错误：' + message + '）'), { workerExit:true }))
    }
    child.once('error', e => gone(e.message))
    child.once('exit', (code, signal) => gone(signal || code))
    child.stdin.on('error', () => {}) // exit/close reports the interrupted request.
    const reader = createInterface({ input:child.stdout })
    reader.on('line', line => {
      const p = state.pending
      if (!p) return
      try {
        const r = JSON.parse(line)
        if (r.id !== p.id) throw Error('识别进程响应的请求编号不匹配')
        if (r.error) {
          const message = '本机 OCR 解析出错（' + (errorType(r.error) ?? '未知错误') + '）'
          logger?.warn(message + '：' + r.error)
          p.reject(Error(message))
          return
        }
        if (!validResult(r)) throw Error('识别进程响应的文字行或坐标无效')
        const {id, ...result} = r
        p.resolve(result)
      } catch (error) { p.reject(error); child.kill('SIGKILL') }
    })
    active = state
    return state
  }

  async function stop(state = active) {
    clearTimeout(idle)
    if (!state) return
    if (state.child.exitCode === null && !state.child.signalCode) state.child.kill('SIGKILL')
    await state.closed
    if (active === state) active = undefined
  }

  async function request(image, lang, model, signal) {
    clearTimeout(idle)
    const id = randomUUID()
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      if (closed) throw Error('本机 OCR 已关闭')
      const state = active || launch()
      let timer, abort
      try {
        const result = await new Promise((resolve, reject) => {
          state.pending = { id, resolve, reject }
          abort = () => { reject(signal.reason); state.child.kill('SIGKILL') }
          signal?.addEventListener('abort', abort, { once:true })
          timer = setTimeout(() => { reject(Error('本机 OCR 请求超时')); state.child.kill('SIGKILL') }, local.timeoutSeconds * 1000)
          state.child.stdin.write(JSON.stringify({id,image,lang,model})+'\n')
        })
        await recordSpeed?.({engine:local.engine, model, lang, ms:result.ms})
        idle = setTimeout(() => { void stop(state) }, local.idleSeconds * 1000)
        idle.unref()
        return result
      } catch (error) {
        await stop(state)
        if (!error.workerExit || attempt || closed) throw error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        state.pending = null
      }
    }
  }

  async function work(image, {lang = 'auto', model = local.model, signal, imageHash}) {
    if (closed) throw Error('本机 OCR 已关闭')
    signal?.throwIfAborted()
    if (platform !== 'darwin') throw platformError(platform, 'ocr')
    if (!languages.has(lang) || !['small','medium'].includes(model)) throw Error('不支持的 OCR 语言或模型')
    const hash = imageHash ?? await digest(image)
    async function readLevel(level) {
      const key = cacheKey(hash, 'ocr-lines-v1', { engine:local.engine, model:level, lang, pixels:ocr.maxInputPixels })
      let saved
      try { saved = await cache.get(key) }
      catch { signal?.throwIfAborted() }
      if (saved && validResult(saved)) return saved
      const check = await available({lang,model:level})
      if (!check.ok) throw Error(check.reason)
      const fresh = await request(image, lang, level, signal)
      try { await cache.put(key,fresh) }
      catch {
        signal?.throwIfAborted()
        return { ...fresh, notes: [...(fresh.notes ?? []), '本次识别结果未能写入缓存，下次可能需要重新识别。'] }
      }
      return fresh
    }
    const first = await readLevel(model), retry = local.retryModel
    const good = result => result.lines.filter(row => row.score >= ocr.minScore).length
    const escalate = first.lines.length ? (first.lines.length - good(first)) / first.lines.length > ocr.lowScoreRatio : !first.blank
    if (!escalate || model === retry || lang === 'ko') return first
    const check = await available({lang,model:retry})
    if (!check.ok) return { ...first, notes:['高精度识别模型 ' + retry + ' 不可用。' + check.reason] }
    const other = await readLevel(retry)
    const mean = r => r.lines.reduce((s,l)=>s+l.score,0) / Math.max(1,r.lines.length)
    return good(other) > good(first) || (good(other) === good(first) && mean(other) > mean(first)) ? other : first
  }
  return {
    available,
    recognize(image, options = {}) {
      const pending = queue.then(() => work(image,options))
      queue = pending.catch(() => {})
      const {signal} = options
      if (!signal) return pending
      return new Promise((resolve,reject) => {
        const cancel = () => reject(signal.reason)
        if (signal.aborted) cancel()
        else signal.addEventListener('abort',cancel,{once:true})
        pending.then(resolve,reject).finally(() => signal.removeEventListener('abort',cancel))
      })
    },
    async close() { closed = true; await stop(); await queue },
  }
}
