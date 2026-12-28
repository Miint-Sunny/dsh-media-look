/** 云端请求、按请求读取凭据、每日保守计费账本。 */
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { asrYuanPerMinute } from './config.js'

/** 账本在提交请求前扣除估算额度。内容还没有传出就失败的，退还额度；其余失败可能已经产生费用，不退。 */
export class CloudBudget {
  constructor({ store, withLock, now, config }) { Object.assign(this, { store, withLock, now, config }) }
  /** 最近几天的用量，配置页的「额度」用。账本坏了的那天按 null 返回，不当作 0。
   * @param {number} days 包括今天在内的天数。
   * @returns {Promise<{date:string,minutes:number,yuan:number}[]|null[]>} 从今天往前，每天一项。
   */
  async usage(days) {
    const rows = []
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(this.now()))
    const day = new Date(today + 'T00:00:00Z')
    for (let index = 0; index < days; index++) {
      const date = day.toISOString().slice(0, 10)
      day.setUTCDate(day.getUTCDate() - 1)
      const text = await this.store.read(date)
      let usage = { minutes: 0, yuan: 0 }
      try { if (text !== undefined) usage = JSON.parse(text) } catch { usage = null }
      rows.push(usage && [usage.minutes, usage.yuan].every(n => Number.isFinite(n) && n >= 0) ? { date, minutes: usage.minutes, yuan: usage.yuan } : { date, minutes: null, yuan: null })
    }
    return rows
  }
  /** 扣除额度后执行 work。
   * @param {{minutes:number,yuan:number}} cost 这次提交的估算用量。
   * @param {Function} work 扣除额度后执行的提交。
   * @param {AbortSignal} [signal] 取消信号。
   * @param {Function} [beforeCharge] 扣除之前的最后一次核对。
   * @param {() => boolean} [unused] work 失败时调用；返回 true 表示内容还没有传出，退还额度。
   * @returns {Promise<unknown>} work 的结果。
   */
  async run({ minutes, yuan }, work, signal, beforeCharge, unused = () => false) {
    if (![minutes, yuan].every(n => Number.isFinite(n) && n >= 0)) throw Error('云端预算估算无效')
    const charged = await this.withLock('cloud-budget', signal, async lease => {
      const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      const today = () => calendar.format(new Date(this.now()))
      for (;;) {
        lease?.throwIfAborted()
        signal?.throwIfAborted()
        const date = today()
        const text = await this.store.read(date)
        if (today() !== date) continue
        const usage = text === undefined ? { minutes: 0, yuan: 0 } : JSON.parse(text)
        if (![usage.minutes, usage.yuan].every(n => Number.isFinite(n) && n >= 0)) throw Error('云端用量记录已损坏，未提交请求')
        const num = value => String(Number(value.toFixed(2)))
        if (minutes > this.config.maxMinutesPerDay + 1e-9) throw Error(`本次需上传 ${num(minutes)} 分钟音频，超过每日上限 ${num(this.config.maxMinutesPerDay)} 分钟，未提交。请缩短处理时段或调高 cloud.maxMinutesPerDay。`)
        if (usage.minutes + minutes > this.config.maxMinutesPerDay + 1e-9) throw Error(`本次请求将超过每日音视频上传上限，未提交：今日已用 ${num(usage.minutes)} 分钟，本次还需 ${num(minutes)} 分钟，上限 ${num(this.config.maxMinutesPerDay)} 分钟。请调高“额度”中的上限（cloud.maxMinutesPerDay）或次日重试。`)
        if (yuan > this.config.maxCostPerDay + 1e-9) throw Error(`本次请求预计费用 ${yuan.toFixed(2)} 元，超过每日云端费用上限 ${this.config.maxCostPerDay.toFixed(2)} 元，未提交。请缩短处理时段或调高 cloud.maxCostPerDay。`)
        if (usage.yuan + yuan > this.config.maxCostPerDay + 1e-9) throw Error(`本次请求将超过每日云端费用上限，未提交：今日已用 ${usage.yuan.toFixed(2)} 元，本次还需 ${yuan.toFixed(2)} 元，上限 ${this.config.maxCostPerDay.toFixed(2)} 元。请调高“额度”中的上限（cloud.maxCostPerDay）或次日重试。`)
        if (beforeCharge) await beforeCharge()
        lease?.throwIfAborted()
        signal?.throwIfAborted()
        if (today() !== date) continue
        await this.store.write(date, JSON.stringify({ minutes: usage.minutes + minutes, yuan: usage.yuan + yuan }))
        if (today() === date) return date
        // 写入本身跨日时尚未提交，仍持有同一把锁。还原原日用量，再核对新日的额度与授权。
        await this.store.write(date, text ?? JSON.stringify(usage))
      }
    })
    try { return await work() }
    catch (error) {
      if (unused()) await this.refund(charged, { minutes, yuan })
      throw error
    }
  }
  /** 把额度退还到扣除的那一天。 */
  async refund(date, { minutes, yuan }) {
    const left = (used, back) => Math.max(0, Number((used - back).toFixed(9)))
    try {
      await this.withLock('cloud-budget', undefined, async () => {
        const usage = JSON.parse(await this.store.read(date))
        if (![usage.minutes, usage.yuan].every(n => Number.isFinite(n) && n >= 0)) return
        await this.store.write(date, JSON.stringify({ minutes: left(usage.minutes, minutes), yuan: left(usage.yuan, yuan) }))
      })
    } catch { /* 账本被占用、损坏或无法写入：保留已扣的额度，仍报原来的错误。 */ }
  }
}

