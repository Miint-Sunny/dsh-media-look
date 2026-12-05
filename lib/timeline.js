/** 清单导出与模型上下文文字预算。 */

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

/** 从唯一清单导出文本格式；SRT 也保留时间精度标注。
 * @param {object} manifest 已完成或部分完成的清单。
 * @returns {{json:string,markdown:string,srt:string}} 三种导出。
 */
export function exportTimeline(manifest) {
  const timing = manifest.transcript?.timing ?? 'chunk'
  const segments = manifest.transcript?.segments ?? []
  const rows = [...audioRows(manifest), ...visualRows(manifest)].sort((a,b)=>a.start-b.start).map(row=>row.text)
  const alignment = manifest.transcript?.speakerAlignment
  const speakers = !alignment ? '说话人编号只在各自分段内有效。'
    : alignment.boundaries?.some(boundary => boundary.inferred) ? '说话人编号已按相邻分段重叠部分的句子统一，两人对话中只有一人可对齐的分段边界按排除法补齐；同一说话人仍可能有多个编号。'
      : '说话人编号已按相邻分段重叠部分的句子统一，同一说话人可能有多个编号。'
  return {
    json: JSON.stringify(manifest, null, 2) + '\n',
    markdown: `# 媒体时间轴\n\n时间来源：${timing}。${speakers}\n\n${rows.join('\n\n')}\n\n警告：${(manifest.warnings ?? []).join('；') || '无'}\n`,
    srt: segments.map((s, i) => `${i + 1}\n${timecode(s.start)} --> ${timecode(s.end)}\n[${timing}${s.speaker ? '/' + s.speaker : ''}] ${s.text}\n`).join('\n'),
  }
}

function audioRows(manifest) {
  return (manifest.transcript?.segments??[]).map(s=>({start:s.start,text:`[${timecode(s.start)}–${timecode(s.end)}] [听到/${s.timing??manifest.transcript.timing}${s.speaker?'/'+s.speaker:''}] ${s.text}`}))
}
function visualRows(manifest) {
  return (manifest.visual??[]).map(s=>({start:s.start,text:`[${timecode(s.start)}–${timecode(s.end)}] [看到/${s.engine}/${s.timing??'model'}] ${s.text}`}))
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
