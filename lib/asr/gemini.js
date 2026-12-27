/** Gemini 3.5 Transcribe 的 Interactions API 适配。 */
import { withGeminiFile } from '../gemini-files.js'
import { closingMarks, endsSentence } from './sentences.js'

const unspacedEnd = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\s]$/u
const unspacedStart = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\s]/u

/** 只接受 API word_info 原生标注，把同一人连续说的词合并成句：停顿超过 gapSeconds，或者遇到句末标点时另起一句。
 * 连续说话时可能几分钟都没有长停顿，只按停顿合并的话，一段音频会成为一大句，查找和说话人对齐都没有依据。
 * @param {object} body Interactions 响应。
 * @param {number} gapSeconds 合并词段的最大间隔。
 * @returns {object} 原生时间转写。
 */
export function parseGeminiTranscript(body, gapSeconds = 1) {
  if (body.status !== 'completed') throw Error('Gemini 转写未完成')
  const words = (body.steps ?? []).flatMap(step => step.content ?? []).flatMap(content => content.annotations ?? []).filter(a => a.type === 'word_info')
  const segments = []
  for (const word of words) {
    const offset = value => { if (typeof value !== 'string' || !/^\d+(?:\.\d+)?s$/.test(value)) throw Error('Gemini 时间戳格式无效'); return Number(value.slice(0, -1)) }
    const start = offset(word.start_offset), end = offset(word.end_offset)
    if (end < start || typeof word.text !== 'string' || word.speaker != null && typeof word.speaker !== 'string') throw Error('Gemini 词级标注无效')
    const speaker=word.speaker??undefined
    const last = segments.at(-1)
    const joined = last && last.speaker === speaker && start >= last.start && start - last.end <= gapSeconds
    // 后引号和后括号可能和下一个词连在一起，归入上一句。
    const closing = joined ? closingMarks(word.text) : '', text = word.text.slice(closing.length)
    if (closing) last.text += closing
    if (joined && (!text.trim() || !endsSentence(last.text, text))) {
      last.end = Math.max(last.end, end)
      const separator = !text || unspacedEnd.test(last.text) || unspacedStart.test(text) ? '' : ' '
      last.text += separator + text
    }
    else segments.push({ start, end, ...(speaker?{speaker}:{}), text: text.trimStart() })
  }
  if (!words.length && (body.steps ?? []).some(step => (step.content ?? []).some(c => c.text?.trim()))) throw Error('Gemini 返回了文字但缺少原生时间戳')
  return { timing: 'model', segments, warnings: ['Gemini 三人及以上说话人归属属于实验功能。'] }
}

/** 创建 Gemini ASR 引擎。
 * @param {object} client 共用云端客户端。
 * @returns {object} ASR 引擎。
 */
export function createGemini(client) {
  return { id: 'gemini', location: 'cloud', speakers: () => true, async transcribe(req) {
    if (req.chunk.end - req.chunk.start > 1800) throw Error('Gemini 启用时间戳或说话人分离时单段最多 30 分钟')
    return client.audio('gemini', req, 2_000_000_000, (audio, baseURL = req.config.baseURL, request = client) => {
      const runtime = baseURL === req.config.baseURL ? req.config : { ...req.config, baseURL }
      return withGeminiFile(request, runtime, audio, 'audio/wav', req.signal, async file => {
        const body = await request.json('gemini', runtime, baseURL.replace(/\/$/, '') + '/interactions', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: req.signal, body: JSON.stringify({ model: req.config.model, input: [{ type: 'audio', uri: file.uri, mime_type: 'audio/wav' }], generation_config: { transcription_config: { language_codes: req.language && req.language !== 'auto' ? [req.language] : [], mode: { type: 'verbatim', diarization_mode: 'speaker', timestamp_granularities: ['word'] } } } }) })
        return parseGeminiTranscript(body, req.config.wordGapSeconds)
      })
    }, { staged: true })
  } }
}
