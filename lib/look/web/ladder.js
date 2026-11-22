/** 网页读取逐级升级；安全拒绝、取消和体积超限不会通过更高一级绕过。 */
import { LookError } from '../errors.js'
import { checkUrl } from './address.js'
import { cookieFileFor, cookieHeaderFor, readCookieCopy } from './cookies.js'
import { decodeHtml } from './fetch.js'
import { extractPage, classifyPage, detectAccessBarrier } from './extract.js'
import { RUNG_LABELS, LIVE_RUNGS as RUNGS } from './sites.js'
const HTML = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i
/** 网页请求器报的三种具体失败原因：跳转过多、压缩格式不支持、Cookie 请求头含不安全字符。 */
const REQUEST_REASONS = Object.freeze(['too_many_redirects', 'unsupported_compression', 'cookie_header_invalid'])
/** 渲染器报浏览器本身不可用时的 webReason：找不到浏览器、浏览器未能启动。这两种报错已写明原因和办法，调用方原样转述。 */
export const BROWSER_UNAVAILABLE = Object.freeze(['browser_missing', 'browser_failed'])
/** 将读取失败原因转换为不包含凭据和响应体的说明。
 * @param {string} reason 失败或跳过代码。
 * @returns {string} 给模型看的说明。
 */
export function rungReason(reason) {
  const archive = { disabled: '网页存档默认关闭', offline: '已开启「仅本地处理」，不查询存档', ineligible_url: '只查询符合规则的公开 HTTPS 网址', sensitive_url: '网址含敏感参数，不外发', cookie_site: '已登记 Cookie 副本的网站不外发', ego_site: '指定使用 Ego 的网站不外发', access_restricted: '网站限制访问，不使用存档绕过', unsupported_failure: '此类失败不查询存档', already_read: '已获取正文，不查询存档', no_failure: '没有可用于存档回退的失败记录', no_snapshot: '没有可读取的已有快照', daily_limit: '已达到每日查询上限', rate_limited: 'Internet Archive 正在限流，本次未重试', quota_invalid: '存档计数无效，未查询', quota_unavailable: '存档计数无法读写，未查询', invalid_response: '存档响应未通过校验', timeout: '存档查询超时', network_error: '存档网络请求失败', redirect_blocked: '存档跳转超出允许的只读接口' }
  if (reason?.startsWith('archive_')) return archive[reason.slice(8)] ?? (/^archive_http_\d+$/.test(reason) ? `Internet Archive 返回 HTTP ${reason.slice(13)}` : '存档未能读取')
  if (reason === 'paywall') return '发现付费墙，不绕过'
  if (reason === 'paywall_skip') return '已识别付费墙，不再尝试匿名浏览器'
  if (reason === 'timeout') return '请求超时'
  if (reason === 'network_error') return '网络请求失败'
  if (reason === 'extract_failed') return '正文提取失败'
  return ({ no_cookie: '未登记该网站的 Cookie 副本', ego_disabled: '该网站未获准使用 Ego，或 Ego 命令不存在', ego_unavailable: '暂不可用：现有 Ego 接口无法让网页经过地址校验', login: '需要登录', challenge: '返回验证页，未获取正文', too_short: '正文过短，可能只有网页框架', request_failed: '请求未完成', browser_missing: '未找到浏览器', browser_failed: '浏览器未能启动', browser_error: '浏览器未能完成读取', too_many_redirects: '网页跳转次数超过 web.maxRedirects', unsupported_compression: '网页使用了不支持的压缩格式，仅支持 gzip、deflate 和 br', cookie_header_invalid: 'Cookie 副本含有不安全字符，无法写入请求头，核对 web.cookies 登记的文件', cookie_unreadable: 'Cookie 副本无法读取，核对配置文件', unknown_encoding: '无法识别网页编码，已按 UTF-8 解码' })[reason] ?? (/^http_\d+$/.test(reason) ? `HTTP ${reason.slice(5)}` : '读取失败')
}
/** @param {{config:object,fetcher:object,chrome:object,ego:object,siteMemory:object,archive?:object,now:Function,readCookies?:Function}} options 配置、读取器、可选存档及可注入的 cookie 文件读取。
 * @returns {{read:Function}} read 返回正文或非网页文件类型；各级都失败时报 fetch_failed 并带上 attempts，浏览器不可用时报错里接上渲染器的原句，同一句只接一次。
 */
