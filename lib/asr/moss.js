/** speech-swift MOSS MLX 适配：仅使用已下载的本地 INT5 模型。 */
import { join } from 'node:path'
import { speechInstall } from '../look/install-hints.js'

/** MOSS 模型目录：默认是 speech 自己的缓存位置，配置里写了目录就用那个。
 * @param {string} model 配置项 asr.moss.model。
 * @param {string} home 用户主目录。
 * @returns {string} 绝对路径。
 */
export const mossModelDir = (model, home) => model === 'int5' ? join(home, 'Library/Caches/qwen3-speech/models/aufklarer/MOSS-Transcribe-Diarize-0.9B-MLX-5bit') : model.startsWith('~/') ? join(home, model.slice(2)) : model

/** 解析 CLI 已打印的结构化段；不以汇总文字伪造精确时间。
 * 没有人声时 CLI 只打印 Result 行、没有 Segments 段，按没有识别出句子处理；两者都没有才算失败。
 * @param {string} stdout speech 标准输出。
 * @param {string} stderr speech 诊断输出。
 * @returns {object} 原生时间、段和截断状态。
 */
export function parseMoss(stdout, stderr) {
  const truncated = /Warning:\s*generation stopped at/i.test(stdout + '\n' + stderr)
  const warnings = truncated ? ['MOSS 达到生成上限，结果可能截断。'] : []
  const marker = stdout.indexOf('Segments:')
  if (marker < 0) {
    if (!/^\s*Result:/m.test(stdout)) throw Error('MOSS 未返回识别结果')
    return { timing: 'model', segments: [], truncated, warnings: [...warnings, 'MOSS 没有识别出带时间的句子，可能没有人声。'] }
  }
  const segments = []
  for (const line of stdout.slice(marker + 9).split('\n')) {
    const match = line.match(/^\s*\[([\d.]+)s-([\d.]+)s\]\[([^\]]+)\]\s*(.*)$/)
    if (match) segments.push({ start: Number(match[1]), end: Number(match[2]), speaker: match[3], text: match[4].trim() })
  }
  return { timing: 'model', segments, truncated, warnings }
}

/** 创建本地 MOSS 引擎。
 * @param {object} options I/O、本地模型目录，以及目录是不是用户自己指定的。
 * @returns {object} 可登记的 ASR 引擎。
 */
export function createMoss({ io, modelDir, custom = false }) {
  const install = custom ? '请检查 asr.moss.model 指向的目录。' : speechInstall('--engine moss --backend mlx', '1 GB')
  const files = ['audio_encoder.safetensors', 'decoder.safetensors', 'tokenizer.json', 'config.json']
  return {
    id: 'moss', location: 'local', model: 'MOSS-Transcribe-Diarize-0.9B MLX INT5',
    /** @returns {boolean} 结果带说话人编号。 */
    speakers: () => true,
    /** @returns {Promise<boolean>} 本地模型文件齐不齐（配置页显示已安装或未安装）。 */
    installed: () => io.assertModel(modelDir, files).then(() => true, () => false),
    async transcribe({ audioPath, chunk, signal, config }) {
      await io.assertModel(modelDir, files, install)
      // 上限按时长折算，再保底 minTokens：每句都有时间戳和说话人标记，几秒的片段按分钟折算写不完一句。
      const maxTokens = Math.max(config.minTokens, Math.ceil((chunk.end - chunk.start) / 60 * config.maxTokensPerMinute))
      const run = async tokens => {
        const { stdout, stderr } = await io.runLocal(config.command, ['transcribe', audioPath, '--engine', 'moss', '--backend', 'mlx', '--model', modelDir, '--max-tokens', String(tokens), '--kv-cache', 'fp16'], { signal, timeoutMs: config.timeoutSeconds * 1000, timeoutSetting: 'asr.moss.timeoutSeconds' })
        return parseMoss(stdout, stderr)
      }
      let result = await run(maxTokens)
      // 达到生成上限时用两倍上限重新转写整段一次：整段有上下文，比只补转写结尾识别得准，说话人编号也连贯。
      if (result.truncated) {
        try {
          const retry = await run(maxTokens * 2)
          const others = retry.warnings.filter(warning => !warning.startsWith('MOSS 达到生成上限'))
          result = { ...retry, warnings: [retry.truncated ? 'MOSS 用两倍上限重新转写后仍达到生成上限，结果可能不完整。' : 'MOSS 达到生成上限，已用两倍上限重新转写该分段。', ...others] }
        } catch {
          signal?.throwIfAborted()
          result.warnings.push('MOSS 用两倍上限重新转写失败，保留首次结果。')
        }
      }
      result.warnings.push('MOSS CLI 的语言提示与热词不生效。')
      return result
    },
  }
}
