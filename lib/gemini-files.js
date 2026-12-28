/** Gemini 临时上传文件的创建、就绪检查和删除。 */

/** 使用一个临时 Files API 文件，结束后独立执行有界清理。
 * @param {object} client 云端客户端；有 uploading 方法时，在开始传内容之前调用一次。
 * @param {object} config 引擎配置。
 * @param {Buffer|Blob} bytes 媒体内容。
 * @param {string} mimeType 媒体类型。
 * @param {AbortSignal|undefined} signal 调用取消信号。
 * @param {Function} work 使用远端文件的请求。
 * @returns {Promise<object>} 请求结果及可能的清理警告。
 */
export async function withGeminiFile(client, config, bytes, mimeType, signal, work) {
  const base = config.baseURL.replace(/\/$/, ''), origin = new URL(base).origin
  const uploadBase = base.replace(/\/v1beta$/, '/upload/v1beta')
  const start = await client.http('gemini', config, uploadBase + '/files', { method: 'POST', headers: { 'content-type': 'application/json', 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(bytes.size ?? bytes.length), 'X-Goog-Upload-Header-Content-Type': mimeType }, body: JSON.stringify({ file: { display_name: 'dsh-media-lens' } }), signal })
  const uploadUrl = start.headers.get('x-goog-upload-url')
  await start.body?.cancel()
  let uploadOrigin
  try { uploadOrigin = new URL(uploadUrl).origin } catch { throw Error('Gemini 上传地址无效') }
  if (!uploadUrl || uploadOrigin !== origin) throw Error('Gemini 返回的上传地址与配置的 API 地址不同源')
  signal?.throwIfAborted()
  // 到这里才开始传内容，之前的登记请求只含大小和类型。
  client.uploading?.()
  const uploaded = await client.json('gemini', config, uploadUrl, { method: 'POST', auth: false, headers: { 'Content-Length': String(bytes.size ?? bytes.length), 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: bytes, signal })
  let file = uploaded.file, result, failure
  if (!/^files\/[A-Za-z0-9_-]+$/.test(file?.name ?? '')) throw Error('Gemini 未返回有效文件标识')
  const name = file.name
  try {
    const timeout = AbortSignal.timeout(client.config.cloud.uploadTimeoutSeconds * 1000)
    const pollingSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    while (file.state === 'PROCESSING') {
      await client.sleep(client.config.cloud.pollIntervalMs, undefined, { signal: pollingSignal })
      file = await client.json('gemini', config, base + '/' + name, { signal: pollingSignal })
      if (file.name !== name) throw Error('Gemini 文件标识发生变化')
    }
    if (file.state !== 'ACTIVE' || typeof file.uri !== 'string') throw Error('Gemini 文件未就绪或处理失败')
    result = await work(file)
    return result
  } catch (error) {
    failure = error
    throw error
  } finally {
    try {
      const response = await client.http('gemini', { ...config, timeoutSeconds: client.config.cloud.cleanupTimeoutSeconds }, base + '/' + name, { method: 'DELETE' })
      await response.body?.cancel()
    } catch {
      // 清理失败不能盖住原来的结果或错误：成功时记进 warnings，失败时接在原错误后面。
      const warning = `Gemini 上传文件清理失败，请在服务端删除 ${name}`
      // 取消产生的 DOMException 的 message 是只读访问器，所以在实例上定义新值。
      if (failure) Object.defineProperty(failure, 'message', { value: `${failure.message}；${warning}`, configurable: true, writable: true })
      else if (result) { result.warnings ??= []; result.warnings.push(warning) }
    }
  }
}
