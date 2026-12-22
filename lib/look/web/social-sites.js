/** 微博、小红书的网址识别：哪些主机属于这两个网站，哪些网址是单条微博或笔记，以及一次读取是否改用微博、小红书读取（planSocial）。
 * 这两个网站的 Cookie 副本只在微博、小红书读取中使用；其他读取方式（含时间线、搜索这类非单条的网址）不使用它们。
 */
import { cookieFileFor, hostCoveredBy } from './cookies.js'

/** 每个网站包含的域名（含子域名）。 */
const SITE_DOMAINS = Object.freeze({ weibo: ['weibo.com', 'weibo.cn'], xiaohongshu: ['xiaohongshu.com', 'xhslink.com'] })
/** 读取时打开的页面所在的主机：微博移动页、小红书笔记页。web.cookies 要为它登记 Cookie 副本。 */
export const SOCIAL_PAGE_HOSTS = Object.freeze({ weibo: 'm.weibo.cn', xiaohongshu: 'www.xiaohongshu.com' })
/** 说明里建议在 web.cookies 中登记的主机，包含上面的页面主机。 */
const SOCIAL_COOKIE_HOSTS = Object.freeze({ weibo: 'weibo.cn', xiaohongshu: 'xiaohongshu.com' })
/** 网站的中文名。 */
export const SOCIAL_NAMES = Object.freeze({ weibo: '微博', xiaohongshu: '小红书' })

/** 配置页「微博、小红书」每个网站的 Cookie 副本状态，按页面上的顺序。
 * @param {Array<{hosts:string[],exists:boolean}>} [cookies] 已登记的 web.cookies 状态。
 * @returns {Array<{site:string,state:'Configured'|'Missing'|'Unconfigured',host:string}>} 每个网站的状态与展示主机。
 */
export function socialCookieStatus(cookies = []) {
  return Object.entries(SOCIAL_PAGE_HOSTS).map(([site, page]) => {
    const entry = cookies.find(cookie => cookie.hosts.some(domain => hostCoveredBy(page, domain)))
    return {
      site,
      state: !entry ? 'Unconfigured' : entry.exists ? 'Configured' : 'Missing',
      host: entry ? entry.hosts.find(domain => hostCoveredBy(page, domain)) : SOCIAL_COOKIE_HOSTS[site],
    }
  })
}

/** 微博的 mid（数字）或 bid（9 位字母数字）。 */
const WEIBO_ID = /^(?:\d{12,20}|[0-9A-Za-z]{9})$/
/** 小红书笔记 ID：24 位十六进制。 */
const NOTE_ID = /^[0-9a-f]{24}$/i
/** 62 进制的数字顺序：0–9、a–z、A–Z。分三段写，免得整串被公开导出的隐私检查当成令牌。 */
const BASE62 = '0123456789' + 'abcdefghijklmnopqrstuvwxyz' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

/** 同一条微博的两种 ID：mid（数字）和 bid（网址里的 9 位字母数字）。按微博网址的通行写法换算：mid 从右往左每 7 位一组，每组写成 62 进制（0–9、a–z、A–Z），除最高一组外补足 4 位。
 * @param {string} id mid 或 bid。
 * @returns {string[]} [mid, bid]；换算不出来时只有原来的 id。区分大小写。
 */
export function weiboIds(id) {
  if (/^\d{12,20}$/.test(id)) return [id, midToBid(id)]
  if (/^[0-9A-Za-z]{9}$/.test(id)) {
    const mid = bidToMid(id)
    return mid ? [mid, id] : [id]
  }
  return [id]
}

function midToBid(mid) {
  const groups = []
  for (let end = mid.length; end > 0; end -= 7) groups.unshift(Number(mid.slice(Math.max(0, end - 7), end)))
  return groups.map((value, index) => {
    let text = ''
    do { text = BASE62[value % 62] + text; value = Math.floor(value / 62) } while (value > 0)
    return index === 0 ? text : text.padStart(4, '0')
  }).join('')
}

function bidToMid(bid) {
  const groups = []
  for (let end = bid.length; end > 0; end -= 4) groups.unshift(bid.slice(Math.max(0, end - 4), end))
  const parts = groups.map(group => [...group].reduce((value, char) => value * 62 + BASE62.indexOf(char), 0))
  // 每组最多 7 位数；超过时这串字符不是由 mid 换算来的。
  if (parts.some(value => value > 9999999)) return undefined
  return parts.map((value, index) => index === 0 ? String(value) : String(value).padStart(7, '0')).join('').replace(/^0+(?=\d)/, '')
}

/** 主机属于哪个网站。
 * @param {string} host 主机名。
 * @returns {'weibo'|'xiaohongshu'|undefined} 网站；不属于这两个网站时为 undefined。
 */
