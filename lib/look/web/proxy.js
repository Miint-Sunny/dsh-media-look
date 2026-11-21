/** Chrome 的本机守卫代理；HTTP 和 CONNECT 都只连接已检查的 DNS 地址。 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { checkUrl, createLookup } from './address.js'
import { LookError } from '../errors.js'

/** 启动只监听回环地址的 HTTP 代理。close 会销毁现有连接，并阻止未完成的 DNS 查询建立新连接。
 * 给了 allowHost 时只转发它放行的主机；其余请求不查 DNS 就回 403，记进 unrequested，不算安全阻挡。
 * @param {{lookup?:Function,allowedPorts:number[],allowHost?:(hostname:string)=>boolean}} options createLookup 生成的检查函数、允许端口和可选的主机放行判断。
 * @returns {Promise<{port:number,blocked:()=>number,unrequested:()=>number,close:()=>Promise<void>}>} 代理端口、安全阻挡数、未放行主机的拒绝数和关闭方法。
 */
export async function startGuardProxy({ lookup = createLookup(), allowedPorts, allowHost }) {
  const sockets = new Set()
  let count = 0, unrequested = 0
  let closing = false
  let closePromise
  const track = socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    // 对端在代理拒绝或关闭时可以重置连接；该 socket 不再提供响应。
    socket.on('error', () => socket.destroy())
    return socket
  }
  const resolve = hostname => new Promise((accept, reject) => lookup(hostname, { all: false }, (error, address, family) => error ? reject(error) : accept({ address, family })))
  // 先判断主机有没有放行，再做安全检查：浏览器自己的后台请求只记进 unrequested，不混进安全阻挡。
  const unrequestedHost = text => {
    if (!allowHost) return false
    let host
    try { host = new URL(text).hostname } catch { return false }
    return !allowHost(host)
  }
  const server = http.createServer(async (request, response) => {
    let upstream
    try {
      if (unrequestedHost(request.url)) {
        unrequested++
        response.writeHead(403, { connection: 'close' })
        return response.end('只转发网页自己请求的主机')
      }
      const url = checkUrl(request.url, { allowedPorts })
      const target = await resolve(url.hostname)
      if (closing || request.destroyed || response.destroyed) return response.destroy()
      const headers = { ...request.headers, host: url.host, connection: 'close' }
      delete headers['proxy-authorization']; delete headers['proxy-connection']
      const transport = url.protocol === 'https:' ? https : http
      upstream = transport.request({ hostname: target.address, family: target.family, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), servername: url.hostname.replace(/^\[|\]$/g, ''), path: `${url.pathname}${url.search}`, method: request.method, headers, agent: false }, result => {
        response.writeHead(result.statusCode, result.headers)
        result.on('error', () => response.destroy())
        result.pipe(response)
      })
      upstream.on('socket', track)
      upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end() })
      response.on('close', () => upstream.destroy())
      request.on('error', () => upstream.destroy())
      request.pipe(upstream)
    } catch (error) {
      if (error.code === 'blocked_url') count++
      response.writeHead(error.code === 'blocked_url' ? 403 : 502, error.code === 'blocked_url' ? { 'x-media-look-blocked': '1' } : {})
      response.end(error.code === 'blocked_url' ? '安全限制：目标地址或端口不允许访问' : '代理无法连接网页')
      upstream?.destroy()
    }
  })
  server.on('connection', track)
  server.on('connect', async (request, client, head) => {
    let upstream
    try {
      if (!/^(?:\[[\da-fA-F:]+\]|[^:/?#@\s]+):\d+$/.test(request.url)) throw new LookError('blocked_url', '安全限制：CONNECT 目标无效')
      if (unrequestedHost(`https://${request.url}`)) {
        unrequested++
        return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      }
      const url = checkUrl(`https://${request.url}`, { allowedPorts })
      const target = await resolve(url.hostname)
      if (closing || client.destroyed) return client.destroy()
      upstream = track(net.connect({ host: target.address, family: target.family, port: Number(url.port || 443) }))
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        upstream.pipe(client); client.pipe(upstream)
      })
      upstream.on('error', () => client.destroy())
      upstream.on('close', () => client.destroy())
      client.on('close', () => upstream.destroy())
    } catch (error) {
      if (error.code === 'blocked_url') count++
      client.end(error.code === 'blocked_url' ? 'HTTP/1.1 403 Forbidden\r\nX-Media-Look-Blocked: 1\r\nConnection: close\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      upstream?.destroy()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: server.address().port,
    blocked: () => count,
    unrequested: () => unrequested,
    close() {
      if (!closePromise) {
        closing = true
        closePromise = new Promise(resolve => server.close(resolve))
        for (const socket of sockets) socket.destroy()
      }
      return closePromise
    },
  }
}
