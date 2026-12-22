/** 只读显式配置的 Netscape cookie 副本；值只用于请求，不放入错误或日志。 */
import { readFile } from 'node:fs/promises'
import { LookError } from '../errors.js'

/** @typedef {{name:string,value:string,domain:string,path:string,secure:boolean,httpOnly:boolean,expires:number,hostOnly:boolean}} Cookie */

/** 解析 Netscape 文本；expires 为 Unix 秒，0 表示会话 cookie，hostOnly 来自 includeSubdomains。
 * @param {string} file 配置中指定的副本路径。
 * @param {{read?:Function}} options 文件读取函数，测试可注入纯文本。
 * @returns {Promise<Cookie[]>} 不含浏览器数据库数据的 cookie 记录。
 */
export async function readCookieCopy(file, { read = readFile } = {}) {
  let text
  try { text = await read(file, 'utf8') } catch { throw new LookError('bad_config', 'Cookie 副本读取失败，请检查配置的文件路径') }
  const cookies = []
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const httpOnly = line.startsWith('#HttpOnly_')
    if (!line.trim() || (line.startsWith('#') && !httpOnly)) continue
    const fields = (httpOnly ? line.slice('#HttpOnly_'.length) : line).split('\t')
    if (fields.length !== 7) throw invalidCookie()
    const [rawDomain, includeSubdomains, path, secure, expires, name, value] = fields
    const domain = normalizeHost(rawDomain.replace(/^\./, ''))
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(domain)
      || !['TRUE', 'FALSE'].includes(includeSubdomains) || !['TRUE', 'FALSE'].includes(secure)
      || !path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path) || !/^\d+$/.test(expires) || !Number.isSafeInteger(Number(expires))) throw invalidCookie()
    assertHeaderPair(name, value)
    cookies.push({ name, value, domain, path, secure: secure === 'TRUE', httpOnly, expires: Number(expires), hostOnly: includeSubdomains === 'FALSE' })
  }
  return cookies
}

/** 找出允许给该主机使用的副本；配置中的主机包含自身及其点分隔子域名。
 * @param {object} config 完整配置，包含 web.cookies。
 * @param {string} host 目标主机名。
 * @returns {string|undefined} 配置文件路径，没有授权时为 undefined。
 */
export function cookieFileFor(config, host) {
  return config.web.cookies.find(entry => entry.hosts.some(domain => domainMatches(normalizeHost(host), normalizeHost(domain))))?.file
}

/** 找出 cookieFileFor 选中的那一项里与该主机匹配的登记主机，作为浏览器里 Cookie 的作用范围。
 * @param {object} config 完整配置，包含 web.cookies。
 * @param {string} host 目标主机名。
 * @returns {string|undefined} 小写的登记主机，例如为 www.xiaohongshu.com 登记的 xiaohongshu.com；没有授权时为 undefined。
 */
export function cookieScopeFor(config, host) {
  const target = normalizeHost(host)
  const entry = config.web.cookies.find(item => item.hosts.some(domain => domainMatches(target, normalizeHost(domain))))
  return entry && normalizeHost(entry.hosts.find(domain => domainMatches(target, normalizeHost(domain))))
}

/** 根据域名、路径、HTTPS 和到期时间选择 Cookie 头；值不能包含控制字符或分隔符。
 * @param {Cookie[]} cookies 已解析的 Netscape 记录。
 * @param {string|URL} url 该次请求的完整网址。
 * @param {number} now 当前 Unix 毫秒。
 * @returns {string} 可发送的 Cookie 头，较具体的路径排在前面。
 */
export function cookieHeaderFor(cookies, url, now = Date.now()) {
  const target = new URL(url)
  const host = normalizeHost(target.hostname)
  return cookies.filter(cookie => {
    assertHeaderPair(cookie.name, cookie.value)
    return (cookie.hostOnly ? host === cookie.domain : domainMatches(host, cookie.domain))
      && (!cookie.secure || target.protocol === 'https:')
      && (cookie.expires === 0 || cookie.expires * 1000 > now)
      && (target.pathname === cookie.path || (target.pathname.startsWith(cookie.path) && (cookie.path.endsWith('/') || target.pathname[cookie.path.length] === '/')))
  }).sort((a, b) => b.path.length - a.path.length).map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
}

/** 名称是 HTTP token、值只含 RFC 6265 的 cookie-octet 时，这条 Cookie 才能放进 Cookie 请求头和 Netscape 文件。
 * @param {string} name Cookie 名称。
 * @param {string} value Cookie 值。
 * @returns {boolean} 名称和值都合格时为 true。
 */
export function cookiePairValid(name, value) {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) && /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(value)
}

function assertHeaderPair(name, value) {
  if (!cookiePairValid(name, value)) throw Object.assign(invalidCookie(), { webReason: 'cookie_header_invalid' })
}
function invalidCookie() { return new LookError('bad_config', 'Cookie 副本不是有效的 Netscape 格式，或包含不安全字符') }
function normalizeHost(host) { return host.toLowerCase().replace(/\.$/, '') }
function domainMatches(host, domain) { return host === domain || host.endsWith(`.${domain}`) }
/** 判断 page 主机是否落在登记域名 domain（或其子域）内。 */
export const hostCoveredBy = (page, domain) => domainMatches(normalizeHost(page), normalizeHost(domain))