/** MiMo 的 Token Plan key（tp- 或 ttp- 开头）。按量计费的 key 配 api.xiaomimimo.com，Token Plan 的 key 配 Token Plan 自己的接口地址。
 * @param {string} key 去掉首尾空白的 key。
 * @returns {boolean} 是不是 Token Plan key。
 */
export function isTokenPlanKey(key) { return /^t?tp-/i.test(key) }

/** MiMo 的接口地址是不是 Token Plan 的：token-plan-cn、token-plan-sgp、token-plan-ams 这类 xiaomimimo.com 子域名。
 * @param {string} baseURL asr.mimo.baseURL。
 * @returns {boolean} 是不是 Token Plan 的接口地址。
 */
export function isTokenPlanHost(baseURL) { return /^token-plan-[a-z0-9-]+\.xiaomimimo\.com$/i.test(new URL(baseURL).hostname) }

/** 被限流（HTTP 429）时重发前的等待毫秒数，一次提交最多重发两次；提供方要求等待超过 LIMITED_MAX_MS 时不等，直接报错。 */
const LIMITED_WAITS_MS = [2000, 6000], LIMITED_MAX_MS = 30000

/** Retry-After 可以是秒数，也可以是 HTTP 日期。 */
function limitedWait(response, fallback) {
  if (response.status !== 429 || fallback === undefined) return
  const after = response.headers.get('retry-after'), seconds = Number(after)
  const wanted = Number.isNaN(seconds) ? Date.parse(after) - Date.now() : seconds * 1000
  const wait = wanted > 0 ? wanted : fallback
  return wait <= LIMITED_MAX_MS ? wait : undefined
}

/** 读出响应体；超过 maxBytes 或中途出错时取消其余部分并抛出。 */
async function readBody(response, maxBytes) {
  const reader = response.body.getReader(), chunks = []; let bytes = 0
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) return Buffer.concat(chunks).toString('utf8')
      bytes += next.value.byteLength
      if (bytes > maxBytes) throw Error('云端响应超过大小上限')
      chunks.push(Buffer.from(next.value))
    }
  } catch (error) { await reader.cancel(); throw error }
  finally { reader.releaseLock() }
}

/** Gemini 对无效的密钥返回 HTTP 400，原因代码在响应体里。只认这个代码，响应体的其他内容可能回显凭据，不进报错。 */
async function invalidGeminiKey(response) {
  try { return JSON.parse(await readBody(response, 64_000)).error.details.some(detail => detail.reason === 'API_KEY_INVALID') }
  catch { return false /* 响应体过大、不是 JSON 或没有原因代码：按一般的失败处理。 */ }
}

/** 密钥被拒绝的报错。换一段音频再提交也是同样的结果，一次转写遇到它就不再向这个引擎提交。 */
const keyRejected = message => Object.assign(Error(message), { keyRejected: true })

