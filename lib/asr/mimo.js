/** MiMo 语音识别：按量计费的 key 配 api.xiaomimimo.com，Token Plan 的 key 配 token-plan-*.xiaomimimo.com，两种 key 用同一个 mimo-v2.5-asr 接口。 */
import { chunkTranscript } from '../cloud.js'

/** 创建 MiMo ASR 引擎。
 * @param {object} client 共用云端客户端。
 * @returns {object} ASR 引擎。
 */
export function createMimo(client) {
  return { id: 'mimo', location: 'cloud', async transcribe(req) {
    const language = req.language ?? 'auto'
    if (!['auto', 'zh', 'en'].includes(language)) throw Error('MiMo 的 language 参数只接受 auto、zh、en')
    return client.audio('mimo', req, 7_499_000, async (audio, baseURL = req.config.baseURL, request = client) => {
      const data = 'data:audio/wav;base64,' + audio.toString('base64')
      if (data.length > 10_000_000) throw Error('MiMo 单段音频编码后超过 10 MB，请调小 asr.mimo.chunkSeconds')
      const runtime = baseURL === req.config.baseURL ? req.config : { ...req.config, baseURL }
      const body = await request.json('mimo', runtime, baseURL.replace(/\/$/, '') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: req.signal, body: JSON.stringify({ model: req.config.model, messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data, format: 'wav' } }] }], asr_options: { language }, stream: false }) })
      const result = chunkTranscript(body.choices?.[0]?.message?.content, req.chunk.end - req.chunk.start)
      if (body.choices?.[0]?.finish_reason !== 'stop') result.warnings.push('MiMo 未正常结束生成，结果可能不完整。')
      return result
    })
  } }
}
