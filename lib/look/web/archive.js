/** 按授权条件查询 Internet Archive 已有快照；每日额度在外发前扣除，失败不退还。 */
import { isIP } from 'node:net'
import { LookError } from '../errors.js'
import { decideUpload } from '../router.js'
import { publicArchiveQuery, checkUrl, createLookup, isPublicAddress } from './address.js'
import { cookieFileFor } from './cookies.js'
import { decodeHtml } from './fetch.js'

const restricted = new Set(['http_401', 'http_402', 'http_403', 'http_429', 'login', 'challenge', 'paywall'])
const internalSuffixes = ['localhost', 'local', 'internal', 'lan', 'home', 'home.arpa', 'localdomain', 'intranet', 'corp', 'test', 'invalid', 'example', 'onion', 'alt']
const standardLog = entry => process.stderr.write(`[网页存档] ${JSON.stringify(entry)}\n`)

/** 创建只读快照读取器；调用方须先通过 usable 检查原站各级失败原因。
 * 多实例共用 store 时必须提供同一 withLock；省略时只串行本实例的额度操作。
 * @param {{config:object,fetcher:object,store:object,lookup?:Function,now?:()=>number,withLock?:Function,log?:(entry:object)=>void}} options 完整配置、守卫请求器、专用 FileStore、时钟、跨进程锁和同步日志函数。
 * @returns {{usable:Function,read:Function}} usable 返回许可或原因；read 返回 HTML、快照网址、14位时间戳，无快照时为 undefined。
 */
