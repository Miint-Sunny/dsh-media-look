/** 网页读取逐级升级；安全拒绝、取消和体积超限不会通过更高一级绕过。
 * 单条微博和小红书笔记满足 web.social 的条件时只用微博、小红书读取（social.js），结果就是最终结果；不满足时照常逐级读取，但这两个网站的 Cookie 副本不用于任何一级。
 * 这两个网站在其他读取方式里照同一套规矩：每一级经过的每一跳（请求的跳转、无头 Chrome 的 navigations，无头 Chrome 在登录页、访客页、验证页之前就停下）是登录页、访客页、验证页或删除提示，
 * 主文档的状态码按带 Cookie 读取的规矩是需要登录、验证或风控、删除，小红书页面数据写着没有登录（盖着登录墙），或者页面判为需要登录、验证页，就停下，不换下一级。
 * 开关开着、选了这个网站时，这个网站的任何网址都先查网站一级的停止记录，有记录就整条停下，哪一级都不跑；碰到验证页时也记在网站上。
 */
import { SOCIAL_RISK } from '../../config.js'
import { LookError } from '../errors.js'
import { checkUrl } from './address.js'
import { cookieFileFor, cookieHeaderFor, readCookieCopy } from './cookies.js'
import { decodeHtml } from './fetch.js'
import { extractPage, classifyPage, detectAccessBarrier } from './extract.js'
import { RUNG_LABELS, LIVE_RUNGS as RUNGS } from './sites.js'
import { planSocial, publicNoteUrl, socialSiteOf } from './social-sites.js'
import { hopBarrier, statusBarrier, xiaohongshuLoggedOut } from './social.js'
const HTML = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i
/** 网页请求器报的三种具体失败原因：跳转过多、压缩格式不支持、Cookie 请求头含不安全字符。 */
const REQUEST_REASONS = Object.freeze(['too_many_redirects', 'unsupported_compression', 'cookie_header_invalid'])
/** 渲染器报浏览器本身不可用时的 webReason：找不到浏览器、浏览器未能启动。这两种报错已写明原因和办法，调用方原样转述。 */
export const BROWSER_UNAVAILABLE = Object.freeze(['browser_missing', 'browser_failed'])
/** 微博、小红书读取的原因代码（去掉 social_ 前缀）：disabled、site_disabled、no_cookie 是没有改用这种读取的原因，cookie_reserved 是其他读取方式跳过 Cookie 副本的原因，其余是读取停下的原因。 */
const SOCIAL_REASONS = Object.freeze({
  disabled: '未开启微博、小红书读取（web.social.enabled）', site_disabled: '未在 web.social.sites 中选择该网站',
  no_cookie: 'web.cookies 中未登记该网站的 Cookie 副本（微博登记 weibo.cn，小红书登记 xiaohongshu.com）', cookie_reserved: '该网站的 Cookie 副本只用于读取单条微博或小红书笔记',
  cookie_expired: 'Cookie 副本中没有该网站未过期的 Cookie，未发送请求', login: '需要登录：Cookie 副本中的登录状态无效或已过期',
  challenge: '出现验证页或风控页，已停止，不绕过', deleted: '内容已删除、不存在或无权查看',
  extract_failed: '页面中未找到请求的这条内容，页面结构可能已变化，或者是未能识别的验证页', short_link: '短链没有跳转到小红书笔记',
  record_unreadable: '停止记录无法读取，未发送请求', redirect: '打开时跳转到了网站以外未能识别的地址，已停止',
})
/** 微博、小红书在其他读取方式里经过的一跳认出是登录页（含访客页）、验证页或删除提示时，这一级记的原因；前两种用其他网站也用的 login、challenge。 */
const HOP_REASONS = Object.freeze({ social_login: 'login', social_challenge: 'challenge', social_deleted: 'social_deleted' })
/** 微博、小红书在其他读取方式里停下时，报错里说明为什么不再换下一级。 */
const HOP_STOPPED = Object.freeze({
  login: '微博、小红书跳转到登录页或访客页、或者页面需要登录后，不再尝试其他读取方式。', challenge: '微博、小红书返回验证页后不再尝试其他读取方式。',
  social_deleted: '微博、小红书提示内容已删除或无法浏览后，不再尝试其他读取方式。',
})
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
  if (reason?.startsWith('social_')) return SOCIAL_REASONS[reason.slice(7)] ?? '读取失败'
  return ({ no_cookie: '未登记该网站的 Cookie 副本', ego_disabled: '该网站未获准使用 Ego，或 Ego 命令不存在', ego_unavailable: '暂不可用：现有 Ego 接口无法让网页经过地址校验', login: '需要登录', challenge: '返回验证页，未获取正文', too_short: '正文过短，可能只有网页框架', request_failed: '请求未完成', browser_missing: '未找到浏览器', browser_failed: '浏览器未能启动', browser_error: '浏览器未能完成读取', too_many_redirects: '网页跳转次数超过 web.maxRedirects', unsupported_compression: '网页使用了不支持的压缩格式，仅支持 gzip、deflate 和 br', cookie_header_invalid: 'Cookie 副本含有不安全字符，无法写入请求头，核对 web.cookies 登记的文件', cookie_unreadable: 'Cookie 副本无法读取，核对配置文件', unknown_encoding: '无法识别网页编码，已按 UTF-8 解码' })[reason] ?? (/^http_\d+$/.test(reason) ? `HTTP ${reason.slice(5)}` : '读取失败')
}
/** @param {{config:object,fetcher:object,chrome:object,ego:object,siteMemory:object,archive?:object,social?:object,now:Function,readCookies?:Function}} options 配置、读取器、可选存档、微博和小红书读取（createSocial）及可注入的 cookie 文件读取。
 * @returns {{read:Function}} read 返回正文或非网页文件类型；各级都失败时报 fetch_failed 并带上 attempts，浏览器不可用时报错里接上渲染器的原句，同一句只接一次。
 */
