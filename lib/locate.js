/** 时间表达式与关键词定位；改写自 NOTICE 指定的 dsh-video-lens。 */

/** 解析中文序数分钟和绝对时间。
 * @param {string} query 查询文字。
 * @returns {{start:number,end:number}|null} 时间窗口或无命中。
 */
export function parseTimeQuery(query) {
  query = query.normalize('NFKC').replace(/\s*:\s*/g, ':')
  let m
  if ((m = query.match(/第\s*(\d+)\s*分钟/))) { const n = Number(m[1]); if (n < 1) throw Error('分钟序数从 1 开始'); return { start: (n - 1) * 60, end: n * 60 } }
  if ((m = query.trim().match(/^\d+(?::\d{1,2}){1,2}$/) ?? query.match(/\b\d+(?::\d{2}){1,2}\b/))) {
    const parts = m[0].split(':').map(Number)
    if (parts.slice(1).some(n => n >= 60)) throw Error('时间格式无效')
    const start = parts.reduce((value, n) => value * 60 + n, 0)
    return { start, end: start + 10 }
  }
  if ((m = query.match(/(\d+)\s*分\s*(\d+)\s*秒/))) { const n = +m[1] * 60 + +m[2]; return { start: n, end: n + 10 } }
  if ((m = query.match(/(\d+)\s*(?:分钟|分|minutes?\b|min\b)/i))) { const n = +m[1] * 60; return { start: n, end: n + 60 } }
  if ((m = query.match(/(\d+(?:\.\d+)?)\s*(?:秒|seconds?\b|sec\b)/i))) return { start: Math.max(0, +m[1] - 5), end: +m[1] + 5 }
  return null
}

/** 时间查询只依赖媒体时长。起点不在媒体内时没有可查看的时间段。 */
export function timeWindow(time, duration) {
  const end = duration == null ? time.end : Math.min(duration, time.end)
  return end > time.start ? { start: time.start, end, kind: 'time' } : undefined
}

/** 问题里不指向具体内容的常用词，先从问题里去掉，免得整体性的问题被切成零碎窗口。长词在前。 */
const HAN_STOPWORDS = ['这个视频', '这段视频', '视频里', '视频中', '为什么', '是不是', '有没有', '这个', '那个', '这些', '那些', '这里', '那里', '什么', '怎么', '怎样', '如何', '哪些', '哪个', '哪里', '多少', '几个', '是否', '视频', '音频', '主要', '讲了', '讲的', '讲述', '说了', '说的', '提到', '一下', '一共', '内容', '里面', '其中', '关于', '告诉', '总结', '概括', '介绍', '大概', '整体', '我们', '你们', '他们', '她们', '它们', '可以', '能否', '请问', '一个', '出现', '时候', '东西', '事情', '问题', '的话', '还有']
const ENGLISH_STOPWORDS = new Set(['the', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'video', 'audio', 'clip', 'does', 'did', 'about', 'this', 'that', 'these', 'those', 'there', 'their', 'they', 'them', 'is', 'are', 'was', 'were', 'be', 'been', 'do', 'in', 'on', 'of', 'to', 'and', 'or', 'it', 'its', 'for', 'with', 'from', 'by', 'as', 'at', 'an', 'say', 'says', 'said', 'talk', 'talks', 'tell', 'me', 'please', 'summary', 'summarize', 'main', 'mainly', 'overall', 'we', 'you', 'he', 'she', 'his', 'her'])

/** 问题里用来匹配的词：英文单词，加上去掉常用词以后汉字、假名片段的二到四字组合。
 * @param {string} query 调用方的问题。
 * @returns {Set<string>} 小写的匹配词。
 */
export function queryTerms(query) {
  query = query.normalize('NFKC')
  const terms = new Set((query.toLowerCase().match(/[a-z][a-z'-]+/g) ?? []).filter(word => !ENGLISH_STOPWORDS.has(word)))
  let han = query
  for (const word of HAN_STOPWORDS) han = han.split(word).join(' ')
  for (const run of han.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+/gu) ?? []) for (const size of [2, 3, 4]) for (let i = 0; i + size <= run.length; i++) terms.add(run.slice(i, i + size))
  return terms
}

/** 用问题里的词查找带时间的素材；在一半以上素材里都出现的词不参与打分。
 * @param {object} manifest 媒体清单。
 * @param {string} query 时间或内容查询。
 * @param {object} options 窗口限制。
 * @returns {object} 窗口、证据与不确定性；没有可靠命中时窗口为空。
 */
export function locate(manifest, query, { paddingSeconds = 2, maxWindowSeconds = 30, maxWindows = 4 } = {}) {
  if (typeof query !== 'string' || !query.trim()) throw Error('查询不能为空')
  const duration = manifest.source.durationSec
  const explicit = parseTimeQuery(query)
  const clamp = x => duration == null ? x : Math.min(duration, x)
  if (explicit) {
    const window = timeWindow(explicit, duration)
    const windows = window ? [window] : []
    return { windows, total: windows.length, warnings: [] }
  }
  const records = [...(manifest.transcript?.segments ?? []).map(s => ({ ...s, kind: 'heard', timing: s.timing ?? manifest.transcript.timing })), ...(manifest.visual ?? []).map(s => ({ ...s, kind: 'seen', timing: s.timing ?? 'model' }))]
  const texts = records.map(s => s.text.normalize('NFKC').toLowerCase())
  const terms = [...queryTerms(query)].filter(term => records.length < 8 || texts.filter(text => text.includes(term)).length <= records.length / 2)
  const hits = records.map((s, i) => ({ ...s, score: terms.reduce((n, t) => n + (texts[i].includes(t) ? t.length : 0), 0) })).filter(s => s.score >= 2 && Number.isFinite(s.start) && Number.isFinite(s.end)).sort((a, b) => b.score - a.score)
  const warnings = []
  const windows = hits.slice(0, maxWindows).map(s => {
    const start = Math.max(0, s.start - paddingSeconds)
    const end = clamp(Math.min(s.end + paddingSeconds, start + maxWindowSeconds))
    if (s.end - s.start > maxWindowSeconds) warnings.push('命中粗略转写段；窗口只覆盖段首，需进一步识别或查看定位。')
    return { start, end, kind: s.kind, timing: s.timing, text: s.text, score: s.score }
  })
  // 超出窗口数上限的匹配只记录起点和所在范围，不再附上对白。
  const result = { windows, total: hits.length, warnings: [...new Set(warnings)] }
  if (hits.length === windows.length) return result
  const otherStarts = [], omitted = { start: Infinity, end: 0 }
  for (let i = windows.length; i < hits.length; i++) {
    const hit = hits[i]
    otherStarts.push(hit.start)
    omitted.start = Math.min(omitted.start, hit.start)
    omitted.end = Math.max(omitted.end, hit.end)
  }
  return { ...result, otherStarts, omitted }
}
