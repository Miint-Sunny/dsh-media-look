/** 清单导出与模型上下文文字预算。 */
import { mergeRanges, subtractRanges } from './transcript.js'

/** 截取文字并报告省略数量。
 * @param {string} text 原文。
 * @param {number} limit 最大 Unicode 字符数。
 * @returns {object} 节选和字符计数。
 */
export function budgetText(text, limit) {
  const chars = Array.from(text)
  return { text: chars.slice(0, limit).join(''), omittedChars: Math.max(0, chars.length - limit), totalChars: chars.length }
}

/** 生成 SRT 时间码。
 * @param {number} seconds 媒体绝对时间。
 * @returns {string} HH:MM:SS,mmm。
 */
export function timecode(seconds) {
  const ms = Math.round(seconds * 1000)
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`
}

/** 从唯一清单导出文本格式；时间轴保留时间精度，转写稿和 SRT 只使用读者需要的信息。
 * @param {object} manifest 已完成或部分完成的清单。
 * @returns {{json:string,markdown:string,srt:string,transcript?:string}} 三种既有导出；有转写时另含逐字稿底稿。
 */
export function exportTimeline(manifest) {
  const timing = manifest.transcript?.timing ?? 'chunk'
  const segments = manifest.transcript?.segments ?? []
  const english = isEnglish(manifest)
  const speakers = speakerLabels(segments, english)
  const gaps = exportGaps(manifest)
  const hasHours = manifest.source?.durationSec > 3600 || segments.some(s => s.end > 3600) || gaps.some(g => g.end > 3600)
  const entries = gaps.length ? byStart([...segments, ...gaps.map(gap => gapMarker(gap, english, hasHours))]) : segments
  const rows = [...audioRows(manifest), ...visualRows(manifest)].sort((a,b)=>a.start-b.start).map(row=>row.text)
  const alignment = manifest.transcript?.speakerAlignment
  const speakerNote = !alignment ? '说话人编号只在各自分段内有效。'
    : alignment.boundaries?.some(boundary => boundary.inferred) ? '说话人编号已按相邻分段重叠部分的句子统一。两人对话中，若某个分段边界只能对齐一人，另一人按排除法确定。同一说话人仍可能有多个编号。'
      : '说话人编号已按相邻分段重叠部分的句子统一，同一说话人可能有多个编号。'
  return {
    json: JSON.stringify(manifest, null, 2) + '\n',
    markdown: `# 媒体时间轴\n\n时间来源：${timing}。${speakerNote}\n\n${rows.join('\n\n')}\n\n警告：${(manifest.warnings ?? []).join('；') || '无'}\n`,
    srt: entries.map((s, i) => {
      const label = speakers.get(s.speaker)
      const speaker = speakers.size > 1 && label ? `${label}${english ? ': ' : '：'}` : ''
      return `${i + 1}\n${timecode(s.start)} --> ${timecode(s.end)}\n${speaker}${s.text}\n`
    }).join('\n'),
    ...(manifest.transcript ? { transcript: exportTranscript(manifest, speakers, english, entries, hasHours) } : {}),
  }
}

/** 不从两句之间的停顿推断缺口。旧稿没有分段时间时只使用明确记录的缺口。 */
function exportGaps({ source, transcript }) {
  if (!transcript) return []
  const timed = s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.start < s.end
  const chunks = (transcript.chunks ?? []).filter(timed)
  const gaps = (transcript.gaps ?? []).filter(timed)
  const end = source?.durationSec ?? [...chunks, ...gaps].reduce((last, s) => Math.max(last, s.end), 0)
  if (!end || (!chunks.length && !gaps.length)) return []
  const failed = mergeRanges(0, end, chunks.filter(c => c.status === 'failed'))
  const unprocessed = chunks.length ? subtractRanges(0, end, [...chunks, ...gaps]) : []
  // 失败分段通常也有一条缺口记录，每个时段只标一次。
  const incomplete = mergeRanges(0, end, gaps).flatMap(g => subtractRanges(g.start, g.end, failed))
  return [...unprocessed, ...failed.map(r => ({ ...r, failed: true })), ...incomplete.map(r => ({ ...r, attempted: true }))]
}

