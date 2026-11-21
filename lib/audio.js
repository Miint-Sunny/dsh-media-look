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
 * 超出分段末尾不到 tolerance 秒的时间截到分段末尾；超出更多就判整段结果无效。
 * @param {object} result 引擎结果。
 * @param {object} chunk 当前媒体分段。
 * @param {number} [tolerance] 允许超出分段末尾的秒数。
 * @returns {object} 偏移后的结果。
 */
export function offsetTranscript(result, chunk, tolerance = 0.25) {
  if (!['model', 'chunk', 'estimated'].includes(result.timing) || !Array.isArray(result.segments)) throw Error('语音引擎返回了无效时间来源或段列表')
  const segments = result.segments.map(s => {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end < s.start || s.end > chunk.end - chunk.start + tolerance || typeof s.text !== 'string') throw Error('语音引擎返回了无效时间或文字')
    return { start: Math.min(chunk.end, chunk.start + s.start), end: Math.min(chunk.end, chunk.start + s.end), text: s.text, ...(s.speaker ? { speaker: `c${chunk.index}:${s.speaker}` } : {}), ...(result.engine ? { engine: result.engine, timing: result.timing } : {}), chunk: chunk.index }
  })
  return { ...result, segments }
}