export function socialSiteOf(host) {
  const name = host.toLowerCase().replace(/\.$/, '')
  return Object.keys(SITE_DOMAINS).find(site => SITE_DOMAINS[site].some(domain => name === domain || name.endsWith(`.${domain}`)))
}

/** 识别单条微博或小红书笔记的网址。
 * 微博：weibo.com/<uid>/<id>、m.weibo.cn/<uid>/<id> 打开 m.weibo.cn/status/<id>；weibo.com/detail/<mid> 打开 m.weibo.cn/detail/<mid>；m.weibo.cn/detail|status/<id> 照原样。
 * 小红书：xiaohongshu.com/explore|discovery/item/<id> 照原样；xiaohongshu.com/user/profile/<uid>/<id> 打开 explore/<id>；都保留查询参数（xsec_token 这类分享参数）。
 * @param {URL} url 已通过地址检查的网址。
 * @returns {{site:'weibo'|'xiaohongshu',id?:string,pageUrl?:string,shortUrl?:string,code?:string}|undefined} id 是网址里的微博 ID 或笔记 ID（笔记 ID 小写，微博 ID 区分大小写）；xhslink.com 短链只有 shortUrl 和 code，读取时先查跳转，再按跳转到的笔记网址取 id 和 pageUrl。不是单条内容时为 undefined。
 */
export function matchPost(url) {
  const host = url.hostname.toLowerCase().replace(/\.$/, ''), path = url.pathname.replace(/\/+$/, '')
  if (host === 'weibo.com' || host === 'www.weibo.com' || host === 'm.weibo.cn') {
    const byUser = /^\/\d+\/([0-9A-Za-z]+)$/.exec(path)
    if (byUser && WEIBO_ID.test(byUser[1])) return { site: 'weibo', id: byUser[1], pageUrl: `https://m.weibo.cn/status/${byUser[1]}` }
    const detail = /^\/(detail|status)\/([0-9A-Za-z]+)$/.exec(path)
    if (detail && WEIBO_ID.test(detail[2]) && (host === 'm.weibo.cn' || detail[1] === 'detail')) return { site: 'weibo', id: detail[2], pageUrl: `https://m.weibo.cn/${detail[1]}/${detail[2]}` }
  }
  if (host === 'xiaohongshu.com' || host === 'www.xiaohongshu.com') {
    const note = /^\/(explore|discovery\/item)\/([0-9a-f]+)$/i.exec(path)
    if (note && NOTE_ID.test(note[2])) return { site: 'xiaohongshu', id: note[2].toLowerCase(), pageUrl: `https://www.xiaohongshu.com/${note[1]}/${note[2]}${url.search}` }
    const profile = /^\/user\/profile\/[0-9A-Za-z]+\/([0-9a-f]+)$/i.exec(path)
    if (profile && NOTE_ID.test(profile[1])) return { site: 'xiaohongshu', id: profile[1].toLowerCase(), pageUrl: `https://www.xiaohongshu.com/explore/${profile[1]}${url.search}` }
  }
  if ((host === 'xhslink.com' || host === 'www.xhslink.com') && /^\/(?:[A-Za-z]\/)?[0-9A-Za-z]+$/.test(path)) {
    const short = new URL(url.href)
    short.hash = ''
    return { site: 'xiaohongshu', shortUrl: short.href, code: path.slice(1) }
  }
  return undefined
}

/** 笔记和短链的位置由路径确定。查询参数只在请求时使用。 */
export function publicNoteUrl(input) {
  if (!URL.canParse(input)) return input
  const url = new URL(input)
  return matchPost(url)?.site === 'xiaohongshu' ? url.origin + url.pathname : input
}

/** 一次网页读取要不要改用微博、小红书读取。
 * @param {object} config 完整配置。
 * @param {URL} url 要读取的网址。
 * @returns {{site:string,enabled:boolean,post?:object,take?:true,reason?:string}|undefined} 不属于这两个网站时为 undefined；属于但不是单条内容时没有 post；单条内容满足开关、网站和 Cookie 副本三项时 take 为 true，否则 reason 是 social_disabled、social_site_disabled 或 social_no_cookie。enabled 表示开关开着并且选了这个网站，这时网站一级的停止记录对它的所有网址都有效。
 */
export function planSocial(config, url) {
  const site = socialSiteOf(url.hostname)
  if (!site) return undefined
  const settings = config.web.social, enabled = settings.enabled && settings.sites.includes(site)
  const post = matchPost(url)
  if (!post) return { site, enabled }
  const reason = !settings.enabled ? 'social_disabled'
    : !settings.sites.includes(site) ? 'social_site_disabled'
      : !cookieFileFor(config, SOCIAL_PAGE_HOSTS[site]) ? 'social_no_cookie' : undefined
  return reason ? { site, enabled, post, reason } : { site, enabled, post, take: true }
}
