/** 静音区间、段计划与引擎时间偏移。所有时间以秒为单位。 */

/** 从 ffmpeg silencedetect 诊断读出静音区间。
 * @param {string} text ffmpeg stderr。
 * @param {number} duration 媒体时长。
 * @returns {Array<{start:number,end:number}>} 有界静音区间。
 */
export function parseSilence(text, duration) {
  const spans = []; let start = null
  for (const match of text.matchAll(/silence_(start|end):\s*([\d.]+)/g)) {
    const time = Math.min(duration, Math.max(0, Number(match[2])))
    if (match[1] === 'start') start = time
    else { spans.push({ start: start ?? 0, end: time }); start = null }
  }
  if (start !== null) spans.push({ start, end: duration })
  return spans.filter(s => s.end > s.start)
}

/** 以静音中点优先切分，绝不超过引擎单段上限。
 * @param {object} spec 请求窗口、单段上限和静音区间。
 * @returns {object[]} 连续覆盖窗口的段清单。
 */
export function planChunks({ start = 0, end, chunkSeconds, silence = [], searchSeconds = 5 }) {
  if (![start, end, chunkSeconds, searchSeconds].every(Number.isFinite) || start < 0 || end <= start || chunkSeconds <= 0 || searchSeconds < 0) throw Error('无效分段时间；识别需要已知的正时长')
  const chunks = []; let cursor = start
  while (cursor < end) {
    let cut = Math.min(end, cursor + chunkSeconds)
    if (cut < end) {
      const mids = silence.map(s => (s.start + s.end) / 2).filter(x => x >= cut - searchSeconds && x <= cut && x > cursor)
      if (mids.length) cut = Math.max(...mids)
    }
    const silent = silence.some(s => s.start <= cursor && s.end >= cut)
    chunks.push({ index: chunks.length, start: cursor, end: cut, status: silent ? 'silent' : 'pending' })
    cursor = cut
  }
  return chunks
}

/** 校验引擎段内时间，转成媒体绝对时间并限定说话人编号作用域。
 * 开始时间不早于分段末尾的句子丢弃（分段音频里没有这一段）；结束时间超出分段末尾的截到末尾，超出不到 tolerance 秒的不提示，
 * 丢弃的和超出更多的写进 warnings（MOSS 偶尔在音频结束后多写几句）。时间不是有限数、为负或结束早于开始，或文字不是字符串时，整段结果无效。
 * @param {object} result 引擎结果。
 * @param {object} chunk 当前媒体分段。
 * @param {number} [tolerance] 超出分段末尾不提示的秒数。
 * @returns {object} 偏移后的结果。
 */
export function offsetTranscript(result, chunk, tolerance = 0.25) {
  if (!['model', 'chunk', 'estimated'].includes(result.timing) || !Array.isArray(result.segments)) throw Error('语音引擎返回了无效时间来源或段列表')
  const duration = chunk.end - chunk.start
  let dropped = 0, clipped = 0
  const segments = []
  for (const s of result.segments) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end < s.start || typeof s.text !== 'string') throw Error('语音引擎返回了无效时间或文字')
    if (s.start >= duration) { dropped += 1; continue }
    if (s.end > duration + tolerance) clipped += 1
    segments.push({ start: chunk.start + s.start, end: Math.min(chunk.end, chunk.start + s.end), text: s.text, ...(s.speaker ? { speaker: `c${chunk.index}:${s.speaker}` } : {}), ...(result.engine ? { engine: result.engine, timing: result.timing } : {}), chunk: chunk.index })
  }
  const end = `${Math.round(chunk.end * 10) / 10} 秒`
  const notes = [
    ...(dropped ? [`转写结果中有 ${dropped} 句开始于分段音频结束（${end}）之后，已丢弃`] : []),
    ...(clipped ? [`转写结果中有 ${clipped} 句的结束时间超出分段音频末尾（${end}）${tolerance} 秒以上，已截到末尾，这几句可能不准确`] : []),
  ]
  return { ...result, segments, ...(notes.length ? { warnings: [...(result.warnings ?? []), ...notes] } : {}) }
}
