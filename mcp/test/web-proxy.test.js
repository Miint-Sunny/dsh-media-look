import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { createLookup } from '../../lib/look/web/address.js'
import { startGuardProxy } from '../../lib/look/web/proxy.js'

async function serve(t, listener) {
  const server = http.createServer(listener)
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return server.address().port
}
async function guard(t, options) {
  const proxy = await startGuardProxy(options)
  t.after(() => proxy.close())
  return proxy
}
const lookup = (answers, isAllowed) => createLookup({ lookup: (_host, _options, callback) => callback(null, answers), ...(isAllowed ? { isAllowed } : {}) })
function request(port, url) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: url }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers }))
    }); req.on('error', reject)
  })
}
function connect(port, authority) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: authority })
    req.on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode) }); req.on('error', reject); req.end()
  })
}

test('代理拒绝私有DNS答案和未准端口，记录两次阻挡', async t => {
  const proxy = await guard(t, { allowedPorts: [80,443], lookup: lookup([{ address:'10.0.0.5', family:4 }]) })
  assert.equal(await connect(proxy.port, 'evil.test:443'), 403)
  assert.equal(await connect(proxy.port, 'ok.test:22'), 403)
  assert.equal(proxy.blocked(), 2)
})

test('HTTP与CONNECT的IP字面量都经过检查，秘密服务器没有被访问', async t => {
  let hits = 0
  const port = await serve(t, (_req,res) => { hits++; res.end('secret') })
  const proxy = await guard(t, { allowedPorts: [port] })
  const result = await request(proxy.port, `http://127.0.0.1:${port}/secret`)
  assert.equal(result.status, 403)
  assert.equal(result.headers['x-media-look-blocked'], '1')
  assert.equal(await connect(proxy.port, `127.0.0.1:${port}`), 403)
  assert.equal(hits, 0)
  assert.equal(proxy.blocked(), 2)
})

test('HTTP也拒绝混合公网和私有DNS答案', async t => {
  const proxy = await guard(t, { allowedPorts: [80], lookup: lookup([{ address:'93.184.216.34', family:4 }, { address:'127.0.0.1', family:4 }]) })
  assert.equal((await request(proxy.port, 'http://mixed.test/')).status, 403)
  assert.equal(proxy.blocked(), 1)
})

test('HTTP只连接检查过的地址，转发正文且不接受伪造Host', async t => {
  const port = await serve(t, (req,res) => res.end(`${req.headers.host} ${req.url}`))
  let resolutions = 0
  const checked = createLookup({ lookup: (_host,_opts,cb) => { resolutions++; cb(null,[{ address:'127.0.0.1', family:4 }]) }, isAllowed: ip => ip === '127.0.0.1' })
  const proxy = await guard(t, { allowedPorts: [port], lookup: checked })
  const result = await request(proxy.port, `http://fixed.test:${port}/article?q=1`)
  assert.equal(result.status, 200)
  assert.equal(result.body, `fixed.test:${port} /article?q=1`)
  assert.equal(resolutions, 1)
  assert.equal(proxy.blocked(), 0)
})

test('CONNECT隧道连接检查过的地址，关闭代理结束现有隧道', async t => {
  const port = await serve(t, (_req,res) => res.end('tunnel article'))
  const proxy = await guard(t, { allowedPorts: [port], lookup: lookup([{ address:'127.0.0.1', family:4 }], ip => ip === '127.0.0.1') })
  const socket = net.connect(proxy.port, '127.0.0.1'); t.after(() => socket.destroy())
  await once(socket, 'connect')
  socket.write(`CONNECT fixed.test:${port} HTTP/1.1\r\nHost: fixed.test:${port}\r\n\r\n`)
  const [head] = await once(socket, 'data'); assert.match(head.toString(), /200 Connection Established/)
  socket.write('GET / HTTP/1.1\r\nHost: fixed.test\r\n\r\n')
  const [data] = await once(socket, 'data'); assert.match(data.toString(), /tunnel article/)
  const closed = once(socket, 'close'); await proxy.close(); await closed
})

test('只转发调用方放行的主机；其他主机不查 DNS，按未请求计数而不算安全阻挡', async t => {
  const port = await serve(t, (_req,res) => res.end('page'))
  const asked = []
  const checked = createLookup({ lookup: (host,_opts,cb) => { asked.push(host); cb(null,[{ address:'127.0.0.1', family:4 }]) }, isAllowed: ip => ip === '127.0.0.1' })
  const proxy = await guard(t, { allowedPorts: [port], lookup: checked, allowHost: host => host === 'page.test' })
  assert.equal((await request(proxy.port, `http://page.test:${port}/`)).status, 200)
  const refused = await request(proxy.port, `http://accounts.example:${port}/ListAccounts`)
  assert.equal(refused.status, 403)
  assert.equal(refused.headers['x-media-look-blocked'], undefined)
  assert.equal(await connect(proxy.port, `update.example:${port}`), 403)
  assert.deepEqual(asked, ['page.test'])
  assert.equal(proxy.unrequested(), 2)
  assert.equal(proxy.blocked(), 0)
})
