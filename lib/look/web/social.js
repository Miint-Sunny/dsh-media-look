/** 微博、小红书的单条读取：只在用户开启 web.social、选择了该网站并登记了 Cookie 副本时使用（判断见 social-sites.js 的 planSocial）。
 * 用无头 Chrome 加 Cookie 副本打开微博移动页或小红书笔记页，像用户自己打开页面一样读：从页面自带的数据和页面元素中取正文、图片、作者和发布时间，不调用接口、不逆向签名、不伪造请求参数。
 * 打开过程中的每一跳都看：主框架和子框架（iframe）的每一个导航请求在发出之前先判，是登录页、访客页、验证页、风控页，或者主框架跳出网站自己的域名，就取消并停下，那个页面不加载、它的脚本不运行；
 * 页面弹出的新窗口由 Chrome 的弹出窗口拦截拦下（见 chrome.js）。小红书页面数据写着没有登录，内容已删除、认不出或不是请求的那一条，也都停下并说明原因，不换其他读取方式重试。
 * 停止记录存在数据目录（两个入口共用），本进程里另记一份：需要登录、验证和风控记在网站上，删除、认不出、超时和未能识别的跳转记在这条链接上，至少保留 SOCIAL_STOP_MIN_DAYS 天；只有需要登录的记录在换了 Cookie 副本文件后解除。
 * 同一网站按 web.social.maxPerMinute 限速，超过时等待；同一网站同时只读取一条，两个入口经数据目录里的文件锁共用计数。
 */
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { SOCIAL_STOP_MIN_DAYS } from '../../config.js'
import { LookError } from '../errors.js'
import { cookieFileFor, cookieScopeFor, readCookieCopy } from './cookies.js'
import { BROWSER_UNAVAILABLE, rungReason } from './ladder.js'
import { RUNG_LABELS } from './sites.js'
import { SOCIAL_NAMES, SOCIAL_PAGE_HOSTS, matchPost, publicNoteUrl, weiboIds } from './social-sites.js'

const require = createRequire(import.meta.url)
const parseHTML = html => require('linkedom').parseHTML(html)

/**
 * @typedef {{text:string,images:string[],author?:string}} Quoted 转发的原微博。
 * @typedef {{title?:string,text:string,author?:string,published?:string,images:string[],notes:string[],quoted?:Quoted}} Post 一条微博或一篇笔记。
 */

const MINUTE = 60000, DAY = 86400000
const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' }
/** 记在网站上的停止原因：需要登录（含 Cookie 失效、访客页）、验证或风控。 */
const SITE_STOPS = Object.freeze(['social_login', 'social_challenge'])
/** 记在单条链接上的停止原因：内容已删除、页面认不出、超时、跳转到网站以外未能识别的地址。 */
const LINK_STOPS = Object.freeze(['social_deleted', 'social_extract_failed', 'timeout', 'social_redirect'])
/** 主文档返回这些状态时按需要登录、验证或风控、内容已删除处理；461、471 是小红书风控常用的状态码。403 有页面时先看页面文字（见 statusBarrier）。 */
const STATUS_REASONS = { 401: 'social_login', 403: 'social_challenge', 412: 'social_challenge', 418: 'social_challenge', 429: 'social_challenge', 461: 'social_challenge', 471: 'social_challenge', 404: 'social_deleted', 410: 'social_deleted' }
/** 微博登录页、访客页所在主机的上级域名：这些域名下名字里有 passport 或 login 一节的主机都算账号主机。 */
const WEIBO_ACCOUNT_PARENTS = Object.freeze(['weibo.com', 'weibo.cn', 'sina.com.cn', 'sina.cn'])
/** 微博网址的路径里出现这些词时按登录页、访客页处理（单条微博的网址除外）。 */
const WEIBO_ACCOUNT_WORDS = /signin|signup|login|visitor/
/** 带 Cookie 读取时主框架可以去的域名（含子域名）：网站自己的域名。 */
const OWN_DOMAINS = Object.freeze({ weibo: ['weibo.com', 'weibo.cn'], xiaohongshu: ['xiaohongshu.com'] })
/** 微博另外放行的新浪单点登录中转主机：只放行其中列出的中转端点（见 weiboRelay），别的地址按登录页停下。 */
const SSO_RELAY_HOSTS = Object.freeze(['login.sina.com.cn'])
/** 小红书跳转网址里 error_msg 带这些字时按验证或风控处理。 */
const RISK_MESSAGE = /安全|异常|验证|风控/
const DELETED_TEXT = /微博不存在|暂无查看权限|已被(?:作者)?删除|内容(?:已)?被删除|该内容不存在|内容不存在|笔记不存在|当前笔记暂时无法浏览|你访问的页面不见了|页面不存在/
const CHALLENGE_TEXT = /验证码|安全验证|滑块|人机验证|行为验证|访问异常|异常访问|(?:访问|请求|操作)(?:过于)?频繁|captcha/i
const CHALLENGE_MARKER = /captcha|geetest|nc_wrapper|slide-?verify/i
const LOGIN_TEXT = /登录后(?:查看|继续|浏览)|请(?:先)?登录|扫码登录|手机号登录|立即登录|登录查看/

/** 把微博正文里的 HTML（换行、话题链接、表情图片）换成纯文字。
 * @param {string} html 微博的 text 字段或页面元素的 HTML。
 * @returns {string} 去掉标签的正文，表情写成它的替代文字，例如 [笑cry]。
 */
function htmlText(html) {
  const { document } = parseHTML(`<html><body>${html ?? ''}</body></html>`)
  return nodeText(document.body)
}