export function createArchive({ config, fetcher, store, lookup, now = Date.now, withLock, log = standardLog }) {
  let queue = Promise.resolve()
  const lookupPublic = createLookup({lookup,allowFakeIpRange:false})
  const decision = archiveReason => decideUpload({purpose:'archive',config,archiveReason})

  function sourcePolicy(text) {
    const gate = decision()
    if (!gate.order.length) return gate
    let url
    try { url = checkUrl(text, config.web) } catch { return { reason: 'ineligible_url' } }
    if (url.protocol !== 'https:') return { reason: 'ineligible_url' }
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
    if (isIP(host)) {
      if (!isPublicAddress(host)) return { reason: 'ineligible_url' }
    } else if (!host.includes('.') || host.length > 253 || !host.split('.').every(label => label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
      || internalSuffixes.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) return { reason: 'ineligible_url' }
    if (!publicArchiveQuery(url)) return { reason: 'sensitive_url' }
    const download = config.download
    const downloadCookie = (download?.cookiesFile || download?.cookiesFromBrowser) && download.allowedHosts.some(site => {
      const domain = site.toLowerCase().replace(/\.$/, '')
      return host === domain || host.endsWith(`.${domain}`)
    })
    if (cookieFileFor(config, host) || downloadCookie) return { reason: 'cookie_site' }
    if (config.web.ego.sites.some(site => {
      const domain = site.toLowerCase().replace(/\.$/, '')
      return host === domain || host.endsWith(`.${domain}`)
    })) return { reason: 'ego_site' }
    url.hash = ''
    return { url }
  }

  async function charge(signal) {
    const consume = async (leaseSignal = signal) => {
      leaseSignal.throwIfAborted()
      const date = new Intl.DateTimeFormat('en-CA', { timeZone: config.cloud.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now()))
      const key = `daily-${date}`
      const text = await store.read(key)
      let count = 0
      if (text !== undefined) {
        let record
        try { record = JSON.parse(text) } catch { throw archiveError('quota_invalid', '网页存档每日计数已损坏，本次未查询') }
        if (!object(record) || record.version !== 1 || record.date !== date || !Number.isSafeInteger(record.count) || record.count < 0) throw archiveError('quota_invalid', '网页存档每日计数无效，本次未查询')
        count = record.count
      }
      leaseSignal.throwIfAborted()
      if (count >= config.web.archive.maxPerDay) throw archiveError('daily_limit', '网页存档已达到每日查询次数上限')
      await store.write(key, JSON.stringify({ version: 1, date, count: count + 1 }))
      leaseSignal.throwIfAborted()
    }
    try {
      if (withLock) await withLock('web-archive-daily', signal, consume)
      else {
        const task = queue.then(() => consume(signal))
        queue = task.catch(() => {})
        await task
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof LookError) throw error
      throw archiveError('quota_unavailable', '网页存档每日计数无法读写，本次未查询')
    }
  }

  async function request(endpoint, stage, source, signal) {
    const validateUrl = candidate => candidate.href === endpoint.href
    let sent = false, outcome = 'invalid_response'
    try {
      const response = await abortable(Promise.resolve().then(() => {
        signal.throwIfAborted()
        sent = true
        return fetcher.get(endpoint.href, {
          signal, validateUrl, timeoutMs: config.web.archive.timeoutSeconds * 1000,
          maxBytes: config.web.maxPageMB * 1024 * 1024,
        })
      }), signal)
      if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599) throw archiveError('invalid_response', '网页存档返回了无效响应')
      outcome = `http_${response.status}`
      if (response.url) {
        let final
        try { final = new URL(response.url) } catch { throw archiveError('redirect_blocked', '网页存档响应的网址无效') }
        if (!validateUrl(final)) throw archiveError('redirect_blocked', '网页存档跳转超出本次允许的只读接口')
      }
      if (response.status === 429) throw archiveError('rate_limited', 'Internet Archive 正在限流，本次未重试')
      if (response.status < 200 || response.status >= 300) throw archiveError(`http_${response.status}`, `Internet Archive 返回 HTTP ${response.status}`)
      return response
    } catch (error) {
      if (signal.aborted) {
        outcome = signal.reason?.archiveReason === 'timeout' ? 'timeout' : 'cancelled'
        throw signal.reason
      }
      if (error instanceof LookError && error.archiveReason) {
        if (error.archiveReason === 'redirect_blocked') outcome = 'redirect_blocked'
        throw error
      }
      const status = Number.isInteger(error.httpStatus) && error.httpStatus >= 400 && error.httpStatus <= 599 ? error.httpStatus : undefined
      const why = error.code === 'blocked_url' ? 'redirect_blocked' : status === 429 ? 'rate_limited' : status ? `http_${status}` : ['timeout', 'network_error'].includes(error.webReason) ? error.webReason : 'invalid_response'
      outcome = why
      throw archiveError(why, why === 'rate_limited' ? 'Internet Archive 正在限流，本次未重试' : status ? `Internet Archive 返回 HTTP ${status}` : why === 'timeout' ? '网页存档请求超时' : why === 'network_error' ? '网页存档网络请求失败' : '网页存档响应未通过校验')
    } finally {
      if (sent) log({ time: new Date(now()).toISOString(), host: source.hostname, stage, outcome })
    }
  }

  return {
    usable(text, attempts = []) {
      const policy = sourcePolicy(text)
      const actual = attempts.filter(attempt => !attempt.skipped && !(attempt.ok === true && attempt.purpose === 'type'))
      const failure = actual.some(attempt => restricted.has(attempt.reason)) ? 'access_restricted'
        : actual.some(attempt => attempt.ok === true) ? 'already_read'
        : !actual.length ? 'no_failure'
        : actual.some(attempt => attempt.ok !== false || !/^(?:http_5\d\d|timeout)$/.test(attempt.reason)) ? 'unsupported_failure'
        : undefined
      const {order,reason} = decision(policy.reason ?? failure)
      return order.length ? {ok:true} : {ok:false,reason}
    },
    async read(text, { signal } = {}) {
      signal?.throwIfAborted()
      const policy = sourcePolicy(text)
      if (policy.reason) throw archiveError(policy.reason, '该网址未满足网页存档的授权与隐私条件，本次未查询')
      const controller = new AbortController()
      const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      const timer = setTimeout(() => controller.abort(archiveError('timeout', '网页存档请求超时')), config.web.archive.timeoutSeconds * 1000)
      try {
        // 读取超时也可能发生在解析域名时，发送网址前另行核对所有地址。
        await abortable(new Promise((resolve,reject) => {
          lookupPublic(policy.url.hostname, {}, error => error
            ? reject(archiveError('ineligible_url','无法确认原网站的公网地址，本次未查询存档。'))
            : resolve())
        }),activeSignal)
        activeSignal.throwIfAborted()
        await abortable(charge(activeSignal), activeSignal)
        activeSignal.throwIfAborted()
        const available = new URL('https://archive.org/wayback/available')
        available.searchParams.set('url', policy.url.href)
        const response = await request(available, 'available', policy.url, activeSignal)
        let data
        try { data = JSON.parse(response.body.toString('utf8')) } catch { throw archiveError('invalid_response', 'Internet Archive 返回的快照信息不是有效 JSON') }
        if (!object(data) || !object(data.archived_snapshots)) throw archiveError('invalid_response', 'Internet Archive 返回的快照信息不完整')
        if (!Object.hasOwn(data.archived_snapshots, 'closest')) return undefined
        const closest = data.archived_snapshots.closest
        if (!object(closest) || typeof closest.available !== 'boolean') throw archiveError('invalid_response', 'Internet Archive 返回的快照状态无效')
        if (!closest.available) return undefined
        if (typeof closest.status !== 'string' || !/^[1-5]\d\d$/.test(closest.status)) throw archiveError('invalid_response', 'Internet Archive 返回的快照状态无效')
        if (closest.status !== '200') return undefined
        if (!validTimestamp(closest.timestamp, now())) throw archiveError('invalid_response', 'Internet Archive 返回的快照时间无效')
        const snapshotUrl = `https://web.archive.org/web/${closest.timestamp}id_/${policy.url.href}`
        const snapshot = await request(new URL(snapshotUrl), 'snapshot', policy.url, activeSignal)
        if (!/^text\/html(?:;|$)|^application\/xhtml\+xml(?:;|$)/i.test(snapshot.contentType ?? '') || !Buffer.isBuffer(snapshot.body)) throw archiveError('invalid_response', 'Internet Archive 快照不是 HTML 网页')
        const warnings = []
        const html = decodeHtml(snapshot.body, snapshot.charset, { onWarning: warning => warnings.push(warning) })
        return { html, snapshotUrl, timestamp: closest.timestamp, ...(warnings.length ? { warnings } : {}) }
      } catch (error) {
        activeSignal.throwIfAborted()
        if (error instanceof LookError) throw error
        throw archiveError('invalid_response', '网页存档响应未通过校验')
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

function archiveError(reason, message) { return Object.assign(new LookError('fetch_failed', message), { archiveReason: reason }) }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function validTimestamp(value, now) {
  if (typeof value !== 'string' || !/^\d{14}$/.test(value) || value.startsWith('0000')) return false
  const date = new Date(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(8, 10)}:${value.slice(10, 12)}:${value.slice(12, 14)}Z`)
  return Number.isFinite(date.getTime()) && date.getTime() <= now && date.toISOString().replace(/\D/g, '').slice(0, 14) === value
}
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) { signal.removeEventListener('abort', abort); abort() }
  })
}
