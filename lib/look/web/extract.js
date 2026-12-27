/** 从已经取得的 HTML 提取正文、位置和图片；不请求页面中的资源。大网页要连续计算几秒，读取流程经 page.js 在解析线程里调用。 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const parseHTML = html => require('linkedom').parseHTML(html)

const BLOCKS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'LI', 'MAIN', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL'])
const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'])
const LOGIN = /登录|登入|\blog\s*in\b|\bsign\s*in\b/i
const CHALLENGE_TEXT = /captcha|验证码|驗證碼|安全验证|安全驗證|人机验证|人機驗證|are\s+you\s+a\s+robot/i
const CHALLENGE_MARKER = /(?:^|[\s/_-])(?:cf-chl|challenge-platform|(?:re|h)?captcha)(?:$|[\s/_-])/i
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))(?:\s*!important)?\s*(?:;|$)/i
const STRONG_CHALLENGE_TAGS = new Set(['SCRIPT', 'IFRAME', 'FORM', 'INPUT'])
// 在 Defuddle 原地改动 DOM 之前记下访问限制信号；classifyPage 收到同一份 html 时直接复用，不再二次 parseHTML。
const PAGE_SIGNALS = Symbol('page-signals')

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
  const { Defuddle } = await import('defuddle/node')
  const { document } = parseHTML(html)
  const signals = inspectDocumentSignals(document)
  const result = await Defuddle(document, url, { separateMarkdown: true, useAsync: false })
  const content = parseHTML(`<html><body>${result.content}</body></html>`).document.body
  const { sections, images } = sectionContent(content, url)
  const text = sectionsText(sections)
  const page = {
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
  Object.defineProperty(page, PAGE_SIGNALS, { value: { html, signals } })
  return page
}

const sectionsText = sections => sections.map(section => [section.level ? section.heading : '', section.text].filter(Boolean).join('\n')).filter(Boolean).join('\n')

/** 取整页的可见文字，不识别正文范围，会带上导航和页脚。只在 extractPage 超过时限时使用。 */
function extractWholePage(html, url) {
  const { document } = parseHTML(html)
  const signals = inspectDocumentSignals(document)
  const { sections, images } = sectionContent(document.querySelector('body') ?? document.documentElement, url, node => SKIP_TEXT_TAGS.has(node.tagName) || selfHidden(node))
  const text = sectionsText(sections), lang = document.documentElement?.getAttribute('lang')
  const page = {
    title: document.querySelector('title')?.textContent.trim() ?? '',
    ...(lang ? { lang } : {}),
    markdown: sections.map(section => [section.level ? `${'#'.repeat(section.level)} ${section.heading}` : '', section.text].filter(Boolean).join('\n\n')).filter(Boolean).join('\n\n'),
    text, chars: text.length, sections, images,
  }
  Object.defineProperty(page, PAGE_SIGNALS, { value: { html, signals } })
  return page
}

/** 提取正文并判断访问限制，在解析线程里运行。
 * @param {{html:string,url:string,status:number,minTextChars:number,plain?:boolean}} input plain 为真时取整页文字。
 * @returns {Promise<{page:Page,classified:{ok:boolean,reason?:string}}>} 正文和 classifyPage 的判断。
 */
export async function readPage({ html, url, status, minTextChars, plain = false }) {
  const page = plain ? extractWholePage(html, url) : await extractPage(html, url)
  return { page, classified: classifyPage({ status, html, page, minTextChars }) }
}

/**
 * 判断当前响应是否已有可读正文。HTTP 错误优先；文字提示只在正文过短时生效。
 * 密码框按 hidden、aria-hidden 和内联样式判断可见性，不执行页面脚本。
 * @param {{status?:number, html:string, page:Page, minTextChars:number}} input 响应与提取结果。
 * @returns {{ok:true}|{ok:false, reason:string}} 失败原因为 http_<状态码>、login、challenge、paywall 或 too_short。
 */
export function classifyPage({ status, html, page, minTextChars }) {
  if (status >= 400 && status < 600) return { ok: false, reason: `http_${status}` }
  const cached = page?.[PAGE_SIGNALS]
  const signals = cached && cached.html === html ? cached.signals : inspectDocumentSignals(parseHTML(html).document)
  const barrier = barrierFromSignals(signals, page, minTextChars)
  if (barrier) return { ok: false, reason: barrier }
  return page.chars < minTextChars ? { ok: false, reason: 'too_short' } : { ok: true }
}