function nodeText(root) {
  const parts = []
  const visit = node => {
    if (node.nodeType === 3) { parts.push(node.textContent); return }
    if (node.nodeType !== 1 || ['SCRIPT', 'STYLE', 'TEMPLATE'].includes(node.tagName)) return
    if (node.tagName === 'BR') { parts.push('\n'); return }
    if (node.tagName === 'IMG') { parts.push(node.getAttribute('alt') ?? ''); return }
    const block = ['P', 'DIV', 'LI', 'SECTION', 'ARTICLE'].includes(node.tagName)
    if (block) parts.push('\n')
    for (const child of node.childNodes) visit(child)
    if (block) parts.push('\n')
  }
  if (root) visit(root)
  return parts.join('').split('\n').map(line => line.replace(/[ \t ]+/g, ' ').trim()).filter(Boolean).join('\n')
}

/** 微博的 created_at（例如 Sat Nov 22 20:15:00 +0800 2026）写成带时区的 ISO 时间。
 * @param {unknown} value created_at 原文。
 * @returns {string|undefined} 例如 2026-11-22T20:15:00+08:00；格式不认识时原样返回，空值为 undefined。
 */
function weiboTime(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const match = /^[A-Za-z]{3} ([A-Za-z]{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/.exec(value.trim())
  if (!match || !MONTHS[match[1]]) return value.trim()
  return `${match[9]}-${MONTHS[match[1]]}-${match[2].padStart(2, '0')}T${match[3]}:${match[4]}:${match[5]}${match[6]}${match[7]}:${match[8]}`
}

/** 毫秒时间戳写成系统时区的 ISO 时间，带系统时区的时差（小红书的 time 字段；系统时区是新加坡时写 +08:00）。 */
function localTime(ms) {
  if (!(Number.isFinite(ms) && ms > 0)) return undefined
  const offset = -new Date(ms).getTimezoneOffset(), minutes = Math.abs(offset)
  const clock = new Date(ms + offset * 60000).toISOString().replace(/\.\d{3}Z$/, '')
  return `${clock}${offset < 0 ? '-' : '+'}${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

const httpUrl = value => typeof value === 'string' && /^https?:\/\//i.test(value) ? value : undefined
const unique = values => [...new Set(values.filter(Boolean))]
const pathOf = url => { try { return new URL(url).pathname.replace(/\/+$/, '') } catch { return '' /* 渲染器没给最终网址时不用页面元素兜底。 */ } }
const under = (host, domains) => domains.some(domain => host === domain || host.endsWith(`.${domain}`))

/** 解析渲染后的 HTML。空的 HTML（例如在某一跳停下、没有加载页面）和没有任何元素的 HTML（只有文字、注释或残缺的标签）没有可判断的内容，返回 undefined：
 * linkedom 解析这种 HTML 得到的文档没有根元素，读 body 会抛 TypeError。 */
function documentOf(html) {
  if (typeof html !== 'string') return undefined
  const { document } = parseHTML(html)
  return document.documentElement ? document : undefined
}

/** 从渲染后的微博移动页取请求的那一条微博：先读页面自带的 $render_data，核对 status 的 id、mid、bid；没有页面数据、最终网址又仍是 /status/<id> 或 /detail/<id> 时读页面元素。
 * @param {string} html 渲染后的 HTML。
 * @param {{id?:string,url?:string}} [request] 请求的微博 ID（mid 或 bid）和最终网址；不给 id 时不核对。
 * @returns {Post|undefined} 不是请求的那一条，或者没有正文也没有图片时为 undefined。
 */
export function extractWeibo(html, { id, url } = {}, getDoc = () => documentOf(html)) {
  const ids = id ? weiboIds(id) : undefined
  const status = weiboStatus(html)
  if (status) return !ids || [status.id, status.idstr, status.mid, status.bid].some(value => value !== undefined && ids.includes(String(value))) ? weiboFromStatus(status) : undefined
  if (ids) {
    const match = /^\/(?:status|detail)\/([0-9A-Za-z]+)$/.exec(pathOf(url))
    if (!match || !ids.includes(match[1])) return undefined
  }
  const document = getDoc()
  return document && weiboFromPage(document)
}

function weiboStatus(html) {
  const match = typeof html === 'string' && /\$render_data\s*=\s*(\[[\s\S]*?\])\s*\[\s*0\s*\]\s*\|\|\s*\{\s*\}/.exec(html)
  if (!match) return undefined
  let status
  try { status = JSON.parse(match[1])?.[0]?.status } catch { return undefined /* 页面数据不是 JSON 时按没有页面数据处理。 */ }
  return status && typeof status === 'object' ? status : undefined
}

function weiboFromStatus(status) {
  const notes = []
  let text = htmlText(status.longText?.longTextContent ?? status.text)
  if (status.isLongText && !status.longText?.longTextContent) {
    text = text.replace(/\s*(?:\.\.\.|…)?\s*全文$/, '')
    notes.push('这是长微博，只读取了页面上显示的部分。')
  }
  if (status.page_info?.type === 'video') notes.push('这条微博含视频，只读取了文字和图片，未读取视频。')
  const pictures = list => unique((Array.isArray(list) ? list : []).map(picture => httpUrl(picture?.large?.url) ?? httpUrl(picture?.url)))
  const quoted = status.retweeted_status && typeof status.retweeted_status === 'object'
    ? { text: htmlText(status.retweeted_status.text), images: pictures(status.retweeted_status.pics), author: stringOf(status.retweeted_status.user?.screen_name) } : undefined
  const post = { text, images: pictures(status.pics), notes, author: stringOf(status.user?.screen_name), published: weiboTime(status.created_at), ...(quoted && (quoted.text || quoted.images.length) ? { quoted } : {}) }
  return post.text || post.images.length || post.quoted ? post : undefined
}

function weiboFromPage(document) {
  const own = document.querySelector('.weibo-og') ?? document.querySelector('.weibo-main') ?? document
  const textNode = own.querySelector('.weibo-text')
  if (!textNode) return undefined
  const images = element => unique([...(element?.querySelectorAll('.weibo-media-wraps img, .m-img-box img') ?? [])].map(image => httpUrl(image.getAttribute('src'))))
  const repost = document.querySelector('.weibo-rp')
  const quotedText = nodeText(repost?.querySelector('.weibo-text'))
  const post = {
    text: nodeText(textNode), images: images(own), notes: [],
    author: stringOf(document.querySelector('.weibo-top .m-text-box h3, .m-text-box h3')?.textContent),
    published: stringOf(document.querySelector('.weibo-top .time, .m-text-box .time')?.textContent),
    ...(repost && (quotedText || images(repost).length) ? { quoted: { text: quotedText, images: images(repost) } } : {}),
  }
  return post.text || post.images.length ? post : undefined
}

/** 小红书页面自带的 window.__INITIAL_STATE__；没有或解析不了时为 undefined。 */
function xiaohongshuState(document) {
  for (const script of document.querySelectorAll('script')) {
    const text = script.textContent, at = text.indexOf('__INITIAL_STATE__')
    if (at < 0) continue
    const start = text.indexOf('=', at)
    if (start < 0) continue
    const json = text.slice(start + 1).trim().replace(/;\s*$/, '')
    try { return JSON.parse(json) } catch { /* 部分页面数据含 JavaScript 的 undefined。 */ }
    // 先完整匹配字符串（含转义字符），只替换属性值或数组元素位置的 undefined。
    const compatible = json.replace(/"(?:\\.|[^"\\])*"|([:,\[]\s*)undefined(?=\s*[,}\]])/g,
      (match, prefix) => prefix ? prefix + 'null' : match)
    try { return JSON.parse(compatible) } catch { /* 这一段脚本不是页面数据，继续找下一段。 */ }
  }
  return undefined
}

/** 小红书页面数据写着没有登录（user.loggedIn 为 false）：盖着登录墙的内容不读，按需要登录停下。
 * @param {string} html 渲染后的 HTML。
 * @returns {boolean} 页面数据里 user.loggedIn 明确为 false 时为 true。
 */
export function xiaohongshuLoggedOut(html) {
  const document = documentOf(html)
  return Boolean(document) && xiaohongshuState(document)?.user?.loggedIn === false
}

function extractXiaohongshuFromDoc(document, state, { id, url } = {}) {
  if (!document) return undefined
  const map = state?.note?.noteDetailMap
  if (map && typeof map === 'object') {
    const entry = !id ? Object.values(map).find(value => value?.note) : map[id] ?? (state.note.currentNoteId === id ? Object.values(map).find(value => value?.note?.noteId === id) : undefined)
    const note = entry?.note
    if (!note || typeof note !== 'object' || (id && note.noteId !== undefined && String(note.noteId).toLowerCase() !== id)) return undefined
    return xiaohongshuFromNote(note)
  }
  if (id && !new RegExp(`^/(?:explore|discovery/item|user/profile/[0-9A-Za-z]+)/${id}$`, 'i').test(pathOf(url))) return undefined
  return xiaohongshuFromPage(document)
}

/** 从渲染后的小红书笔记页取请求的那一篇笔记：页面数据里只认 noteDetailMap[<id>]，或 currentNoteId 就是这篇时的那一条；没有页面数据、最终网址又仍是这篇笔记时读页面元素。
 * @param {string} html 渲染后的 HTML。
 * @param {{id?:string,url?:string}} [request] 请求的笔记 ID 和最终网址；不给 id 时不核对。
 * @returns {Post|undefined} 不是请求的那一篇，或者没有标题、正文和图片时为 undefined。
 */
export function extractXiaohongshu(html, request = {}) {
  const document = documentOf(html)
  return document && extractXiaohongshuFromDoc(document, xiaohongshuState(document), request)
}

function xiaohongshuFromNote(note) {
  const images = unique((Array.isArray(note.imageList) ? note.imageList : []).map(image => httpUrl(image?.urlDefault) ?? httpUrl(image?.url)
    ?? httpUrl((Array.isArray(image?.infoList) ? image.infoList : []).find(info => info?.imageScene === 'WB_DFT')?.url) ?? httpUrl(image?.urlPre)))
  const post = {
    title: stringOf(note.title), text: xiaohongshuText(note.desc), images,
    notes: note.type === 'video' ? ['这是视频笔记，只读取了文字和封面，未读取视频。'] : [],
    author: stringOf(note.user?.nickname ?? note.user?.nickName), published: localTime(Number(note.time)),
  }
  return post.title || post.text || post.images.length ? post : undefined
}

function xiaohongshuFromPage(document) {
  const title = stringOf(document.querySelector('#detail-title')?.textContent)
  const text = nodeText(document.querySelector('#detail-desc'))
  const images = unique([...document.querySelectorAll('.note-slider-img, .swiper-slide img')].map(image => httpUrl(image.getAttribute('src'))))
  const post = {
    title, text: xiaohongshuText(text), images, notes: [],
    author: stringOf(document.querySelector('.author-wrapper .username, .author .username, .author-container .name')?.textContent),
    published: stringOf(document.querySelector('.note-content .date, .bottom-container .date')?.textContent),
  }
  return post.title || post.text || post.images.length ? post : undefined
}

/** 小红书正文里的话题写成「#旅行[话题]#」，去掉「[话题]#」这层标记。 */
function xiaohongshuText(value) {
  return typeof value === 'string' ? value.replace(/\[话题\]#/g, '').split('\n').map(line => line.trim()).filter(Boolean).join('\n') : ''
}

function stringOf(value) {
  return typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : undefined
}

/** 微博的账号主机：weibo.com、weibo.cn、sina.com.cn、sina.cn 下名字里有 passport 或 login 一节的主机，例如 passport.weibo.com、visitor.passport.weibo.cn、login.sina.com.cn。 */
function weiboAccountHost(host) {
  const parent = WEIBO_ACCOUNT_PARENTS.find(domain => host.endsWith(`.${domain}`))
  return Boolean(parent) && host.slice(0, -parent.length - 1).split('.').some(label => label === 'passport' || label === 'login')
}

/** 账号主机上放行的单点登录中转端点（用已有的登录状态换 Cookie，不要求用户操作）：/sso/crossdomain、/crossdomain 开头的地址，以及 login.sina.com.cn/sso/login.php。 */
function weiboRelay(host, path) {
  return /^\/(?:sso\/)?crossdomain/.test(path) || (host === 'login.sina.com.cn' && path === '/sso/login.php')
}

/** 打开过程中的一跳网址是不是认得出的登录页、访客页、验证页或删除提示页。
 * 微博：账号主机（见 weiboAccountHost）上除列出的单点登录中转端点（见 weiboRelay）以外的地址都按需要登录；weibo.com、weibo.cn、sina.com.cn、sina.cn 下路径里有 signin、signup、login、visitor 的地址（单条微博的网址除外）也按需要登录。
 * 小红书：路径含 captcha 是验证页；/website-login、/login 是登录页，/404 是删除提示，这两种的 error_msg 带「安全」「异常」「验证」「风控」时按验证或风控。
 * @param {'weibo'|'xiaohongshu'} site 网站。
 * @param {string} address 这一跳的网址。
 * @returns {string|undefined} social_login（含访客页：Cookie 副本没有登录状态）、social_challenge、social_deleted；看不出来时为 undefined。
 */
export function hopBarrier(site, address) {
  let url
  try { url = new URL(address) } catch { return undefined /* 不是网址的一跳（例如 about:blank）不判。 */ }
  const host = url.hostname.toLowerCase().replace(/\.$/, ''), path = url.pathname.toLowerCase()
  if (site === 'weibo') {
    if (weiboAccountHost(host)) return weiboRelay(host, path) ? undefined : 'social_login'
    if (under(host, WEIBO_ACCOUNT_PARENTS) && WEIBO_ACCOUNT_WORDS.test(path) && !matchPost(url)) return 'social_login'
  }
  if (site === 'xiaohongshu' && under(host, OWN_DOMAINS.xiaohongshu)) {
    if (path.includes('captcha')) return 'social_challenge'
    const risky = RISK_MESSAGE.test(url.searchParams.get('error_msg') ?? '')
    if (path.startsWith('/website-login') || path.startsWith('/login')) return risky ? 'social_challenge' : 'social_login'
    if (path.startsWith('/404')) return risky ? 'social_challenge' : 'social_deleted'
  }
  return undefined
}

/** 带 Cookie 读取时的一跳：认得出的登录、访客、验证和删除提示页按 hopBarrier；此外主框架离开网站自己的域名（微博另外放行 login.sina.com.cn 上的单点登录中转）就是未能识别的跳转。
 * @param {'weibo'|'xiaohongshu'} site 网站。
 * @param {string} address 这一跳的网址。
 * @returns {string|undefined} hopBarrier 的原因，或 social_redirect（按这条链接记）；不是 http、https 网址或没有问题时为 undefined。
 */
export function cookieHopBarrier(site, address) {
  const known = hopBarrier(site, address)
  if (known) return known
  let url
  try { url = new URL(address) } catch { return undefined /* 不是网址的一跳不判，hopBarrier 同样不判。 */ }
  if (!/^https?:$/.test(url.protocol)) return undefined
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  return under(host, OWN_DOMAINS[site]) || (site === 'weibo' && SSO_RELAY_HOSTS.includes(host)) ? undefined : 'social_redirect'
}

/** 主文档的状态码对应的停止原因；403 有页面时先看页面文字，「暂无查看权限」这类按内容已删除（单条链接）处理，空的 HTML 不解析。
 * @param {number|undefined} status 主文档的 HTTP 状态码。
 * @param {string} [html] 页面 HTML。
 * @returns {string|undefined} social_login、social_challenge、social_deleted 或 http_<状态码>；小于 400 时为 undefined。
 */
export function statusBarrier(status, html) {
  if (!Number.isInteger(status) || status < 400) return undefined
  const document = status === 403 ? documentOf(html) : undefined
  if (document && DELETED_TEXT.test(pageText(document))) return 'social_deleted'
  return STATUS_REASONS[status] ?? `http_${status}`
}

function pageText(document) {
  return `${document.querySelector('title')?.textContent ?? ''}\n${nodeText(document.body)}`
}

function pageBarrierOf(document) {
  if (!document) return undefined
  const text = pageText(document)
  const marked = [...document.querySelectorAll('[id], [class], iframe[src]')].some(element => CHALLENGE_MARKER.test(['id', 'class', ...(element.tagName === 'IFRAME' ? ['src'] : [])].map(name => element.getAttribute(name) ?? '').join(' ')))
  if (marked || CHALLENGE_TEXT.test(text)) return 'social_challenge'
  if (DELETED_TEXT.test(text)) return 'social_deleted'
  if ([...document.querySelectorAll('input')].some(input => input.getAttribute('type')?.toLowerCase() === 'password') || LOGIN_TEXT.test(text)) return 'social_login'
  return undefined
}

/** 页面上取不到内容时，按页面文字和元素判断是验证页或风控页、内容已删除的提示，还是登录页。元素只看 id、class 和 iframe 的地址，不看引用的脚本。
 * @param {string} [html] 渲染后的 HTML。
 * @returns {string|undefined} social_challenge、social_deleted 或 social_login；看不出来或 HTML 为空时为 undefined。
 */
export function pageBarrier(html) {
  return pageBarrierOf(documentOf(html))
}

/** 一条微博或一篇笔记写成网页读取用的 Page：正文是 sec1，转发的原微博是 sec2，图片按顺序是 img1、img2……
 * @param {'weibo'|'xiaohongshu'} site 网站。
 * @param {Post} post 取到的内容。
 * @param {string} url 页面网址。
 * @returns {object} extract.js 的 Page 结构，site 是网站的中文名。
 */
export function socialPage(site, post, url) {
  const name = SOCIAL_NAMES[site]
  const title = post.title ?? (site === 'weibo' ? (post.author ? `${post.author}的微博` : '微博') : post.text.split('\n')[0].slice(0, 40) || '小红书笔记')
  const images = [], sections = []
  const section = (heading, text, sources, label) => {
    const id = `sec${sections.length + 1}`
    const ids = sources.map(src => {
      const image = { id: `img${images.length + 1}`, src, alt: `${label} ${images.length + 1}`, section: id }
      images.push(image)
      return image.id
    })
    sections.push({ id, level: 1, heading, text, images: ids })
  }
  section('正文', post.text, post.images, '配图')
  if (post.quoted) section(post.quoted.author ? `转发的原微博（${post.quoted.author}）` : '转发的原微博', post.quoted.text, post.quoted.images, '原微博配图')
  const text = sections.map(item => `${item.heading}\n${item.text}`.trim()).join('\n')
  const markdown = [`# ${title}`, '', ...[post.author && `作者：${post.author}`, post.published && `发布时间：${post.published}`, `来源：${name} ${url}`].filter(Boolean), '',
    ...sections.flatMap(item => [`## ${item.heading}`, '', ...(item.text ? [item.text, ''] : []), ...item.images.map(id => images.find(image => image.id === id)).map(image => `![${image.alt}](${image.src})`), ''])].join('\n').trim() + '\n'
  return { title, ...(post.author ? { byline: post.author } : {}), ...(post.published ? { published: post.published } : {}), site: name, lang: 'zh-CN', markdown, text, chars: text.length, sections, images }
}

/** Cookie 副本文件的版本：设备、inode、大小和修改时间；文件换过以后需要登录的停止记录不再算数。不读文件内容。 */
async function fileVersion(file) {
  const info = await stat(file)
  return [info.dev, info.ino, info.size, info.mtimeMs].join(':')
}

/** 等待 ms 毫秒；取消时抛出取消原因。 */
async function pause(ms, signal) {
  try { await delay(ms, undefined, signal ? { signal } : {}) }
  catch (error) { if (signal?.aborted) throw signal.reason; throw error }
}

function abortable(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

const abortLike = (error, ...signals) => signals.some(signal => signal?.aborted) || ['blocked_url', 'ABORT_ERR'].includes(error.code) || error.name === 'AbortError'
  || (error.code === 'too_large' && !STATUS_REASONS[error.httpStatus])

/** 停止记录：存在 store（数据目录，两个入口共用），本进程里另记一份，存储写不进去时本进程照样不再请求。键区分大小写。
 * 需要登录的记录带当时的 Cookie 副本文件版本，换了文件就不算数；验证、风控、删除、认不出和超时保留满 days 天。
 */
function createStops({ store, now, days }) {
  const held = new Map()
  const fileKey = key => `stop-${createHash('sha256').update(key).digest('hex')}`
  const usable = (value, cookie) => Boolean(value) && [...SITE_STOPS, ...LINK_STOPS].includes(value.reason) && Number.isFinite(value.at)
    && value.at <= now() && now() - value.at < days * DAY && !(value.reason === 'social_login' && value.cookie !== cookie)
  return {
    /** 返回第一条还有效的记录；存储读不了时抛错（调用方按 social_record_unreadable 停下，不发请求）。 */
    async check(keys, cookie) {
      for (const key of keys) {
        if (usable(held.get(key), cookie)) return held.get(key)
        const raw = await store.read(fileKey(key))
        if (raw === undefined) continue
        let value
        try { value = JSON.parse(raw) } catch { continue /* 损坏的记录按没有处理，下一次停下时覆盖。 */ }
        if (usable(value, cookie)) { held.set(key, value); return value }
      }
      return undefined
    },
    /** 先在本进程里记下，再写存储；写不进去时返回 false。 */
    async record(keys, { reason, cookie }) {
      const value = { version: 1, reason, at: now(), ...(cookie === undefined ? {} : { cookie }) }
      for (const key of keys) held.set(key, value)
      try {
        for (const key of keys) await store.write(fileKey(key), JSON.stringify(value))
        return true
      } catch {
        return false
      }
    },
  }
}

/** 建微博、小红书读取。多个进程共用 store 时必须给同一个 withLock，否则只在本进程内限速和串行。
 * @param {{config:object,fetcher:object,chrome:object,store:object,withLock?:Function,now?:()=>number,readCookies?:Function,cookieVersion?:Function,sleep?:Function}} options 完整配置、守卫请求器（只查 xhslink.com 短链的跳转）、无头 Chrome、停止记录和限速计数共用的 FileStore（数据目录）、跨进程锁（数据目录），以及测试可注入的时钟、Cookie 副本读取、文件版本和等待。
 * @returns {{read:Function,blocked:Function,challenged:Function}} read(url, plan, scope) 返回网页读取记录（rung 是 weibo 或 xiaohongshu），停下时报 fetch_failed，带 attempts 和 socialSite；blocked(site) 在网站一级有停止记录时报同样的错误；challenged(site) 把其他读取方式碰到的验证页记在网站上。
 */
export function createSocial({ config, fetcher, chrome, store, withLock, now = Date.now, readCookies = readCookieCopy, cookieVersion = fileVersion, sleep = pause }) {
  const settings = config.web.social, days = Math.max(config.web.siteMemoryDays, SOCIAL_STOP_MIN_DAYS)
  const stops = createStops({ store, now, days })
  const tails = new Map()

  /** 同一网站在本进程里排队，前一条读完（或取消）后才开始下一条。 */
  function serially(site, signal, task) {
    const previous = tails.get(site) ?? Promise.resolve()
    let release
    const turn = new Promise(resolve => { release = resolve })
    const tail = previous.then(() => turn)
    tails.set(site, tail)
    void tail.then(() => { if (tails.get(site) === tail) tails.delete(site) })
    return abortable(previous, signal).then(task).finally(release)
  }

  /** 每分钟的读取次数到了上限就等到最早的一次满一分钟，再记下这一次。计数文件读不了或已损坏时从严：按额度已满等满一分钟，再重新计数。
   * @returns {Promise<{waited:number,strict:boolean}>} 等了多少毫秒，以及是不是因为计数读不了而等。
   */
  async function reserve(site, signal) {
    let waited = 0
    for (;;) {
      signal?.throwIfAborted()
      let times
      try {
        const raw = await store.read(`rate-${site}`)
        const value = raw === undefined ? { version: 1, times: [] } : JSON.parse(raw)
        if (value?.version !== 1 || !Array.isArray(value.times)) throw Error('限速计数无效')
        times = value.times
      } catch {
        await sleep(MINUTE, signal)
        // 写不进去时照样读取：已经等满一分钟，这一分钟里不会超过额度。
        await store.write(`rate-${site}`, JSON.stringify({ version: 1, times: [now()] })).catch(() => {})
        return { waited: waited + MINUTE, strict: true }
      }
      const at = now()
      times = times.filter(time => Number.isFinite(time) && time <= at && at - time < MINUTE).sort((a, b) => a - b)
      if (times.length < settings.maxPerMinute) {
        await store.write(`rate-${site}`, JSON.stringify({ version: 1, times: [...times, at] }))
        return { waited, strict: false }
      }
      const wait = Math.max(1, times[times.length - settings.maxPerMinute] + MINUTE - at)
      await sleep(wait, signal)
      waited += wait
    }
  }

  /** 排到队、拿到跨进程文件锁后，先跑 check（记下的停止原因），再限速，然后在锁里读取，所以同一网站不会同时读两条。 */
  function gate(site, signal, check, work) {
    const locked = async active => {
      await check()
      const rate = await reserve(site, active)
      // 其他读取方式可在限速等待期间记下网站停读。
      await check()
      active?.throwIfAborted()
      return work(active, rate)
    }
    return serially(site, signal, () => withLock ? withLock(`web-social-${site}`, signal, locked, { waitMs: Infinity }) : locked(signal))
  }

  /** 按链接记的键：微博按 mid、bid 两种 ID 都记，笔记按笔记 ID，没查过跳转的短链按短链。 */
  function linkKeys(site, post) {
    if (!post.id) return post.code ? [`social:${site}:short:${post.code}`] : []
    const ids = site === 'weibo' ? unique([post.id, ...weiboIds(post.id)]) : [post.id]
    return ids.map(id => `social:${site}:post:${id}`)
  }

  /** Cookie 副本文件的版本；没登记或读不了时为 undefined。 */
  const versionOf = file => (file ? cookieVersion(file).catch(() => undefined) : Promise.resolve(undefined))

  /** 只查 xhslink.com 短链的跳转（不带 Cookie、不读正文），跳到小红书笔记网址为止；跳到登录页、验证页或删除提示页按对应原因停下，跳到别处报 social_short_link。 */
  async function resolveShortLink(post, signal, { stop, fail, check }) {
    let current = post.shortUrl
    for (let hop = 0; hop <= config.web.maxRedirects; hop++) {
      if (hop) await check(matchPost(new URL(current)))
      signal?.throwIfAborted()
      let response
      try { response = await fetcher.get(current, { headersOnly: true, followRedirects: false, signal }) }
      catch (error) {
        if (abortLike(error, signal)) throw error
        const reason = statusBarrier(error.httpStatus)
        if (reason) await stop(reason, { status: error.httpStatus })
        fail(['timeout', 'network_error'].includes(error.webReason) ? error.webReason : 'request_failed')
      }
      const reason = statusBarrier(response.status, response.html)
      if (reason) await stop(reason, { status: response.status })
      if (!response.location) fail('social_short_link', { status: response.status })
      const next = new URL(response.location), note = matchPost(next)
      if (note?.site === 'xiaohongshu' && note.pageUrl) return note
      const barrier = hopBarrier('xiaohongshu', next.href)
      if (barrier) await stop(barrier)
      if (!/^(?:www\.)?xhslink\.com$/i.test(next.hostname)) fail('social_short_link', { status: response.status })
      current = next.href
    }
    fail('too_many_redirects')
  }

  return {
    /** @param {URL} url 要读取的网址（plan.post 已从它识别出来）。
     * @param {{site:string,post:object}} plan planSocial 的结果（take 为 true）。
     * @param {{signal?:AbortSignal,progress?:Function}} scope 取消信号和进度回调。
     * @returns {Promise<object>} 网页读取记录。
     */
    async read(url, plan, { signal, progress = () => {} } = {}) {
      const { site } = plan, host = SOCIAL_PAGE_HOSTS[site], siteKey = `social:${site}`
      let post = plan.post
      const visited = new Set(linkKeys(site, post))
      const began = now()
      progress({ stage: 'web', rung: site })
      const fail = (reason, extra = {}) => { throw socialFailure(site, reason, { ...extra, days, ms: Math.max(0, now() - began) }) }
      const file = cookieFileFor(config, host)
      let cookies
      try { cookies = await readCookies(file) } catch { fail('cookie_unreadable') }
      signal?.throwIfAborted()
      // 只看域名和到期时间：该网站没有一个没过期的 Cookie 时，请求只会得到登录页，不发送。
      const live = cookies.filter(cookie => (cookie.hostOnly ? host === cookie.domain : host === cookie.domain || host.endsWith(`.${cookie.domain}`)) && (cookie.expires === 0 || cookie.expires * 1000 > now()))
      if (!live.length) fail('social_cookie_expired')
      const version = await versionOf(file)
      const remembered = async keys => {
        let hit
        try { hit = await stops.check(keys, version) } catch { fail('social_record_unreadable') }
        if (hit) fail(hit.reason, { remembered: hit })
      }
      /** 记下停止原因再报错：需要登录、验证和风控记在网站上，删除、认不出、超时和未能识别的跳转记在这条链接上。
       * 小红书链接没有 xsec_token（或取值为空）时，平台可能只是拒绝了不完整的链接：需要登录和按链接记的原因都不记，只提示改用完整链接。 */
      const stop = async (reason, { status } = {}) => {
        const noToken = site === 'xiaohongshu' && Boolean(post.pageUrl) && (reason === 'social_login' || LINK_STOPS.includes(reason)) && !new URL(post.pageUrl).searchParams.get('xsec_token')
        const keys = noToken ? [] : SITE_STOPS.includes(reason) ? [siteKey] : LINK_STOPS.includes(reason) ? (post.shortUrl ? [...visited] : linkKeys(site, post)) : []
        const saved = keys.length ? await stops.record(keys, { reason, cookie: version }) : true
        fail(reason, { status, stored: keys.length > 0, unsaved: !saved, noToken })
      }
      const isStop = reason => SITE_STOPS.includes(reason) || LINK_STOPS.includes(reason)
      const check = (current = post) => {
        for (const key of linkKeys(site, current)) visited.add(key)
        return remembered([siteKey, ...visited])
      }
      await check()
      return gate(site, signal, check, async (active, rate) => {
        if (post.shortUrl) {
          post = await resolveShortLink(post, active, { stop, fail, check })
          await check()
          active?.throwIfAborted()
        }
        let response, timedOut = false
        try {
          // 每一个导航请求在发出之前先判：主框架去登录页、访客页、验证页或跳出网站，子框架（iframe）去登录页、访客页、验证页，就取消并在这一跳停下，那个页面不加载、它的脚本不运行。
          // 子框架不按跳出网站判：页面里嵌别的网站的框架是常事。
          const stopAt = (hop, { mainFrame }) => Boolean(mainFrame ? cookieHopBarrier(site, hop) : hopBarrier(site, hop))
          response = await chrome.render(post.pageUrl, { signal: active, cookies, cookieScope: cookieScopeFor(config, host), stopAt })
        } catch (error) {
          if (abortLike(error, active, signal)) throw error
          // 超时时渲染器交回已加载的部分：先判每一跳，再判它的状态码和页面，再取内容。
          if (error.webReason === 'timeout' && error.partial) { response = { ...error.partial, status: error.httpStatus ?? error.partial.status }; timedOut = true }
          else {
            const reason = renderReason(error)
            // 主框架一个响应都没收到就超时（浏览器启动慢、网站没有应答）：没有见到任何页面，不记。
            if (reason === 'timeout' && error.responded === false) fail('timeout', { unanswered: true })
            if (isStop(reason)) await stop(reason, { status: error.httpStatus })
            fail(reason, { status: error.httpStatus, browser: BROWSER_UNAVAILABLE.includes(reason) ? error.message : undefined })
          }
        }
        active?.throwIfAborted()
        // 打开过程中的每一跳都看（含渲染器按 stopAt 停下的那一跳），不只看最后停在哪一页。
        for (const hop of [...(response.navigations ?? []), response.stoppedAt, response.url]) {
          const reason = hop && cookieHopBarrier(site, hop)
          if (reason) await stop(reason, { status: response.status })
        }
        const byStatus = statusBarrier(response.status, response.html)
        if (byStatus) { if (isStop(byStatus)) await stop(byStatus, { status: response.status }); fail(byStatus, { status: response.status }) }
        // 同一份渲染 HTML 只解析一次 DOM（小红书同时复用 __INITIAL_STATE__），避免登录检测、正文提取与障碍判断重复 parseHTML。
        let parsedDoc, hasDoc = false
        const getDoc = () => { if (!hasDoc) { parsedDoc = documentOf(response.html); hasDoc = true } return parsedDoc }
        const request = { id: post.id, url: response.url ?? post.pageUrl }
        let found
        if (site === 'xiaohongshu') {
          const doc = getDoc()
          const state = doc && xiaohongshuState(doc)
          if (state?.user?.loggedIn === false) await stop('social_login', { status: response.status })
          found = extractXiaohongshuFromDoc(doc, state, request)
        } else {
          found = extractWeibo(response.html, request, getDoc)
        }
        if (!found) await stop(pageBarrierOf(getDoc()) ?? (timedOut ? 'timeout' : 'social_extract_failed'), { status: response.status })
        const pageUrl = site === 'xiaohongshu' ? publicNoteUrl(post.pageUrl) : (response.url ?? post.pageUrl)
        const warnings = [
          ...(rate.strict ? ['限速计数无法读取，按本分钟次数已达上限处理，已等待 60 秒后读取。'] : rate.waited ? [`已按 web.social.maxPerMinute（每分钟 ${settings.maxPerMinute} 次）等待 ${Math.ceil(rate.waited / 1000)} 秒后读取。`] : []),
          ...(timedOut ? [`页面在 web.chrome.pageTimeoutSeconds（${config.web.chrome.pageTimeoutSeconds} 秒）内未加载完成，只读取了已加载的部分。`] : []),
          ...found.notes, ...(response.notes ?? []),
        ]
        return { kind: 'page', page: socialPage(site, found, pageUrl), rung: site, attempts: [{ rung: site, ok: true, ms: Math.max(0, now() - began) }], url: pageUrl, fetchedAt: now(), warnings }
      })
    },

    /** 开关开着、选了这个网站时，其他读取方式请求这个网站的任何网址之前先查网站一级的停止记录；有就报和停下时一样的错误，不发请求。
     * @param {'weibo'|'xiaohongshu'} site 网站。
     * @returns {Promise<void>} 没有停止记录时正常返回。
     */
    async blocked(site) {
      const version = await versionOf(cookieFileFor(config, SOCIAL_PAGE_HOSTS[site]))
      let hit
      try { hit = await stops.check([`social:${site}`], version) } catch { throw socialFailure(site, 'social_record_unreadable', { days, ms: 0 }) }
      if (hit) throw socialFailure(site, hit.reason, { remembered: hit, days, ms: 0 })
    },

    /** 开关开着、选了这个网站时，其他读取方式（不带 Cookie）碰到验证页也记在网站上：之后这个网站的所有网址都先停下，带 Cookie 的读取也一样。
     * @param {'weibo'|'xiaohongshu'} site 网站。
     * @returns {Promise<string>} 给模型的说明：记下了多久，或者没能写进数据目录。
     */
    async challenged(site) {
      const saved = await stops.record([`social:${site}`], { reason: 'social_challenge' })
      return `已记下这个结果，${days} 天内不再请求该网站。${saved ? '' : '停止记录未能写入数据目录，本进程内仍不再请求。'}`
    },
  }
}

/** 渲染器报错时的原因代码：主文档的状态码按 STATUS_REASONS（报错里没有页面，不再细分 403），其余按 webReason，浏览器里的其他错误记为 browser_error。 */
function renderReason(error) {
  const status = error.httpStatus
  if (Number.isInteger(status) && status >= 400 && status <= 599) return STATUS_REASONS[status] ?? `http_${status}`
  if (['timeout', 'network_error', ...BROWSER_UNAVAILABLE].includes(error.webReason)) return error.webReason
  return 'browser_error'
}

/** 停下时的报错：原因、记住了多久、用户怎么处理。不含 Cookie 和页面内容。 */
function socialFailure(site, reason, { remembered, stored, unsaved, noToken, unanswered, status, browser, days, ms }) {
  const name = SOCIAL_NAMES[site]
  const scope = SITE_STOPS.includes(reason) ? '该网站' : '这条内容'
  const lifted = reason === 'social_login' ? '；更新 Cookie 副本文件后可以重新读取' : ''
  const parts = [`${RUNG_LABELS[site]}：${rungReason(reason)}。`]
  if (remembered) parts.push(`这是 ${new Date(remembered.at).toISOString()} 记下的结果，${days} 天内不再请求${scope}${lifted}。`)
  else if (stored) parts.push(`已记下这个结果，${days} 天内不再请求${scope}${lifted}。`)
  if (unsaved) parts.push('停止记录未能写入数据目录，本进程内仍不再请求。')
  if (reason === 'social_cookie_expired' || reason === 'social_login') parts.push(`请用户在浏览器中登录${name}，重新导出 Cookie 副本（Netscape 格式），替换 web.cookies 登记的文件。`)
  if (reason === 'social_challenge') parts.push(`请用户在浏览器中打开${name}完成验证，上述期限结束后再读取；media look 不绕过验证和风控，也不换其他读取方式重试。`)
  if (unanswered) parts.push('没有收到网站的任何响应，本次结果未记录，可以稍后再次调用。')
  else if (['social_extract_failed', 'timeout', 'social_redirect'].includes(reason)) parts.push('可以请用户将页面另存为 PDF 或截图后提供。')
  if (reason === 'social_short_link') parts.push('可以改用小红书笔记页面的完整链接。')
  if (reason === 'social_record_unreadable') parts.push('请检查数据目录中的 web-social 文件夹能否读取。')
  if (reason === 'network_error') parts.push('可以稍后再次调用。')
  if (browser) parts.push(browser)
  if (noToken) parts.push('链接中没有 xsec_token 参数，小红书对这种链接可能拒绝访问，本次结果未记录；可以改用分享得到的完整链接。')
  const attempt = { rung: site, ok: false, reason, ms, ...(Number.isInteger(status) && status >= 400 ? { status } : {}), ...(remembered ? { remembered: true } : {}) }
  return Object.assign(new LookError('fetch_failed', parts.join('')), { attempts: [attempt], socialSite: site })
}
