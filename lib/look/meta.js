/** DSH 工具卡片读的界面数据，存在工具结果的 meta.look 里；模型和 MCP 入口都看不到。
 * 由 LookResult 投影而来：标题拆成类型和各项，图片只留位置和尺寸。素材不进来，卡片的「查看原始结果」从工具结果的正文里取。
 * 读取方式（网页的 steps，音视频和文档的 read 与 coverage）、目录、命中、已保存的文件等结构化字段来自结果的 ui 字段，结果没有就不出现。
 */

/** meta.look 的版本号；字段有不兼容的改动时加一，卡片按它判断能不能读。 */
export const LOOK_META_VERSION = 1

const CAP = { lines: 40, next: 20, steps: 20, read: 10, engines: 6, toc: 200, figures: 100, hits: 50, files: 10, notes: 20, text: 400 }

/** 截断过长的文字，界面数据不跟着素材一起变大。 */
const clip = text => (typeof text === 'string' && text.length > CAP.text ? text.slice(0, CAP.text - 1) + '…' : text)
const list = (items, cap) => (Array.isArray(items) ? items.slice(0, cap) : [])

/** 拆结果标题：「【类型】甲｜乙｜丙」拆成类型和各项。
 * @param {string} title 结果标题。
 * @returns {{type:string,parts:string[]}} 类型和按「｜」分开的各项。
 */
export function splitTitle(title) {
  const match = /^【([^】]*)】(.*)$/s.exec(title ?? '')
  if (!match) return { type: '', parts: title ? [title] : [] }
  return { type: match[1], parts: match[2].split('｜').map(part => part.trim()).filter(Boolean) }
}

/** 结构化字段逐项照抄并截断；未知字段不进界面数据。 */
function projectUi(ui) {
  if (!ui || typeof ui !== 'object') return {}
  const out = {}
  if (ui.steps) out.steps = list(ui.steps, CAP.steps).map(({ rung, state, reason, status, ms }) => ({ rung, state, reason, status, ms }))
  if (ui.read) out.read = list(ui.read, CAP.read).map(({ stage, state, reason, engines, segments, failed, minutes, frames, grids, route, encoding, pages, reused, auto }) =>
    ({ stage, state, reason, ...(engines ? { engines: list(engines, CAP.engines).map(({ id, cloud }) => ({ id, cloud })) } : {}), segments, failed, minutes, frames, grids, route, encoding, pages, reused, auto }))
  if (ui.coverage) out.coverage = { unit: ui.coverage.unit, done: ui.coverage.done, read: ui.coverage.read, total: ui.coverage.total, noText: ui.coverage.noText }
  if (ui.subagent) out.subagent = true
  if (ui.notes) out.notes = list(ui.notes, CAP.notes).map(clip)
  if (ui.toc) out.toc = list(ui.toc, CAP.toc).map(({ anchor, label }) => ({ anchor, label: clip(label) }))
  if (ui.figures) out.figures = list(ui.figures, CAP.figures).map(({ anchor, where, label }) => ({ anchor, where, label: clip(label) }))
  if (ui.hits) out.hits = { query: clip(ui.hits.query), total: ui.hits.items.length, items: list(ui.hits.items, CAP.hits).map(({ anchor, text }) => ({ anchor, text: clip(text) })) }
  if (ui.files) out.files = list(ui.files, CAP.files).map(({ path, role, cached, bytes }) => ({ path, role, cached, bytes }))
  if (ui.unread) out.unread = { chars: ui.unread.chars, from: ui.unread.from }
  if (ui.progress) out.progress = { stage: ui.progress.stage, done: ui.progress.done, total: ui.progress.total, rung: ui.progress.rung }
  if (ui.fetchedAt) out.fetchedAt = ui.fetchedAt
  if (ui.archive) out.archive = { timestamp: ui.archive.timestamp }
  if (ui.cache) out.cache = { minutes: ui.cache.minutes, ...(ui.cache.hit ? { hit: true } : {}) }
  if (ui.cost) out.cost = { yuan: ui.cost.yuan }
  if (ui.screen) out.screen = true
  if (ui.permission) out.permission = ui.permission
  return out
}

/** 工具结果的界面数据。投影失败时只给类型，界面数据出错不能让工具调用失败。
 * @param {object} value 工具返回的 LookResult（图片已换成附件引用）。
 * @returns {{look:object}} 可以无损写进会话的 JSON。
 */
export function lookMeta(value) {
  try {
    // 经 JSON 往返去掉 undefined 字段：DSH 拒收不能无损序列化的 meta。
    return JSON.parse(JSON.stringify({
      look: {
        v: LOOK_META_VERSION,
        kind: value.kind,
        ...(value.code ? { code: value.code } : {}),
        head: splitTitle(value.title),
        lines: list(value.lines, CAP.lines).map(clip),
        images: list(value.images, 50).map(({ label, anchor, width, height }) => ({ label, anchor, width, height })),
        next: list(value.next, CAP.next),
        elapsedMs: value.elapsedMs,
        ...(value.partial ? { partial: true } : {}),
        ...projectUi(value.ui),
      },
    }))
  } catch {
    // 循环引用或 BigInt 这类值只会来自代码错误；卡片退回只显示原始结果。
    return { look: { v: LOOK_META_VERSION, kind: typeof value?.kind === 'string' ? value.kind : 'error' } }
  }
}
