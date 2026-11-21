/** speech-swift MOSS MLX 适配：仅使用已下载的本地 INT5 模型。 */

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
 * @param {object} options I/O 和已核实的本地模型目录。
 * @returns {object} 可登记的 ASR 引擎。
 */
export function createMoss({ io, modelDir }) {
  const files = ['audio_encoder.safetensors', 'decoder.safetensors', 'tokenizer.json', 'config.json']
  return {
    id: 'moss', location: 'local', model: 'MOSS-Transcribe-Diarize-0.9B MLX INT5',
    /** @returns {Promise<boolean>} 本地模型文件齐不齐（配置页显示已安装或未安装）。 */
    installed: () => io.assertModel(modelDir, files).then(() => true, () => false),
    async transcribe({ audioPath, chunk, signal, config }) {
      await io.assertModel(modelDir, files)
      const maxTokens = Math.ceil((chunk.end - chunk.start) / 60 * config.maxTokensPerMinute)
      const { stdout, stderr } = await io.runLocal(config.command, ['transcribe', audioPath, '--engine', 'moss', '--backend', 'mlx', '--model', modelDir, '--max-tokens', String(maxTokens), '--kv-cache', 'fp16'], { signal, timeoutMs: config.timeoutSeconds * 1000 })
      const result = parseMoss(stdout, stderr)
      result.warnings.push('MOSS CLI 的语言提示与热词不生效；说话人编号只在当前分段内一致。')
      return result
    },
  }
}