/** 在原始文档尚未被 Defuddle 改写前提取访问限制判定所需的信号。 */
function inspectDocumentSignals(document) {
  const rawText = visibleText(document)
  let challengeStrong = false, challengeAny = false
  for (const element of document.querySelectorAll('[id], [class], script[src], iframe[src]')) {
    if (!isVisible(element)) continue
    if (!CHALLENGE_MARKER.test(['id', 'class', 'src'].map(name => element.getAttribute(name) ?? '').join(' '))) continue
    challengeAny = true
    if (STRONG_CHALLENGE_TAGS.has(element.tagName)) { challengeStrong = true; break }
  }
  const paid = [...document.querySelectorAll('[itemprop="isAccessibleForFree"], script[type="application/ld+json"]')].some(element => element.tagName === 'SCRIPT'
    ? /"isAccessibleForFree"\s*:\s*(?:false|"false")/i.test(element.textContent)
    : (element.getAttribute('content') ?? element.textContent).trim().toLowerCase() === 'false')
    || [...document.querySelectorAll('[data-paywall], [id], [class]')].some(element => isVisible(element) && (
      (element.hasAttribute('data-paywall') && !['false', '0', 'none'].includes(element.getAttribute('data-paywall').toLowerCase()))
      || /(?:^|\s)(?:paywall|subscription-wall)(?:$|\s)/i.test(`${element.id} ${element.className}`)))
  const password = [...document.querySelectorAll('input')].some(element => element.getAttribute('type')?.toLowerCase() === 'password' && isVisible(element))
  return { rawText, challengeStrong, challengeAny, paid, password }
}

function barrierFromSignals(signals, page, minTextChars, errorPage = false) {
  const short = page.chars < minTextChars
  const text = `${page.title}\n${page.text}\n${signals.rawText}`
  const challenge = signals.challengeStrong || ((short || errorPage) && signals.challengeAny)
  if (challenge || (short && CHALLENGE_TEXT.test(text)) || (errorPage && CHALLENGE_TEXT.test(page.title))) return 'challenge'
  if (signals.paid || (short && /订阅后(?:继续|阅读)|付费(?:阅读|解锁)|subscribe\s+to\s+(?:continue|read)|subscription\s+required/i.test(text))) return 'paywall'
  if (signals.password || (short && LOGIN.test(text))) return 'login'
}

function sectionContent(content, url, skipped = () => false) {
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
    if (node.nodeType !== 1 || skipped(node)) return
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

  if (content) visit(content)
  if (!entries.length) startSection(0, '正文')
  for (const entry of entries) entry.section.text = entry.chunks.join('').split('\n').map(line => line.trim()).filter(Boolean).join('\n')
  return { sections: entries.map(entry => entry.section), images }
}

function selfHidden(element) {
  return element.hasAttribute('hidden')
    || element.getAttribute('aria-hidden')?.toLowerCase() === 'true'
    || HIDDEN_STYLE.test(element.getAttribute('style') ?? '')
}

function isVisible(element) {
  for (let node = element; node?.nodeType === 1; node = node.parentElement) {
    if (selfHidden(node)) return false
  }
  return true
}

function visibleText(element) {
  if (!element) return ''
  // 入口若为子树节点先校验其祖先；向下遍历时祖先已保证可见，每节点只查自身，复杂度为 O(N)。
  if (element.nodeType === 1 && !isVisible(element)) return ''
  const parts = []
  const walk = node => {
    if (node.nodeType === 3) { parts.push(node.textContent); return }
    if (node.nodeType === 1 && (SKIP_TEXT_TAGS.has(node.tagName) || selfHidden(node))) return
    // 与原来每层 childNodes.map(...).join(' ') 一致：空节点和隐藏节点仍占一个位置。
    let first = true
    for (const child of node.childNodes) {
      if (!first) parts.push(' ')
      first = false
      if (child.nodeType === 1 || child.nodeType === 3) walk(child)
    }
  }
  walk(element)
  return parts.join('')
}

/** 即使HTTP错误也检查访问限制标记；不执行脚本，不把登录/验证/付费页交给第三方回退。
 * @param {string} html 已解码的响应正文。
 * @param {number} minTextChars 短正文的判断阈值。
 * @returns {string|undefined} login、challenge、paywall 或无标记。
 */
export function detectAccessBarrier(html, minTextChars) {
  const { document } = parseHTML(html)
  const signals = inspectDocumentSignals(document)
  const text = signals.rawText
  return barrierFromSignals(signals, { title: document.querySelector('title')?.textContent ?? '', text, chars: text.length }, minTextChars, true)
}