export function createLadder({ config, fetcher, chrome, ego, siteMemory, archive, social, now = Date.now, readCookies = readCookieCopy }) {
  if (config.web.archive.enabled && !archive) throw new LookError('bad_config', '网页存档已启用但未提供读取器')
  if (config.web.social.enabled && !social) throw new LookError('bad_config', '微博、小红书读取已开启但未提供读取器')
  return { async read(text, { signal, progress = () => {} } = {}) {
    const initial = checkUrl(text, config.web), host = initial.hostname
    signal?.throwIfAborted()
    if (config.offlineOnly) throw new LookError('blocked_url', '安全限制：offlineOnly 已开启，网页链接需要联网。')
    const route = planSocial(config, initial)
    if (route?.take) return social.read(initial, route, { signal, progress })
    if (route?.enabled) await social.blocked(route.site)
    const attempts = route?.post ? [{ rung: route.site, ok: false, reason: route.reason, ms: 0, skipped: true }] : [], warnings = [], cookieCopies = new Map(), unavailable = new Set()
    // 这两个网站在任何一级碰到登录页、访客页、验证页或删除提示，就不再换下一级（包括无头 Chrome）；值是这一级记的原因。
    let barred
    function stopForStatus(status, rung, began, html, purpose) {
      const reason = route && HOP_REASONS[statusBarrier(status, html)]
      if (!reason) return false
      barred = reason
      attempts.push({ rung, ...(purpose ? { purpose } : {}), ok: false, reason, status, ms: Math.max(0, now() - began) })
      return true
    }
    const egoNamed = config.web.ego.sites.some(site => host === site || host.endsWith('.' + site))
    // 微博、小红书的 Cookie 副本只在上面的微博、小红书读取中使用。
    const hasCookie = !route && Boolean(cookieFileFor(config, host))
    const noCookie = route && cookieFileFor(config, host) ? 'social_cookie_reserved' : 'no_cookie'
    // 记住的级别现在用不了（cookie 配置删了、Ego 不可用）就从头试，不然在记忆过期前每次都读不到。
    const usableNow = rung => rung.includes('cookie') ? hasCookie : rung !== 'ego' || ego.usable(host)
    const saved = await siteMemory.startRung(host)
    const start = saved && usableNow(saved) ? RUNGS.indexOf(saved) : 0
    let paywalled = false
    const cookiesFor = async url => {
      const file = !socialSiteOf(url.hostname) && cookieFileFor(config, url.hostname)
      if (!file) return []
      if (!cookieCopies.has(file)) cookieCopies.set(file, readCookies(file).catch(() => { throw new LookError('cookie_unreadable', 'Cookie 副本无法读取') }))
      return cookieCopies.get(file)
    }
    // 站点记忆只跳过正文提取级别，不能跳过当前 URL 的文件类型识别。
    if (start > 0) {
      const first = saved.includes('cookie') && hasCookie ? 'cookie' : 'direct'
      for (const rung of first === 'direct' && hasCookie ? ['direct', 'cookie'] : [first]) {
        const began = now()
        progress({ stage: 'web', rung })
        try {
          const response = await fetcher.get(initial.href, { headersOnly: true, maxBytes: config.web.maxPageMB * 1024 * 1024, signal,
            ...(rung === 'cookie' ? { cookieHeader: async url => cookieHeaderFor(await cookiesFor(url), url, now()) } : {}),
          })
          if (stopForStatus(response.status, rung, began, response.html, 'type')) break
          attempts.push({ rung, purpose: 'type', ok: response.status < 400, ...(response.status >= 400 ? { reason: `http_${response.status}` } : {}), ms: Math.max(0, now() - began) })
          if (response.status < 400) {
            const url = checkUrl(response.url ?? initial.href, config.web).href
            if (response.contentType && !HTML.test(response.contentType)) return { kind: 'file', status: response.status, contentRange: response.contentRange, contentType: response.contentType, url, rung }
            break
          }
        } catch (error) {
          if (signal?.aborted || ['blocked_url', 'ABORT_ERR'].includes(error.code) || error.name === 'AbortError') throw error
          if (stopForStatus(error.httpStatus, rung, began, undefined, 'type')) break
          if (error.code === 'too_large') throw error
          attempts.push({ rung, purpose: 'type', ok: false, reason: transportReason(error, rung), ms: Math.max(0, now() - began) })
        }
      }
    }
    for (const rung of RUNGS.slice(start)) {
      if (barred) break
      signal?.throwIfAborted()
      let skipped
      if (rung.includes('cookie') && !hasCookie) skipped = noCookie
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
        // 这两个网站的主框架和子框架导航在发出之前先判，登录页、访客页、验证页不加载、它们的脚本不运行。
        else response = await chrome.render(initial.href, { signal, ...(rung === 'chrome-cookie' ? { cookies: await cookiesFor(initial) } : {}), ...(route ? { stopAt: hop => Boolean(hopBarrier(route.site, hop)) } : {}) })
        phase = 'extract'
        const status = Number.isInteger(response.status) && response.status >= 400 ? { status: response.status } : {}
        if (route) {
          // 每一跳都判：起始网址，请求的跳转和最终网址，无头 Chrome 经过的每一个网址和停下的那一跳。
          const hop = [initial.href, ...(response.redirects ?? []), ...(response.navigations ?? []), response.stoppedAt, response.url].map(address => address && hopBarrier(route.site, address)).find(Boolean)
          if (hop) { barred = HOP_REASONS[hop]; attempts.push({ rung, ok: false, reason: barred, ...status, ms: Math.max(0, now() - began) }); break }
        }
        const html = response.html ?? decodeHtml(response.body ?? Buffer.from(response.text ?? ''), response.charset, { onWarning: () => warnings.push(rungReason('unknown_encoding')) })
        if (stopForStatus(response.status, rung, began, html)) break
        // 小红书页面数据写着没有登录：盖着登录墙的内容不读。
        if (route?.site === 'xiaohongshu' && xiaohongshuLoggedOut(html)) { barred = 'login'; attempts.push({ rung, ok: false, reason: barred, ...status, ms: Math.max(0, now() - began) }); break }
        if (response.status >= 400) {
          const barrier = detectAccessBarrier(html, config.web.minTextChars)
          paywalled ||= barrier === 'paywall'
          attempts.push({ rung, ok: false, reason: barrier ?? `http_${response.status}`, status: response.status, ms: Math.max(0, now() - began) })
          if (route && (barrier === 'challenge' || barrier === 'login')) { barred = barrier; break }
          continue
        }
        const url = checkUrl(response.url ?? initial.href, config.web).href
        if (response.status < 400 && response.contentType && !HTML.test(response.contentType)) return { kind: 'file', status: response.status, contentRange: response.contentRange, contentType: response.contentType, url, body: response.body, rung }
        const source = publicNoteUrl(url)
        const page = await extractPage(html, source)
        const classified = classifyPage({ status: response.status ?? 200, html, page, minTextChars: config.web.minTextChars })
        attempts.push({ rung, ...classified, ms: Math.max(0, now() - began) })
        if (!classified.ok) {
          paywalled ||= classified.reason === 'paywall'
          if (route && (classified.reason === 'challenge' || classified.reason === 'login')) { barred = classified.reason; break }
          continue
        }
        try { await siteMemory.remember(host, rung) }
        catch (error) {
          signal?.throwIfAborted()
          if (error.name === 'AbortError' || error.code === 'ABORT_ERR') throw error
          warnings.push('网站读取偏好未能保存，本次正文已保留。')
        }
        signal?.throwIfAborted()
        return { kind: 'page', page, rung, attempts, url: source, fetchedAt: now(), warnings: [...warnings, ...(response.notes ?? [])] }
      } catch (error) {
        if (signal?.aborted || ['blocked_url', 'ABORT_ERR'].includes(error.code) || error.name === 'AbortError') throw error
        if (stopForStatus(error.httpStatus, rung, began)) break
        if (error.code === 'too_large') throw error
        const reason = phase === 'extract' ? 'extract_failed' : transportReason(error, rung)
        attempts.push({ rung, ok: false, reason, ms: Math.max(0, now() - began) })
        if (BROWSER_UNAVAILABLE.includes(reason)) unavailable.add(error.message)
      }
    }
    if (archive && !barred) {
      const permission = archive.usable(initial.href, attempts)
      if (!permission.ok) attempts.push({ rung: 'archive', ok: false, skipped: true, reason: `archive_${permission.reason}`, ms: 0 })
      else {
        const began = now(); progress({ stage: 'web', rung: 'archive' })
        try {
          const snapshot = await archive.read(initial.href, { signal })
          signal?.throwIfAborted()
          if (!snapshot) attempts.push({ rung: 'archive', ok: false, reason: 'archive_no_snapshot', ms: Math.max(0, now() - began) })
          else {
            const source = new URL(publicNoteUrl(initial.href)); source.hash = ''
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
    const advice = !route ? '需要登录的网站，可在 web.cookies 中登记 Cookie 副本。'
      : route.post ? `读取单条微博或小红书笔记需要开启 web.social.enabled，在 web.social.sites 中选择该网站，并在 web.cookies 中登记 Cookie 副本。风险声明：${SOCIAL_RISK}是否开启由用户决定，不要替用户修改配置。`
        : '微博、小红书只支持读取单条微博或笔记的链接。'
    // 开关开着、选了这个网站时，不带 Cookie 的读取碰到验证页也记在网站上，之后带 Cookie 的读取同样先停下。
    const recorded = barred === 'challenge' && route.enabled ? await social.challenged(route.site) : ''
    const stopped = barred ? HOP_STOPPED[barred] + recorded : ''
    throw Object.assign(new LookError('fetch_failed', attempts.map(a => `${RUNG_LABELS[a.rung]}：${rungReason(a.reason)}`).join('；') + '。' + stopped + [...unavailable].join('') + '可以请用户将页面另存为 PDF 或截图后提供；' + advice), { attempts })
  } }
}

/** 请求或渲染失败的原因代码；无头 Chrome 两级的其余错误都出在浏览器里，记为 browser_error。 */
function transportReason(error, rung) {
  if (Number.isInteger(error.httpStatus) && error.httpStatus >= 400 && error.httpStatus <= 599) return `http_${error.httpStatus}`
  if (error.code === 'cookie_unreadable') return error.code
  if (['timeout', 'network_error', ...REQUEST_REASONS, ...BROWSER_UNAVAILABLE].includes(error.webReason)) return error.webReason
  return rung.startsWith('chrome') ? 'browser_error' : 'request_failed'
}