/** 创建不保存密钥的 HTTP 客户端。
 * @param {object} options 配置、账本、凭据查询 resolveKey(provider, name) 及可注入网络/文件端口；resolveKey 返回 {name, value, baseURL?, missing, where?}，where 是密钥所在的位置，密钥被拒绝时写进报错。
 * @returns {object} 引擎共用的请求和音频计费方法。
 */
export function createCloudClient({ config, budget, resolveKey, resolveOcr, fetch: request = globalThis.fetch, readAudio = readFile, sleep = delay }) {
  async function resolveEndpoint(id, engineConfig) {
    if (config.offlineOnly) throw Error('已开启“仅本地处理”，不发送云端请求')
    const found = await resolveKey(id, engineConfig.apiKeyEnv)
    const baseURL = typeof found.baseURL === 'string' && found.baseURL.trim() ? found.baseURL.trim() : engineConfig.baseURL
    let url
    try { url = new URL(baseURL) } catch { throw Error(`API 地址无效：${id}`) }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search) throw Error('API 地址必须以 http:// 或 https:// 开头，且不能包含用户名、密码或查询参数')
    const key = typeof found.value === 'string' ? found.value.trim() : ''
    if (!key) throw Error(found.missing)
    if (!/^[\x21-\x7e]+$/.test(key)) throw Error(`API 密钥含有空格或非 ASCII 字符，请检查 ${found.name}`)
    if (id === 'mimo' && isTokenPlanKey(key) && !isTokenPlanHost(baseURL)) {
      const field = found.baseURL ? 'DSH“模型”页中 Xiaomi 的 API 地址' : 'asr.mimo.baseURL'
      throw Error(`这是 MiMo 的 Token Plan 密钥。请将 ${field} 改为密钥所属集群的地址，例如 https://token-plan-cn.xiaomimimo.com/v1。`)
    }
    return { key, baseURL, where: found.where ?? 'API 密钥' }
  }
  /** permit 是这次提交的许可检查：给了才会在被限流时重发，每次重发前都重新核对。被限流的请求没有被处理，额度只记一次。 */
  async function http(id, engineConfig, url, { signal, headers = {}, auth = true, permit, ...options } = {}, connection) {
    const endpoint = auth ? connection ?? await resolveEndpoint(id, engineConfig) : undefined
    if (endpoint && new URL(url).origin !== new URL(endpoint.baseURL).origin) throw Error('请求地址与凭据的 API 地址不一致')
    const key = endpoint?.key
    const abort = AbortSignal.timeout(engineConfig.timeoutSeconds * 1000), active = signal ? AbortSignal.any([signal, abort]) : abort
    for (let resent = 0; ; resent++) {
      let response, wait, refused = false
      try {
        response = await request(url, { ...options, redirect: 'error', signal: active, headers: { ...headers, ...(key ? id === 'gemini' ? { 'x-goog-api-key': key } : { Authorization: `Bearer ${key}` } : {}) } })
        if (response.ok) return response
        if (id === 'gemini' && response.status === 400) refused = await invalidGeminiKey(response)
        else await response.body?.cancel()
        wait = permit && limitedWait(response, LIMITED_WAITS_MS[resent])
        if (wait) await sleep(wait, undefined, { signal: active })
      } catch (error) {
        signal?.throwIfAborted()
        throw Error(`${id} 网络请求失败或超时`)
      }
      // 位置以英文开头时，前面要空一格。
      const where = endpoint?.where.replace(/^(?=[A-Za-z])/, ' ')
      if (endpoint && (refused || response.status === 401)) throw keyRejected(`API 密钥被拒绝（HTTP ${response.status}），请更新${where}，再用相同参数调用`)
      if (endpoint && response.status === 403) throw keyRejected(`请求被拒绝（HTTP 403），可能是 API 密钥没有权限，请检查${where}，再用相同参数调用`)
      if (!wait) throw Error(`${id} 请求失败（HTTP ${response.status}）`)
      await permit()
    }
  }
  async function json(id, engineConfig, url, options, connection) {
    const response = await http(id, engineConfig, url, options, connection)
    try { return JSON.parse(await readBody(response, config.cloud.maxResponseMB * 1e6)) }
    catch { throw Error(`${id} 返回了无效或过大的 JSON 响应`) }
  }
  // 同一次上传、轮询和清理共用同一组凭据和地址，下一次操作重新读取。
  function transport(endpoint, permit) {
    return {
      config, sleep,
      http: (id, settings, url, options) => http(id, settings, url, { permit, ...options }, endpoint),
      json: (id, settings, url, options) => json(id, settings, url, { permit, ...options }, endpoint),
    }
  }
  return {
    config, budget, http, json, sleep,
    ...(resolveOcr ? { resolveOcr } : {}),
    async authorize(id, engineConfig) {
      const endpoint = await resolveEndpoint(id, engineConfig)
      if (endpoint.baseURL !== engineConfig.baseURL) throw Error('DSH“模型”页的 API 地址已更改，请重试')
      return transport(endpoint)
    },
    /** 扣除额度后提交一段音频。
     * staged 为真时 work 先登记、再传音频，由它在开始传音频之前调用 request.uploading()；否则音频随请求一起发出，提交时就算开始上传。
     * 还没有开始上传就失败的，退还额度，也不记这次上传。 */
    async audio(id, req, maxBytes, work, { staged = false } = {}) {
      if (config.router?.runLocation === 'local') throw Error('语音转写已设置为只用本机，不能上传音频。')
      let endpoint = await resolveEndpoint(id, req.config)
      const { baseURL } = endpoint
      const rate = asrYuanPerMinute(req.config)
      if (!Number.isFinite(rate) || rate <= 0) throw Error(`请先配置 ${id} 的每分钟人民币估算价格`)
      const audio = await readAudio(req.audioPath)
      if (!audio.length) throw Error(`${id} 音轨为空`)
      if (audio.length > maxBytes) throw Error(`${id} 的单段音频超过大小上限，请调小 asr.${id}.chunkSeconds`)
      const minutes = (req.chunk.end - req.chunk.start) / 60
      const yuan = minutes * rate
      const destination = new URL(baseURL).hostname
      const cost = { estimatedYuan: yuan, audioMinutes: minutes, basis: 'configured-rate' }
      let uploaded = false, result
      const authorize = async () => {
        if (config.router?.runLocation === 'local') throw Error('语音转写已设置为只用本机，不能上传音频。')
        const current = await resolveEndpoint(id, req.config)
        if (current.baseURL !== baseURL) throw Error('DSH“模型”页的 API 地址已更改，请重试')
        endpoint = current
      }
      // 音频开始传出时记账：之后无论成功、失败还是取消，这次上传都已经发生。
      const uploading = () => {
        if (uploaded) return
        uploaded = true
        req.account?.({ engine: id, destination, estimatedCostYuan: yuan, audioMinutes: minutes, start: req.chunk.start, end: req.chunk.end })
      }
      try {
        result = await budget.run({ minutes, yuan }, (permit = authorize) => {
          if (!staged) uploading()
          return work(audio, baseURL, { ...transport(endpoint, permit), uploading })
        }, req.signal, authorize, () => !uploaded)
      } catch (error) {
        if (uploaded) Object.assign(error, { estimatedCost: cost, destination })
        throw error
      }
      return { ...result, destination, cost }
    },
  }
}

/** 校验原生语音分段响应，不以纯文字补造精确时间。
 * @param {object} body 提供方响应。
 * @returns {object[]} 原生时间分段。
 */
export function nativeSegments(body) {
  if (!Array.isArray(body?.segments)) throw Error('服务端未返回时间戳分段')
  return body.segments.map(s => {
    if (typeof s.text !== 'string' || !Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end < s.start || s.speaker != null && typeof s.speaker !== 'string') throw Error('服务端语音分段字段无效')
    return { start: s.start, end: s.end, text: s.text, ...(s.speaker ? { speaker: s.speaker } : {}) }
  })
}

/** 只有整段文字时明确使用 chunk 粒度。
 * @param {unknown} text 提供方返回文字。
 * @param {number} duration 当前分段秒数。
 * @returns {object} 分段转写结果。
 */
export function chunkTranscript(text, duration) {
  if (typeof text !== 'string') throw Error('语音服务未返回文字')
  return { timing: 'chunk', segments: text.trim() ? [{ start: 0, end: duration, text: text.trim() }] : [], warnings: ['时间按本次音轨分段范围估计。'] }
}
