/** 位置写法：look 印出来，look_zoom 和 look_find 照抄。时间用秒，区域用 0 到 1 的相对坐标。 */
import { LookError } from './errors.js'

const HINT = '可用写法：12:30、12:30-13:10、p3、p3-5、s5、sec2.3、sec2.3#2（长小节的第 2 段）、img4、item3（清单中的第 3 项）、Sheet1!A1:F20，也可以在后面加 @x,y,w,h（0 到 1 的相对坐标）'
const NUMBER = String.raw`(\d+(?:\.\d+)?|\.\d+)`
const REGION = new RegExp(`^${NUMBER},${NUMBER},${NUMBER},${NUMBER}$`)
const CLOCK = String.raw`\d+(?::\d{1,2}){1,2}`
const TIME = new RegExp(`^(${CLOCK})(?:-(${CLOCK}))?(?:#([0-9]+))?$`)

/** 解析位置写法。
 * 全角符号先按 NFKC 转成半角，分隔符两边的空格去掉，表格名里的空格保留。
 * @param {string} text 位置写法。
 * @returns {object} 位置：kind 为 whole、time、page、slide、section、image 或 cells，可带 region。
 */
export function parseAnchor(text) {
  if (typeof text !== 'string') throw bad(String(text))
  // Excel 和 Numbers 的表名可含全角字符、@ 和带空格的连字符，只规整其右侧的范围写法。
  const cellRef = /^(.+)[!！]([^!！]+)$/u.exec(text.trim())
  if (cellRef) {
    const [range, ...areas] = normalize(cellRef[2]).split('@')
    if (!/^[A-Z]+\d+(?::[A-Z]+\d+)?$/i.test(range) || areas.length > 1) throw bad(text)
    const anchor = { kind: 'cells', sheet: cellRef[1].trimEnd(), range: range.toUpperCase() }
    if (areas.length) anchor.region = parseRegion(areas[0], text)
    return anchor
  }
  const normalized = normalize(text)
  const at = normalized.lastIndexOf('@')
  const base = at === -1 ? normalized : normalized.slice(0, at)
  const anchor = parseBase(base, text)
  if (at !== -1) anchor.region = parseRegion(normalized.slice(at + 1), text)
  if (anchor.kind === 'whole' && !anchor.region) throw bad(text)
  return anchor
}

/** 把位置写回规范写法。
 * @param {object} anchor parseAnchor 的结果。
 * @returns {string} 规范写法。
 */
export function formatAnchor(anchor) {
  const region = anchor.region ? formatRegion(anchor.region) : ''
  switch (anchor.kind) {
    case 'whole': return region
    case 'time': return clockText(anchor.start) + (anchor.end === undefined ? '' : '-' + clockText(anchor.end)) + (anchor.row ? '#' + anchor.row : '') + region
    case 'page': return `p${anchor.start}` + (anchor.end === undefined ? '' : `-${anchor.end}`) + region
    case 'slide': return `s${anchor.index}${region}`
    case 'section': return `sec${anchor.path.join('.')}${anchor.chunk ? '#' + anchor.chunk : ''}${region}`
    case 'image': return `img${anchor.index}${region}`
    case 'item': return `item${anchor.index}${region}`
    case 'cells': return `${anchor.sheet}!${anchor.range}${region}`
    default: throw Error(`未知的位置类型：${anchor.kind}`)
  }
}

/** 区域写法，最多三位小数，去掉尾随的零。
 * @param {{x:number,y:number,w:number,h:number}} region 相对坐标。
 * @returns {string} 形如 @0.5,0,0.5,0.4。
 */
export function formatRegion({ x, y, w, h }) {
  const axis = (origin, size) => {
    const start = Math.min(999, Math.round(origin * 1000))
    const length = Math.max(1, Math.round(size * 1000))
    // 独立四舍五入可能让边缘框越过 1，此时改从左侧覆盖原区域。
    if (start + length > 1000) {
      const left = Math.min(999, Math.floor(origin * 1000))
      return [left, 1000 - left]
    }
    return [start, length]
  }
  const [left, width] = axis(x, w)
  const [top, height] = axis(y, h)
  return '@' + [left, top, width, height].map(n => n / 1000).join(',')
}

function normalize(text) {
  return text.normalize('NFKC').trim().replace(/[–—~]/g, '-').replace(/\s*([,:@!\-.#])\s*/g, '$1')
}

function parseBase(base, original) {
  if (base === '') return { kind: 'whole' }
  const time = TIME.exec(base)
  if (time) {
    const start = seconds(time[1], original)
    const row = time[3] && positive(time[3], original)
    if (row === 1) throw bad(original)
    const anchor = { kind: 'time', start, ...(row ? { row } : {}) }
    if (time[2] === undefined) return anchor
    const end = seconds(time[2], original)
    if (end <= start) throw bad(original)
    return { ...anchor, end }
  }
  let match
  if ((match = /^p(\d+)(?:-(\d+))?$/i.exec(base))) {
    const start = positive(match[1], original)
    if (match[2] === undefined) return { kind: 'page', start }
    const end = positive(match[2], original)
    if (end <= start) throw bad(original)
    return { kind: 'page', start, end }
  }
  if ((match = /^s(\d+)$/i.exec(base))) return { kind: 'slide', index: positive(match[1], original) }
  if ((match = /^sec(\d+(?:\.\d+)*)(?:#(\d+))?$/i.exec(base))) {
    const path = match[1].split('.').map(part => positive(part, original))
    if (match[2] === undefined) return { kind: 'section', path }
    // #1 就是节本身，写成 sec2.3；续段从 #2 起。
    const chunk = positive(match[2], original)
    if (chunk < 2) throw bad(original)
    return { kind: 'section', path, chunk }
  }
  if ((match = /^img(\d+)$/i.exec(base))) return { kind: 'image', index: positive(match[1], original) }
  if ((match = /^item(\d+)$/i.exec(base))) return { kind: 'item', index: positive(match[1], original) }
  throw bad(original)
}

function parseRegion(text, original) {
  const match = REGION.exec(text)
  if (!match) throw bad(original)
  const [x, y, w, h] = match.slice(1).map(Number)
  const epsilon = 1e-9
  if (w <= 0 || h <= 0 || x + w > 1 + epsilon || y + h > 1 + epsilon) throw bad(original)
  return { x, y, w, h }
}

function seconds(text, original) {
  const parts = text.split(':').map(Number)
  if (parts.slice(1).some(part => part >= 60)) throw bad(original)
  return parts.reduce((total, part) => total * 60 + part, 0)
}

function positive(text, original) {
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < 1) throw bad(original)
  return value
}

/** 秒数写成 1:23 或 1:02:03 的时间写法；位置和概览共用。
 * @param {number} total 秒数。
 * @returns {string} 时间写法。
 */
export function clockText(total) {
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const two = value => String(value).padStart(2, '0')
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

function bad(text) {
  return new LookError('bad_anchor', `无法识别位置写法：${text}。${HINT}`)
}