/** 缺口只写处理状态和核对办法，不把引擎的诊断信息写入字幕。 */
function gapMarker({ start, end, failed, attempted }, english, hasHours) {
  const stamp = seconds => {
    const ms = Math.round(seconds * 1000)
    return transcriptTimestamp(Math.floor(ms / 1000), hasHours) + (ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0') : '')
  }
  const range = `${stamp(start)}–${stamp(end)}`
  const reason = failed ? (english ? 'Transcription failed. Check the engine and retry.' : '转写失败，请检查引擎后重试。')
    : attempted ? (english ? 'Speech recognition was incomplete. Check the audio.' : '未能完整识别，请核对原音轨。')
      : (english ? 'Audio not processed. Transcribe this range.' : '尚未处理，请转写此时段。')
  const text = english ? `[Not transcribed ${range}] ${reason}` : `[未转写 ${range}] ${reason}`
  return { start, end, text, gap: true }
}

/** 把引擎内部说话人编号按首次发言顺序换成读者标签；未知编号不占用公开序号。 */
function speakerLabels(segments, english) {
  const labels = new Map()
  for (const segment of byStart(segments)) {
    if (!segment.speaker || labels.has(segment.speaker)) continue
    labels.set(segment.speaker, english ? `Speaker ${labels.size + 1}` : `说话人 ${labels.size + 1}`)
  }
  return labels
}

function isEnglish(manifest) {
  const language = manifest.transcript?.language ?? ''
  if (language && !/^auto$/i.test(language)) return /^en(?:-|$)/i.test(language)
  const text = (manifest.transcript?.segments ?? []).map(segment => segment.text).join('\n')
  return /[A-Za-z]/.test(text) && !/\p{Script=Han}/u.test(text)
}

function byStart(segments) {
  return [...segments].sort((a, b) => a.start - b.start || a.end - b.end)
}

/** 生成不含编者内容和校对记录的逐字稿底稿。 */
function exportTranscript(manifest, speakers, english, entries, hasHours) {
  const source = manifest.source ?? {}, transcript = manifest.transcript
  const now = new Date(), transcribed = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const fields = [
    ['title', source.title],
    ['source', source.url ?? source.path],
    // 时长和 look 结果的抬头一样四舍五入；段首时间是开始时间，向下取整。
    ['duration', Number.isFinite(source.durationSec) ? `"${transcriptTimestamp(Math.round(source.durationSec), hasHours)}"` : undefined],
    ['language', transcript.language],
    ['type', english ? 'verbatim' : '逐字稿'],
    ['engine', successfulEngines(transcript)],
    ['transcribed', transcribed],
  ].filter(([, value]) => value !== undefined && value !== null && value !== '')
  const frontMatter = `---\n${fields.map(([key, value]) => `${key}: ${key === 'duration' ? value : yamlScalar(value)}`).join('\n')}\n---`
  const fallbackTitle = english ? 'Verbatim transcript' : '逐字稿'
  const title = String(source.title || fallbackTitle).replace(/[\s\p{Cc}]+/gu, ' ').trim() || fallbackTitle
  const note = english
    ? '> Verbatim transcript: every recognized word retained, with only paragraph, timestamp, and speaker-label formatting added. Timestamps use media time.'
    : '> 逐字稿：保留识别出的每个词，只加分段、时间戳和说话人标签。时间为媒体时间。'
  const introduction = !entries.some(s => s.gap) ? note : english
    ? '> Incomplete transcript. Check the marked time ranges against the original audio. Timestamps use media time.'
    : '> 转写不完整。请对照原音轨核查标为“未转写”的时段。时间为媒体时间。'
  const gemini = successfulEngines(transcript)?.split('、').includes('gemini')
  const body = transcriptParagraphs(entries, speakers, english, hasHours, gemini)
  return `${frontMatter}\n\n# ${title}\n\n${introduction}\n\n## ${english ? 'Transcript' : '正文'}\n\n${body}\n`
}

function successfulEngines(transcript) {
  if (!Array.isArray(transcript.chunks)) return transcript.engine
  const engines = [...new Set(transcript.chunks.filter(chunk => chunk.status === 'ok' && chunk.engine).map(chunk => chunk.engine))]
  return engines.length ? engines.join('、') : undefined
}

/** YAML 普通标量可能被误读或含特殊写法时用 JSON 双引号；YAML 接受同一语法。 */
function yamlScalar(value) {
  const text = String(value)
  const plain = text.trim() === text && !/\p{Cc}/u.test(text) && !/^[?:,\[\]{}#&*!|>'"%@`-]/.test(text) && !/:\s|\s#/.test(text) && !/^(?:~|null|true|false|yes|no|on|off|[-+]?(?:\d+(?:\.\d*)?|\.\d+))$/i.test(text)
  return plain ? text : JSON.stringify(text)
}

function transcriptParagraphs(segments, speakers, english, hasHours, gemini) {
  const multiple = speakers.size > 1
  // Gemini 转写按句断开，中文和日文以外的句子之间加空格。其他引擎的底稿保持原样。
  const separator = english || (gemini && !segments.some(s => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s.gap ? '' : s.text))) ? ' ' : ''
  let previous
  return paragraphGroups(segments).map(paragraph => {
    if (paragraph.gap) return paragraph.text
    const labelled = previous === undefined || multiple && paragraph.speaker !== previous
    previous = paragraph.speaker
    const label = speakers.get(paragraph.speaker)
    const speaker = labelled && label ? `**${label}${english ? ':' : '：'}** ` : ''
    return `[${transcriptTimestamp(paragraph.start, hasHours)}] ${speaker}${paragraph.parts.join(separator)}`
  }).join('\n\n')
}

/** 合并不跨说话人或句子边界的完整识别分段；单个分段自身过长时保留其原始边界。 */
function paragraphGroups(segments) {
  const groups = []
  let current
  for (const segment of byStart(segments)) {
    if (segment.gap) {
      if (current) groups.push(current)
      groups.push(segment)
      current = undefined
      continue
    }
    const speaker = segment.speaker ?? '', sentences = sentenceCount(segment.text)
    if (current) {
      const duration = current.end - current.start
      const reached = duration >= 30 && current.sentences >= 3 || duration >= 90 || current.sentences >= 5
      const exceeded = segment.end - current.start > 90 || current.sentences + sentences > 5
      if (current.speaker !== speaker || reached || exceeded) {
        groups.push(current)
        current = undefined
      }
    }
    if (!current) current = { speaker, start: segment.start, end: segment.end, parts: [], sentences: 0 }
    current.end = Math.max(current.end, segment.end)
    current.parts.push(segment.text.trim())
    current.sentences += sentences
  }
  if (current) groups.push(current)
  return groups
}

function sentenceCount(text) {
  return Math.max(1, (text.match(/[。！？!?]+|\.(?:\s|$)|…(?:…)?/g) ?? []).length)
}

/** 一小时以内补成两位分钟；超过一小时时包括开头的段落也统一带小时。 */
function transcriptTimestamp(seconds, hasHours) {
  const total = Math.max(0, Math.floor(seconds)), hours = Math.floor(total / 3600)
  const minutes = Math.floor(total % 3600 / 60), secs = total % 60
  const two = value => String(value).padStart(2, '0')
  return hasHours ? `${hours}:${two(minutes)}:${two(secs)}` : `${two(Math.floor(total / 60))}:${two(secs)}`
}

function audioRows(manifest) {
  return (manifest.transcript?.segments??[]).map(s=>({start:s.start,text:`[${timecode(s.start)}–${timecode(s.end)}] [语音/${s.timing??manifest.transcript.timing}${s.speaker?'/'+s.speaker:''}] ${s.text}`}))
}
function visualRows(manifest) {
  return (manifest.visual??[]).map(s=>({start:s.start,text:`[${timecode(s.start)}–${timecode(s.end)}] [画面/${s.engine}/${s.timing??'model'}] ${s.text}`}))
}

/** 给概览的画面和对白分别留出文字空间，剩余预算共享。
 * @param {object} manifest 音画清单。
 * @param {number} limit 正文字符上限。
 * @returns {object} 两类素材节选及各自省略数量。
 */
export function overviewExcerpt(manifest, limit) {
  const audio=audioRows(manifest).map(r=>r.text).join('\n'),visual=visualRows(manifest).map(r=>r.text).join('\n')
  const visualTitle=visual?'画面要点：\n':'',audioTitle=audio?(visual?'\n\n':'')+'对白节选：\n':''
  const full=visualTitle+visual+audioTitle+audio
  const remaining=limit-Array.from(visualTitle+audioTitle).length
  if(remaining<0)return budgetText(full,limit)
  const visualLength=Array.from(visual).length,audioLength=Array.from(audio).length
  let visualBudget=Math.min(visualLength,audio?Math.ceil(remaining/2):remaining)
  const audioBudget=Math.min(audioLength,remaining-visualBudget)
  visualBudget+=Math.min(visualLength-visualBudget,remaining-visualBudget-audioBudget)
  const v=budgetText(visual,visualBudget),a=budgetText(audio,audioBudget)
  const text=visualTitle+v.text+audioTitle+a.text
  return {text,totalChars:Array.from(full).length,omittedChars:v.omittedChars+a.omittedChars,omittedVisualChars:v.omittedChars,omittedTranscriptChars:a.omittedChars}
}

/** 计算已处理区间以外的时间；画面点采样之间仍属于未逐帧观察区间。
 * @param {number|null} duration 媒体时长。
 * @param {object[]} covered 已处理区间或时间点。
 * @returns {object[]} 没有覆盖的半开区间。
 */
export function uncoveredIntervals(duration, covered) {
  if (duration == null) return []
  const result=[];let cursor=0
  for(const span of [...covered].sort((a,b)=>a.start-b.start)){
    const start=Math.max(0,Math.min(duration,span.start)),end=Math.max(start,Math.min(duration,span.end))
    if(start>cursor)result.push({start:cursor,end:start})
    cursor=Math.max(cursor,end)
  }
  if(cursor<duration)result.push({start:cursor,end:duration})
  return result
}