export function createLadder({ config, fetcher, chrome, ego, siteMemory, archive, now = Date.now, readCookies = readCookieCopy }) {
  if (config.web.archive.enabled && !archive) throw new LookError('bad_config', '网页存档已启用但未提供读取器')
  return { async read(text, { signal, progress = () => {} } = {}) {
    const initial = checkUrl(text, config.web), host = initial.hostname
    signal?.throwIfAborted()
    if (config.offlineOnly) throw new LookError('blocked_url', '安全限制：offlineOnly 已开启，网页链接需要联网。')
    const attempts = [], warnings = [], cookieCopies = new Map(), unavailable = new Set()
    const egoNamed = config.web.ego.sites.some(site => host === site || host.endsWith('.' + site))
    // 记住的级别现在用不了（cookie 配置删了、Ego 不可用）就从头试，不然在记忆过期前每次都读不到。
    const usableNow = rung => rung.includes('cookie') ? Boolean(cookieFileFor(config, host)) : rung !== 'ego' || ego.usable(host)
    const saved = await siteMemory.startRung(host)
    const start = saved && usableNow(saved) ? RUNGS.indexOf(saved) : 0
    let paywalled = false
    const cookiesFor = async url => {
      const file = cookieFileFor(config, url.hostname)
      if (!file) return []
      if (!cookieCopies.has(file)) cookieCopies.set(file, readCookies(file).catch(() => { throw new LookError('cookie_unreadable', 'Cookie 副本无法读取') }))
      return cookieCopies.get(file)
    }
    // 站点记忆只跳过正文提取级别，不能跳过当前 URL 的文件类型识别。
    if (start > 0) {
      const hasCookie = Boolean(cookieFileFor(config, host))
      const first = saved.includes('cookie') && hasCookie ? 'cookie' : 'direct'
      for (const rung of first === 'direct' && hasCookie ? ['direct', 'cookie'] : [first]) {
        const began = now()
        progress({ stage: 'web', rung })
        try {
          const response = await fetcher.get(initial.href, { headersOnly: true, maxBytes: config.web.maxPageMB * 1024 * 1024, signal,
            ...(rung === 'cookie' ? { cookieHeader: async url => cookieHeaderFor(await cookiesFor(url), url, now()) } : {}),
          })
          attempts.push({ rung, purpose: 'type', ok: response.status < 400, ...(response.status >= 400 ? { reason: `http_${response.status}` } : {}), ms: Math.max(0, now() - began) })
          if (response.status < 400) {
            const url = checkUrl(response.url ?? initial.href, config.web).href
            if (response.contentType && !HTML.test(response.contentType)) return { kind: 'file', contentType: response.contentType, url, rung }
            break
          }
        } catch (error) {
          if (signal?.aborted || ['blocked_url', 'too_large', 'ABORT_ERR'].includes(error.code) || error.name === 'AbortError') throw error
          attempts.push({ rung, purpose: 'type', ok: false, reason: transportReason(error, rung), ms: Math.max(0, now() - began) })
        }
      }
    }
    for (const rung of RUNGS.slice(start)) {
      signal?.throwIfAborted()
      let skipped
      if (rung.includes('cookie') && !cookieFileFor(config, host)) skipped = 'no_cookie'
      else if (rung === 'ego' && !ego.usable(host)) skipped = egoNamed ? 'ego_unavailable' : 'ego_disabled'
      else if (paywalled && rung === 'chrome') skipped = 'paywall_skip'
      if (skipped) { attempts.push({ rung, ok: false, reason: skipped, ms: 0, skipped: true }); continue }
      progress({ stage: 'web', rung })
      const began = now()
      let phase = 'request'
      try {
        let response
        if (rung === 'direct' || rung === 'cookie') response = await fetcher.get(initial.href, {
          maxBytes: config.web.maxPageMB * 1024 * 1024, htmlOnly: true, signal,
          ...(rung === 'cookie' ? { cookieHeader: async url => cookieHeaderFor(await cookiesFor(url), url, now()) } : {}),
        })
        else if (rung === 'ego') response = await ego.read(initial.href, { signal })
        else response = await chrome.render(initial.href, { signal, ...(rung === 'chrome-cookie' ? { cookies: await cookiesFor(initial) } : {}) })
        phase = 'extract'
        const html = response.html ?? decodeHtml(response.body ?? Buffer.from(response.text ?? ''), response.charset, { onWarning: () => warnings.push(rungReason('unknown_encoding')) })
        if (response.status >= 400) {
          const barrier = detectAccessBarrier(html, config.web.minTextChars)
          paywalled ||= barrier === 'paywall'
          attempts.push({ rung, ok: false, reason: barrier ?? `http_${response.status}`, status: response.status, ms: Math.max(0, now() - began) }); continue
        }
        const url = checkUrl(response.url ?? initial.href, config.web).href
        if (response.status < 400 && response.contentType && !HTML.test(response.contentType)) return { kind: 'file', contentType: response.contentType, url, body: response.body, rung }
        const page = await extractPage(html, url)
        const classified = classifyPage({ status: response.status ?? 200, html, page, minTextChars: config.web.minTextChars })
        attempts.push({ rung, ...classified, ms: Math.max(0, now() - began) })
        if (!classified.ok) { paywalled ||= classified.reason === 'paywall'; continue }
        await siteMemory.remember(host, rung)
        return { kind: 'page', page, rung, attempts, url, fetchedAt: now(), warnings: [...warnings, ...(response.notes ?? [])] }
      } catch (error) {
        if (signal?.aborted || ['blocked_url', 'too_large', 'ABORT_ERR'].includes(error.code) || error.name === 'AbortError') throw error
        const reason = phase === 'extract' ? 'extract_failed' : transportReason(error, rung)
        attempts.push({ rung, ok: false, reason, ms: Math.max(0, now() - began) })
        if (BROWSER_UNAVAILABLE.includes(reason)) unavailable.add(error.message)
      }
    }
    if (archive) {
      const permission = archive.usable(initial.href, attempts)
      if (!permission.ok) attempts.push({ rung: 'archive', ok: false, skipped: true, reason: `archive_${permission.reason}`, ms: 0 })
      else {
        const began = now(); progress({ stage: 'web', rung: 'archive' })
        try {
          const snapshot = await archive.read(initial.href, { signal })
          signal?.throwIfAborted()
          if (!snapshot) attempts.push({ rung: 'archive', ok: false, reason: 'archive_no_snapshot', ms: Math.max(0, now() - began) })
          else {
            const source = new URL(initial.href); source.hash = ''
            const page = await extractPage(snapshot.html, source.href)
            const classified = classifyPage({ status: 200, html: snapshot.html, page, minTextChars: config.web.minTextChars })
            attempts.push({ rung: 'archive', ...classified, ms: Math.max(0, now() - began) })
            if (classified.ok) return { kind: 'page', page, rung: 'archive', attempts, url: source.href, fetchedAt: now(), warnings: [...warnings, ...(snapshot.warnings ?? [])], archive: { snapshotUrl: snapshot.snapshotUrl, timestamp: snapshot.timestamp } }
          }
        } catch (error) {
          if (signal?.aborted || error.name === 'AbortError' || error.code === 'ABORT_ERR') throw error
          attempts.push({ rung: 'archive', ok: false, reason: `archive_${error.archiveReason ?? 'invalid_response'}`, ms: Math.max(0, now() - began) })
        }
      }
    }
    throw Object.assign(new LookError('fetch_failed', attempts.map(a => `${RUNG_LABELS[a.rung]}：${rungReason(a.reason)}`).join('；') + '。' + [...unavailable].join('') + '可以请用户将页面另存为 PDF 或截图后提供；需要登录的网站，可在 web.cookies 中登记 Cookie 副本。'), { attempts })
  } }
}

/** 请求或渲染失败的原因代码；无头 Chrome 两级的其余错误都出在浏览器里，记为 browser_error。 */
function transportReason(error, rung) {
  if (Number.isInteger(error.httpStatus) && error.httpStatus >= 400 && error.httpStatus <= 599) return `http_${error.httpStatus}`
  if (error.code === 'cookie_unreadable') return error.code
  if (['timeout', 'network_error', ...REQUEST_REASONS, ...BROWSER_UNAVAILABLE].includes(error.webReason)) return error.webReason
  return rung.startsWith('chrome') ? 'browser_error' : 'request_failed'
}
