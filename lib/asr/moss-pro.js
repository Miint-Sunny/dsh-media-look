/** MOSS Pro 在线语音识别，与本地 MOSS 引擎分开登记。 */
import { nativeSegments } from '../cloud.js'

/** 创建 MOSS Pro ASR 引擎。
 * @param {object} client 共用云端客户端。
 * @returns {object} ASR 引擎。
 */
export function createMossPro(client) {
  return { id: 'moss-pro', location: 'cloud', speakers: () => true, async transcribe(req) {
    if (req.chunk.end - req.chunk.start > 3600) throw Error('MOSS Pro 单段不能超过 60 分钟')
    return client.audio('moss-pro', req, 512_000_000, async (audio, baseURL = req.config.baseURL, request = client) => {
      const form = new FormData()
      form.set('file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav')
      form.set('model', req.config.model); form.set('diarize', 'true'); form.set('response_format', 'diarized_json')
      const runtime = baseURL === req.config.baseURL ? req.config : { ...req.config, baseURL }
      const body = await request.json('moss-pro', runtime, baseURL.replace(/\/$/, '') + '/audio/transcriptions', { method: 'POST', body: form, signal: req.signal })
      return { timing: 'model', segments: nativeSegments(body), warnings: req.speakers ? ['MOSS Pro 自动区分说话人，接口不接受指定人数。'] : [] }
    })
  } }
}
