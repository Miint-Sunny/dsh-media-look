/** 逐跳检查并固定地址的网页请求；超时覆盖 DNS、cookie 选择、响应和解压读取。 */
import { request as httpRequest, validateHeaderValue } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { pipeline, Transform, Writable } from 'node:stream'
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib'
import { LookError } from '../errors.js'
import { checkUrl, createLookup } from './address.js'
import { cookieFileFor } from './cookies.js'

const redirectStatuses = new Set([301, 302, 303, 307, 308])

/** 创建请求器。lookup 必须是 createLookup 生成的守卫，包含 IP 字面量检查。
 * @param {{config:object,lookup?:Function}} options 完整配置与守卫后的 DNS 查询。
 * @returns {{get:Function}} get支持cookieHeader/maxBytes/signal/htmlOnly/headersOnly，以及专用timeoutMs和逐跳validateUrl策略；返回状态、最终网址、跳转、类型、编码和解压后的Buffer。
 *   followRedirects 为 false 时不跟随跳转：跳转响应原样返回，location 是检查过的绝对网址，不再请求它。
 */
export function createFetcher({ config, lookup = createLookup() }) {
  const web = config.web
  const nextUrl = (location, url) => {
    let next
    try { next = new URL(location, url) } catch { throw new LookError('blocked_url', '安全限制：网页跳转的网址无效') }
    return checkUrl(next.href, web)
  }
  return {
    async get(text, { cookieHeader, maxBytes = web.maxPageMB * 1024 * 1024, signal, htmlOnly = false, headersOnly = false, timeoutMs = web.timeoutSeconds * 1000, validateUrl, followRedirects = true } = {}) {
      const controller = new AbortController()
      const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      const timer = setTimeout(() => controller.abort(Object.assign(new LookError('fetch_failed', '网页请求超时，请稍后重试'), { webReason: 'timeout' })), timeoutMs)
      const redirects = []
      let stringCookie = typeof cookieHeader === 'string' ? cookieHeader : ''
      let observedStatus
      try {
        activeSignal.throwIfAborted()
        let url = checkUrl(text, web)
        while (true) {
          observedStatus = undefined
          if (validateUrl && !validateUrl(url)) throw new LookError('blocked_url', '安全限制：网址超出本次允许读取的接口')
          const destination = await abortable(new Promise((resolve, reject) => {
            lookup(url.hostname, { all: false }, (error, address, family) => error ? reject(error) : resolve({ address, family }))
          }), activeSignal)
          let cookie = ''
          if (cookieFileFor(config, url.hostname)) {
            cookie = typeof cookieHeader === 'function' ? await abortable(Promise.resolve().then(() => cookieHeader(url)), activeSignal) : stringCookie
          }
          if (cookie) {
            try { validateHeaderValue('Cookie', cookie) } catch { throw Object.assign(new LookError('bad_config', 'Cookie 请求头包含不安全字符'), { webReason: 'cookie_header_invalid' }) }
          }
          activeSignal.throwIfAborted()
          const result = await requestPage(url, destination, { cookie, maxBytes, htmlOnly, headersOnly, signal: activeSignal, userAgent: web.userAgent, onStatus: status => { observedStatus = status } })
          if (!redirectStatuses.has(result.status) || !result.location) {
            const { location, ...response } = result
            return { ...response, url: url.href, redirects }
          }
          if (!followRedirects) {
            const { location, ...response } = result
            return { ...response, url: url.href, redirects, location: nextUrl(location, url).href }
          }
          if (redirects.length >= web.maxRedirects) throw Object.assign(new LookError('fetch_failed', '网页跳转次数超过 web.maxRedirects'), { webReason: 'too_many_redirects' })
          const next = nextUrl(result.location, url)
          if (next.origin !== url.origin) stringCookie = ''
          redirects.push(next.href)
          url = next
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason
        const failure = activeSignal.aborted ? activeSignal.reason : error instanceof LookError ? error : responseFailure(error)
        if (Number.isInteger(observedStatus)) throw Object.assign(new LookError(failure.code, failure.message), { webReason: failure.webReason, httpStatus: observedStatus })
        throw failure
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** 解码 HTML；响应头优先，其次前 4 KiB 内的 meta，未知编码按 UTF-8 并通知调用方。
 * @param {Buffer} body 解压后的 HTML 字节。
 * @param {string} [charset] HTTP Content-Type 的 charset。
 * @param {{onWarning?:(message:string)=>void}} options 可加入结果说明的警告回调。
 * @returns {string} 解码后的 HTML。
 */
export function decodeHtml(body, charset, { onWarning } = {}) {
  const encoding = charset || metaCharset(body.subarray(0, 4096).toString('latin1')) || 'utf-8'
  let decoder
  try { decoder = new TextDecoder(encoding) } catch {
    onWarning?.('页面声明的字符编码无法识别，已按 UTF-8 解码，文字可能出现乱码')
    decoder = new TextDecoder('utf-8')
  }
  return decoder.decode(body)
}

function requestPage(url, destination, { cookie, maxBytes, htmlOnly, headersOnly, signal, userAgent, onStatus }) {
  return new Promise((resolve, reject) => {
    let request, response, settled = false
    const decoders = []
    const finish = (error, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', aborted)
      request?.destroy()
      response?.destroy()
      for (const decoder of decoders) decoder.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    const aborted = () => finish(signal.reason)
    const failed = error => finish(signal.aborted ? signal.reason : error instanceof LookError ? error : responseFailure(error))
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) return aborted()
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    try {
      request = send(url, {
        hostname: destination.address, family: destination.family, servername: isIP(host) ? '' : host,
        agent: false,
        headers: { Host: url.host, 'User-Agent': userAgent, 'Accept-Encoding': 'gzip, deflate, br', ...(cookie ? { Cookie: cookie } : {}) },
      }, incoming => {
        response = incoming
        onStatus(response.statusCode)
        const type = String(response.headers['content-type'] || '')
        const contentType = type.split(';', 1)[0].trim().toLowerCase()
        const metadata = { status: response.statusCode, contentType, charset: headerCharset(type) }
        if (response.headers['content-range'] !== undefined) metadata.contentRange = response.headers['content-range']
        const location = response.headers.location
        if (redirectStatuses.has(metadata.status) && location) return finish(null, { ...metadata, location })
        if (headersOnly) return finish(null, metadata)
        if (htmlOnly && metadata.status < 400 && contentType && contentType !== 'text/html' && contentType !== 'application/xhtml+xml') return finish(null, metadata)
        const encodings = String(response.headers['content-encoding'] || '').split(',').map(value => value.trim().toLowerCase()).filter(value => value && value !== 'identity')
        if (!encodings.length && Number(response.headers['content-length']) > maxBytes) return finish(new LookError('too_large', '网页响应超过读取大小上限（网页见 web.maxPageMB，图片见 look.image.maxInputMB，下载文件见 web.maxDownloadMB）'))
        for (const encoding of encodings.reverse()) {
          if (encoding === 'gzip' || encoding === 'x-gzip') decoders.push(createGunzip())
          else if (encoding === 'deflate') decoders.push(createInflate())
          else if (encoding === 'br') decoders.push(createBrotliDecompress())
          else return finish(Object.assign(new LookError('fetch_failed', '网页使用了不支持的压缩格式'), { webReason: 'unsupported_compression' }))
        }
        const chunks = []
        let bytes = 0, received = 0
        // 压缩前后都按 maxBytes 算：解压后很小的压缩流也不能无限读下去。
        const wire = new Transform({ transform(chunk, encoding, callback) {
          received += chunk.length
          callback(received > maxBytes ? new LookError('too_large', '网页响应超过读取大小上限（网页见 web.maxPageMB，图片见 look.image.maxInputMB，下载文件见 web.maxDownloadMB）') : null, chunk)
        } })
        const sink = new Writable({ write(chunk, encoding, callback) {
          bytes += chunk.length
          if (bytes > maxBytes) return callback(new LookError('too_large', '网页解压后超过读取大小上限（网页见 web.maxPageMB，图片见 look.image.maxInputMB，下载文件见 web.maxDownloadMB）'))
          chunks.push(chunk)
          callback()
        } })
        pipeline(response, wire, ...decoders, sink, error => {
          if (error) failed(error)
          else finish(null, { ...metadata, body: Buffer.concat(chunks, bytes) })
        })
      })
      request.on('error', failed)
      request.end()
    } catch (error) { failed(error) }
  })
}

function responseFailure(error) {
  const network = /^(?:E(?:AI_|CONN|HOST|NET|PIPE|TIMEDOUT|NOTFOUND)|ERR_(?:SOCKET_|TLS_|SSL_|STREAM_PREMATURE_CLOSE)|CERT_|DEPTH_|SELF_SIGNED_CERT|UNABLE_TO_VERIFY)/.test(error.code ?? '')
  return Object.assign(new LookError('fetch_failed', '网页响应读取失败，请稍后重试'), { webReason: network ? 'network_error' : 'response_error' })
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) { signal.removeEventListener('abort', abort); abort() }
  })
}
function headerCharset(contentType) {
  return /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i.exec(contentType)?.slice(1).find(value => value !== undefined)?.trim()
}
function metaCharset(prefix) {
  const html = prefix.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const attrs = {}
    for (const match of tag.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4]
    if (attrs.charset) return attrs.charset
    if (attrs['http-equiv']?.toLowerCase() === 'content-type' && attrs.content) {
      const charset = headerCharset(attrs.content)
      if (charset) return charset
    }
  }
}
