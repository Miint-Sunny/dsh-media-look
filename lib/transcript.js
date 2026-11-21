/** 清单里转写的覆盖计算与按时间窗口合并。所有时间是媒体绝对秒数。 */

const byTime = (a, b) => a.start - b.start || a.end - b.end
const seconds = value => `${Math.round(value * 10) / 10} 秒`

/** [start, end) 里没有被 spans 覆盖的部分。
 * @param {number} start 区间开始。
 * @param {number} end 区间结束。
 * @param {Array<{start:number,end:number}>} spans 已覆盖的区间，可以重叠、无序。
 * @returns {Array<{start:number,end:number}>} 按时间排列的未覆盖区间。
 */
export function subtractRanges(start, end, spans) {
  const result = []
  let cursor = start
  for (const span of [...spans].sort(byTime)) {
    if (span.end <= cursor) continue
    if (span.start >= end) break
    if (span.start > cursor) result.push({ start: cursor, end: span.start })
    cursor = span.end
    if (cursor >= end) break
  }
  if (cursor < end) result.push({ start: cursor, end })
  return result
}

/** 去掉每一项落在 [start, end) 里的部分，窗口外的部分原样保留，跨窗口的项会拆成两段。
 * @param {object[]} items 带 start、end 的分段或缺失区间。
 * @param {number} start 窗口开始。
 * @param {number} end 窗口结束。
 * @returns {object[]} 窗口以外的部分。
 */
export function clipRanges(items, start, end) {
  const kept = []
  for (const item of items) {
    if (item.end <= start || item.start >= end) { kept.push(item); continue }
    if (item.start < start) kept.push({ ...item, end: start })
    if (item.end > end) kept.push({ ...item, start: end })
  }
  return kept
}

/** 请求窗口里还没有识别结果的时间段：识别成功或判为静音的分段算覆盖，其中记录的缺失区间不算。
 * 不足 minSeconds 的零碎区间忽略。
 * @param {object|undefined} transcript 清单里的转写。
 * @param {number} start 窗口开始。
 * @param {number} end 窗口结束。
 * @param {number} [minSeconds] 最短的区间。
 * @returns {Array<{start:number,end:number}>} 未读取的区间。
 */
export function missingRanges(transcript, start, end, minSeconds = 0.25) {
  return unreadRanges(transcript, transcript?.gaps, start, end, minSeconds)
}

/** 识别计划要补跑的时间段：同 missingRanges，但已重新识别过一次（retried）的缺失区间不再自动补跑。
 * 失败分段不受此限：分段失败多是提供方暂时出错，再次调用会重试。
 * @param {object|undefined} transcript 清单里的转写。
 * @param {number} start 窗口开始。
 * @param {number} end 窗口结束。
 * @param {number} [minSeconds] 最短的待识别区间。
 * @returns {Array<{start:number,end:number}>} 需要识别的区间。
 */
export function pendingRanges(transcript, start, end, minSeconds = 0.25) {
  return unreadRanges(transcript, transcript?.gaps.filter(gap => !gap.retried), start, end, minSeconds)
}

function unreadRanges(transcript, gaps, start, end, minSeconds) {
  if (!transcript) return [{ start, end }]
  const covered = transcript.chunks.filter(c => c.status === 'ok' || c.status === 'silent')
  const ranges = [...subtractRanges(start, end, covered), ...gaps]
    .map(range => ({ start: Math.max(start, range.start), end: Math.min(end, range.end) }))
    .filter(range => range.end > range.start).sort(byTime)
  const unread = []
  for (const range of ranges) {
    const previous = unread.at(-1)
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end)
    else unread.push(range)
  }
  return unread.filter(range => range.end - range.start >= minSeconds)
}

/** 本次识别里与已记录缺失区间重叠的缺失区间标为 retried：这些时段已重新识别过一次，之后的调用不再自动补跑。
 * @param {object[]} gaps 本次识别记录的缺失区间。
 * @param {object[]} recorded 识别前清单里已有的缺失区间。
 * @returns {object[]} 标记后的缺失区间。
 */
export function markRetriedGaps(gaps, recorded) {
  return gaps.map(gap => recorded.some(old => old.start < gap.end && gap.start < old.end) ? { ...gap, retried: true } : gap)
}

/** 窗口里的转写是否完整：全部覆盖，没有失败分段，也没有缺失区间。
 * @param {object|undefined} transcript 清单里的转写。
 * @param {number} start 窗口开始。
 * @param {number|null} end 窗口结束；时长未知时为 null。
 * @returns {boolean} 完整时为 true。
 */
export function transcriptComplete(transcript, start, end) {
  if (!transcript || end == null) return false
  const overlaps = item => item.end > start && item.start < end
  return !missingRanges(transcript, start, end).length && !transcript.chunks.some(c => c.status === 'failed' && overlaps(c)) && !transcript.gaps.some(overlaps)
}

/** 用一次识别的结果替换窗口里的旧结果，窗口以外的分段、句子和缺失区间保留。
 * 句子按中点归属：中点落在窗口里的旧句子被替换。窗口覆盖整段媒体时，转写的引擎、模型和语言改成这次的。
 * @param {object|undefined} previous 已有转写。
 * @param {object} run 本次识别：engine、model、language、window、chunks、segments、gaps。
 * @param {number|null} durationSec 媒体时长。
 * @returns {object} 合并后的转写。
 */
export function mergeTranscript(previous, run, durationSec) {
  const { start, end } = run.window
  const whole = start <= 0 && durationSec != null && end >= durationSec
  if (!previous || whole) return finish({ engine: run.engine, model: run.model, language: run.language, chunks: run.chunks, segments: run.segments, gaps: run.gaps })
  const inside = s => { const middle = (s.start + s.end) / 2; return middle >= start && middle < end }
  return finish({
    engine: previous.engine, model: previous.model, language: previous.language,
    chunks: [...clipRanges(previous.chunks, start, end), ...run.chunks],
    segments: [...previous.segments.filter(s => !inside(s)), ...run.segments],
    gaps: [...clipRanges(previous.gaps, start, end), ...run.gaps],
  })
}

function finish(transcript) {
  const segments = [...transcript.segments].sort(byTime)
  const timings = new Set(segments.map(s => s.timing).filter(Boolean))
  return {
    ...transcript,
    timing: timings.size === 1 ? [...timings][0] : 'chunk',
    enginesUsed: [...new Set(transcript.chunks.filter(c => c.engine).map(c => c.engine))],
    chunks: [...transcript.chunks].sort(byTime),
    segments,
    gaps: [...transcript.gaps].sort(byTime),
  }
}

/** 由失败分段生成的警告；每次识别后据此重写清单里以「语音分段」开头的警告。
 * @param {object} transcript 清单里的转写。
 * @returns {string[]} 警告。
 */
export function failureWarnings(transcript) {
  return transcript.chunks.filter(c => c.status === 'failed').map(c => `语音分段 ${seconds(c.start)}–${seconds(c.end)} 失败：${c.error ?? '原因未记录'}`)
}
