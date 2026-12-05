/** OpenAI 音频文件转写，包括显式选择的旧 diarize 模型。 */
import { chunkTranscript, nativeSegments } from '../cloud.js'

/** 创建 OpenAI ASR 引擎。
 * @param {object} client 共用云端客户端。
 * @returns {object} ASR 引擎。
 */
export function createOpenai(client) {
  return { id: 'openai', location: 'cloud', speakers: config => config.model === 'gpt-4o-transcribe-diarize', async transcribe(req) {
    return client.audio('openai', req, 25_000_000, async (audio, baseURL = req.config.baseURL, request = client) => {
      const diarize = req.config.model === 'gpt-4o-transcribe-diarize'
      const form = new FormData()
      form.set('file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav')
      form.set('model', req.config.model)
      form.set('response_format', diarize ? 'diarized_json' : 'json')
      if (diarize) form.set('chunking_strategy', 'auto')
      if (req.language && req.language !== 'auto') form.set(req.config.model.startsWith('gpt-transcribe') ? 'languages[]' : 'language', req.language)
      const runtime = baseURL === req.config.baseURL ? req.config : { ...req.config, baseURL }
      const body = await request.json('openai', runtime, baseURL.replace(/\/$/, '') + '/audio/transcriptions', { method: 'POST', body: form, signal: req.signal })
      return diarize ? { timing: 'model', segments: nativeSegments(body), warnings: ['gpt-4o-transcribe-diarize 已弃用，官方计划于 2027-02-26 停用。'] } : chunkTranscript(body.text, req.chunk.end - req.chunk.start)
    })
  } }
}
