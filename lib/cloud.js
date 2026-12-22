/** 云端请求、按请求读取凭据、每日保守计费账本。 */
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { asrYuanPerMinute } from './config.js'

/** 账本在提交请求前扣除估算额度；不确定的失败不退还额度。 */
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
  async run({ minutes, yuan }, work, signal, beforeCharge) {
    if (![minutes, yuan].every(n => Number.isFinite(n) && n >= 0)) throw Error('云端预算估算无效')
    await this.withLock('cloud-budget', signal, async lease => {
      const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      const today = () => calendar.format(new Date(this.now()))
      for (;;) {
        lease?.throwIfAborted()
        signal?.throwIfAborted()
        const date = today()
        const text = await this.store.read(date)
        if (today() !== date) continue
        const usage = text === undefined ? { minutes: 0, yuan: 0 } : JSON.parse(text)
        if (![usage.minutes, usage.yuan].every(n => Number.isFinite(n) && n >= 0)) throw Error('云端预算账本损坏，拒绝提交请求')
        if (usage.minutes + minutes > this.config.maxMinutesPerDay + 1e-9) throw Error('已达到每日云端分钟数上限')
        if (usage.yuan + yuan > this.config.maxCostPerDay + 1e-9) throw Error(`已达到每日云端费用上限：今日已记 ${usage.yuan.toFixed(2)} 元，上限 ${this.config.maxCostPerDay} 元`)
        if (beforeCharge) await beforeCharge()
        lease?.throwIfAborted()
        signal?.throwIfAborted()
        if (today() !== date) continue
        await this.store.write(date, JSON.stringify({ minutes: usage.minutes + minutes, yuan: usage.yuan + yuan }))
        if (today() === date) return
        // 写入本身跨日时尚未提交，仍持有同一把锁。还原原日用量，再核对新日的额度与授权。
        await this.store.write(date, text ?? JSON.stringify(usage))
      }
    })
    return work()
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

/** 创建不保存密钥的 HTTP 客户端。
 * @param {object} options 配置、账本、凭据查询 resolveKey(provider, name) 及可注入网络/文件端口；resolveKey 返回 {name, value, baseURL?, missing}。
 * @returns {object} 引擎共用的请求和音频计费方法。
 */
export function createCloudClient({ config, budget, resolveKey, resolveOcr, fetch: request = globalThis.fetch, readAudio = readFile, sleep = delay }) {
  async function resolveEndpoint(id, engineConfig) {
    if (config.offlineOnly) throw Error('offlineOnly 禁止云端请求')
    const found = await resolveKey(id, engineConfig.apiKeyEnv)
    const baseURL = typeof found.baseURL === 'string' && found.baseURL.trim() ? found.baseURL.trim() : engineConfig.baseURL
    let url
    try { url = new URL(baseURL) } catch { throw Error(`云端地址无效：${id}`) }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search) throw Error('云端地址不能包含凭据或查询参数')
    const key = typeof found.value === 'string' ? found.value.trim() : ''
    if (!key) throw Error(found.missing)
    if (!/^[\x21-\x7e]+$/.test(key)) throw Error(`凭据不能用于 HTTP 请求头，请检查 ${found.name}`)
    if (id === 'mimo' && isTokenPlanKey(key) && !isTokenPlanHost(baseURL)) {
      const field = found.baseURL ? 'DSH「模型」页中 Xiaomi 的接口地址' : 'asr.mimo.baseURL'
      throw Error(`这是 MiMo 的 Token Plan 密钥，请将 ${field} 改为对应集群的地址，如 https://token-plan-cn.xiaomimimo.com/v1`)
    }
    return { key, baseURL }
  }
  async function http(id, engineConfig, url, { signal, headers = {}, auth = true, ...options } = {}, connection) {
    const endpoint = auth ? connection ?? await resolveEndpoint(id, engineConfig) : undefined
    if (endpoint && new URL(url).origin !== new URL(endpoint.baseURL).origin) throw Error('请求地址与凭据的接口地址不一致')
    const key = endpoint?.key
    const abort = AbortSignal.timeout(engineConfig.timeoutSeconds * 1000)
    let response
    try {
      response = await request(url, { ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, abort]) : abort, headers: { ...headers, ...(key ? id === 'gemini' ? { 'x-goog-api-key': key } : { Authorization: `Bearer ${key}` } : {}) } })
    } catch (error) {
      signal?.throwIfAborted()
      throw Error(`${id} 网络请求失败或超时`)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw Error(`${id} 请求失败（HTTP ${response.status}）`)
    }
    return response
  }
  async function json(id, engineConfig, url, options, connection) {
    const response = await http(id, engineConfig, url, options, connection)
    const reader = response.body.getReader(), chunks = []; let bytes = 0
    try {
      for (;;) {
        const next = await reader.read(); if (next.done) break
        bytes += next.value.byteLength
        if (bytes > config.cloud.maxResponseMB * 1e6) throw Error('云端响应超过大小上限')
        chunks.push(Buffer.from(next.value))
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch (error) { await reader.cancel(); throw Error(`${id} 返回了无效或过大的 JSON 响应`) }
    finally { reader.releaseLock() }
  }
  // 同一次上传、轮询和清理共用同一组凭据和地址，下一次操作重新读取。
  function transport(endpoint) {
    return {
      config, sleep,
      http: (id, settings, url, options) => http(id, settings, url, options, endpoint),
      json: (id, settings, url, options) => json(id, settings, url, options, endpoint),
    }
  }
  return {
    config, budget, http, json, sleep,
    ...(resolveOcr ? { resolveOcr } : {}),
    async authorize(id, engineConfig) {
      const endpoint = await resolveEndpoint(id, engineConfig)
      if (endpoint.baseURL !== engineConfig.baseURL) throw Error('模型页的接口地址已更改，请重试')
      return transport(endpoint)
    },
    async audio(id, req, maxBytes, work) {
      if (config.router?.runLocation === 'local') throw Error('语音转写已设置为只用本机，不能上传音频。')
      let endpoint = await resolveEndpoint(id, req.config)
      const { baseURL } = endpoint
      const rate = asrYuanPerMinute(req.config)
      if (!Number.isFinite(rate) || rate <= 0) throw Error(`请先配置 ${id} 的每分钟人民币估算价格`)
      const audio = await readAudio(req.audioPath)
      if (!audio.length || audio.length > maxBytes) throw Error(`${id} 音轨大小超出限制`)
      const minutes = (req.chunk.end - req.chunk.start) / 60
      const yuan = minutes * rate
      const destination = new URL(baseURL).hostname
      const cost = { estimatedYuan: yuan, audioMinutes: minutes, basis: 'configured-rate' }
      let submitted = false, result
      try {
        result = await budget.run({ minutes, yuan }, () => {
          submitted = true
          // 扣额以后、发请求之前记账：之后无论成功、失败还是取消，这次上传都已经发生。
          req.account?.({ engine: id, destination, estimatedCostYuan: yuan, audioMinutes: minutes, start: req.chunk.start, end: req.chunk.end })
          return work(audio, baseURL, transport(endpoint))
        }, req.signal, async () => {
          if (config.router?.runLocation === 'local') throw Error('语音转写已设置为只用本机，不能上传音频。')
          const current = await resolveEndpoint(id, req.config)
          if (current.baseURL !== baseURL) throw Error('模型页的接口地址已更改，请重试')
          endpoint = current
        })
      } catch (error) {
        if (submitted) Object.assign(error, { estimatedCost: cost, destination })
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
