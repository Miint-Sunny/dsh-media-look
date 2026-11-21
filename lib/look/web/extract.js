/** 从已经取得的 HTML 提取正文、位置和图片；不请求页面中的资源。 */
import { Defuddle } from 'defuddle/node'
import { parseHTML } from 'linkedom'

const BLOCKS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'LI', 'MAIN', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL'])
const LOGIN = /登录|登入|\blog\s*in\b|\bsign\s*in\b/i
const CHALLENGE_TEXT = /captcha|验证码|驗證碼|安全验证|安全驗證|人机验证|人機驗證|are\s+you\s+a\s+robot/i
const CHALLENGE_MARKER = /(?:^|[\s/_-])(?:cf-chl|challenge-platform|(?:re|h)?captcha)(?:$|[\s/_-])/i

/**
 * @typedef {{id:string, level:number, heading:string, text:string, images:string[]}} Section
 * @typedef {{id:string, src:string, alt:string, section:string}} Img
 * @typedef {{title:string, byline?:string, published?:string, site?:string, lang?:string, markdown:string, text:string, chars:number, sections:Section[], images:Img[]}} Page
 */

/**
 * 提取清洗后的正文。无标题正文和首个标题前的导言使用 level 为 0 的「正文」节。
 * 每节只含下一个标题之前的文字；子节的文字不重复放进父节。
 * @param {string} html 已解码的页面 HTML。
 * @param {string} url 页面的最终网址，用于解析相对地址。
 * @returns {Promise<Page>} 元数据、Markdown、纯文本及按文中顺序排列的位置。
 */
export async function extractPage(html, url) {
  const { document } = parseHTML(html)
  const result = await Defuddle(document, url, { separateMarkdown: true, useAsync: false })
  const content = parseHTML(`<html><body>${result.content}</body></html>`).document.body
  const { sections, images } = sectionContent(content, url)
  const text = sections.map(section => [section.level ? section.heading : '', section.text].filter(Boolean).join('\n')).filter(Boolean).join('\n')
  return {
    title: result.title,
    ...(result.author ? { byline: result.author } : {}),
    ...(result.published ? { published: result.published } : {}),
    ...(result.site ? { site: result.site } : {}),
    ...(result.language ? { lang: result.language } : {}),
    markdown: result.contentMarkdown ?? '',
    text,
    chars: text.length,
    sections,
    images,
  }
}

/**
 * 判断当前响应是否已有可读正文。HTTP 错误优先；文字提示只在正文过短时生效。
 * 密码框按 hidden、aria-hidden 和内联样式判断可见性，不执行页面脚本。
 * @param {{status?:number, html:string, page:Page, minTextChars:number}} input 响应与提取结果。
 * @returns {{ok:true}|{ok:false, reason:string}} 失败原因为 http_<状态码>、login、challenge、paywall 或 too_short。
 */
export function classifyPage({ status, html, page, minTextChars }) {
  if (status >= 400 && status < 600) return { ok: false, reason: `http_${status}` }
  const { document } = parseHTML(html)
  const barrier = accessBarrier(document, page, minTextChars)
  if (barrier) return { ok: false, reason: barrier }
  return page.chars < minTextChars ? { ok: false, reason: 'too_short' } : { ok: true }
}

