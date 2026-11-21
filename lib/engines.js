/** 两个入口共用的语音引擎：本地 MOSS、Parakeet，云端 MiMo、OpenAI、Gemini、MOSS Pro。 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createGemini } from './asr/gemini.js'
import { createMimo } from './asr/mimo.js'
import { createMossPro } from './asr/moss-pro.js'
import { createMoss } from './asr/moss.js'
import { createOpenai } from './asr/openai.js'
import { createParakeet } from './asr/parakeet.js'

/** 建全部语音引擎；调用方逐个 registerAsr。
 * @param {{io:object,config:object,cloud:object,home?:string}} options MediaLens 的 io、完整配置、云端客户端和主目录。
 * @returns {object[]} 云端引擎和当前系统支持的本机引擎。
 */
export function createAsrEngines({ io, config, cloud, home = homedir(), platform = process.platform }) {
  const remote = [createMimo, createOpenai, createGemini, createMossPro].map(create => create(cloud))
  if (platform !== 'darwin') return remote
  const expand = path => path.startsWith('~/') ? join(home, path.slice(2)) : path
  const mossDir = config.asr.moss.model === 'int5' ? join(home, 'Library/Caches/qwen3-speech/models/aufklarer/MOSS-Transcribe-Diarize-0.9B-MLX-5bit') : expand(config.asr.moss.model)
  const cacheRoot = expand(config.asr.parakeet.cacheRoot)
  return [
    createMoss({ io, modelDir: mossDir }),
    createParakeet({ io, cacheRoot, modelDir: join(cacheRoot, 'qwen3-speech/models', config.asr.parakeet.model) }),
    ...remote,
  ]
}
