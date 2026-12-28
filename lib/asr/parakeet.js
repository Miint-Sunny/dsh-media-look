/** Parakeet CLI 适配；本机清单弥补 0.0.29 CLI 缺少 offline 参数。 */
import { speechInstall } from '../look/install-hints.js'
import manifest from './parakeet-manifest.json' with { type: 'json' }

/** 读取 CLI 的 Result，不把启动诊断误认为转写文字。
 * @param {string} stdout CLI 标准输出。
 * @param {number} duration 当前分段秒数。
 * @returns {object} 分段粒度的识别结果。
 */
export function parseParakeet(stdout, duration) {
  const match = stdout.match(/^Result:[ \t]*([^\n]*)/m)
  if (!match) throw Error('Parakeet 未返回识别结果')
  const text = match[1].trim()
  return { timing: 'chunk', segments: text ? [{ start: 0, end: duration, text }] : [], warnings: ['Parakeet CLI 只输出文字，时间按分段范围估计。'] }
}

/** 临时回环接口只返回指定模型的公开清单，任何文件下载都拒绝。
 * @param {string} method HTTP 方法。
 * @param {string} url 请求路径。
 * @param {object} record 已固定版本的模型清单。
 * @returns {object} 状态码和响应体。
 */
export function localManifestResponse(method, url, record) {
  const path = url.split('?')[0]
  if (method === 'GET' && path === `/api/models/${record.model}/tree/main`) return { status: 200, body: record.files }
  return { status: 403, body: { error: '只提供本机模型清单，禁止下载。' } }
}

/** 创建 Parakeet v3 引擎。
 * @param {object} options 本地 I/O、完整模型目录和 speech 缓存根。
 * @returns {object} 可登记的 ASR 引擎。
 */
export function createParakeet({ io, modelDir, cacheRoot }) {
  return {
    id: 'parakeet', location: 'local', model: 'Parakeet TDT 0.6B v3 CoreML INT8 (30s)',
    /** @returns {Promise<boolean>} 本地模型文件齐不齐（配置页显示已安装或未安装）。 */
    installed: () => io.assertModel(modelDir, manifest.files).then(() => true, () => false),
    async transcribe({ audioPath, chunk, signal, config }) {
      await io.assertModel(modelDir, manifest.files, speechInstall('--engine parakeet', '650 MB'))
      if (chunk.end - chunk.start > 30) throw Error('Parakeet 每段不能超过 30 秒')
      return io.withLocalManifest(manifest, async endpoint => {
        const { stdout } = await io.runLocal(config.command, ['transcribe', audioPath, '--engine', 'parakeet'], { signal, timeoutMs: config.timeoutSeconds * 1000, timeoutSetting: 'asr.parakeet.timeoutSeconds', endpoint, env: { QWEN3_CACHE_DIR: cacheRoot } })
        return parseParakeet(stdout, chunk.end - chunk.start)
      })
    },
  }
}