function accessBarrier(document, page, minTextChars, errorPage = false) {
  const short = page.chars < minTextChars
  const text = `${page.title}\n${page.text}\n${visibleText(document)}`
  const challenge = [...document.querySelectorAll('[id], [class], script[src], iframe[src]')].some(element => {
    if (!isVisible(element)) return false
    if (!short && !errorPage && !['SCRIPT', 'IFRAME', 'FORM', 'INPUT'].includes(element.tagName)) return false
    return CHALLENGE_MARKER.test(['id', 'class', 'src'].map(name => element.getAttribute(name) ?? '').join(' '))
  })
  if (challenge || (short && CHALLENGE_TEXT.test(text)) || (errorPage && CHALLENGE_TEXT.test(page.title))) return 'challenge'
  const paid = [...document.querySelectorAll('[itemprop="isAccessibleForFree"], script[type="application/ld+json"]')].some(element => element.tagName === 'SCRIPT'
    ? /"isAccessibleForFree"\s*:\s*(?:false|"false")/i.test(element.textContent)
    : (element.getAttribute('content') ?? element.textContent).trim().toLowerCase() === 'false')
    || [...document.querySelectorAll('[data-paywall], [id], [class]')].some(element => isVisible(element) && (
      (element.hasAttribute('data-paywall') && !['false', '0', 'none'].includes(element.getAttribute('data-paywall').toLowerCase()))
      || /(?:^|\s)(?:paywall|subscription-wall)(?:$|\s)/i.test(`${element.id} ${element.className}`)))
  if (paid || (short && /订阅后(?:继续|阅读)|付费(?:阅读|解锁)|subscribe\s+to\s+(?:continue|read)|subscription\s+required/i.test(text))) return 'paywall'
  const password = [...document.querySelectorAll('input')].some(element => element.getAttribute('type')?.toLowerCase() === 'password' && isVisible(element))
  if (password || (short && LOGIN.test(text))) return 'login'
}

function sectionContent(content, url) {
  const entries = []
  const images = []
  const parents = []
  let rootCount = 0
  let current

  function startSection(level, heading) {
    while (parents.length && parents.at(-1).level >= level) parents.pop()
    const parent = parents.at(-1)
    const id = parent ? `${parent.id}.${++parent.children}` : `sec${++rootCount}`
    current = { section: { id, level, heading, text: '', images: [] }, chunks: [] }
    entries.push(current)
    if (level) parents.push({ id, level, children: 0 })
  }

  function append(text) {
    if (!current && !text.trim()) return
    if (!current) startSection(0, '正文')
    current.chunks.push(text)
  }

  function visit(node) {
    if (node.nodeType === 3) {
      append(node.textContent.replace(/\s+/g, ' '))
      return
    }
    if (node.nodeType !== 1) return
    if (/^H[1-6]$/.test(node.tagName)) {
      startSection(Number(node.tagName[1]), node.textContent.replace(/\s+/g, ' ').trim())
      return
    }
    if (node.tagName === 'IMG') {
      const source = node.getAttribute('src')
      if (!source) return
      let src
      try { src = new URL(source, url).href } catch { return }
      if (!current) startSection(0, '正文')
      const id = `img${images.length + 1}`
      images.push({ id, src, alt: node.getAttribute('alt') ?? '', section: current.section.id })
      current.section.images.push(id)
      return
    }
    const block = BLOCKS.has(node.tagName)
    if (block || node.tagName === 'BR') append('\n')
    for (const child of node.childNodes) visit(child)
    if (block) append('\n')
  }

  visit(content)
  if (!entries.length) startSection(0, '正文')
  for (const entry of entries) entry.section.text = entry.chunks.join('').split('\n').map(line => line.trim()).filter(Boolean).join('\n')
  return { sections: entries.map(entry => entry.section), images }
}

function isVisible(element) {
  for (let node = element; node?.nodeType === 1; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden')?.toLowerCase() === 'true') return false
    if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))(?:\s*!important)?\s*(?:;|$)/i.test(node.getAttribute('style') ?? '')) return false
  }
  return true
}

function visibleText(element) {
  if (!element || !isVisible(element)) return ''
  if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(element.tagName)) return ''
  return [...element.childNodes].map(node => node.nodeType === 3 ? node.textContent : node.nodeType === 1 ? visibleText(node) : '').join(' ')
}

/** 即使HTTP错误也检查访问限制标记；不执行脚本，不把登录/验证/付费页交给第三方回退。
 * @param {string} html 已解码的响应正文。
 * @param {number} minTextChars 短正文的判断阈值。
 * @returns {string|undefined} login、challenge、paywall 或无标记。
 */
export function detectAccessBarrier(html, minTextChars) {
  const { document } = parseHTML(html)
  const text = visibleText(document)
  return accessBarrier(document, { title: document.querySelector('title')?.textContent ?? '', text, chars: text.length }, minTextChars, true)
}
