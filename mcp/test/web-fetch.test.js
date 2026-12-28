import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib'
import { createFetcher, decodeHtml } from '../../lib/look/web/fetch.js'
import { createLookup } from '../../lib/look/web/address.js'

async function fixture(t, handler, overrides = {}) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const port = server.address().port
  const config = { web: { allowedPorts: [port, 80, 443], timeoutSeconds: 2, maxRedirects: 5, maxPageMB: 1, userAgent: 'media-look/fixture', cookies: [], ...overrides } }
  const lookup = createLookup({ lookup: (host, options, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: ip => ip === '127.0.0.1' })
  return { server, config, lookup, url: `http://article.test:${port}`, fetcher: createFetcher({ config, lookup }) }
}
const isCode = code => error => error.code === code

test('类型探测只读最终响应头，不读取超大 HTML 正文', async t => {
  const {fetcher,url}=await fixture(t,(_req,res)=>{res.writeHead(200,{'Content-Type':'text/html','Content-Length':'100000000'});res.end('x')})
  const result=await fetcher.get(url,{headersOnly:true,maxBytes:10})
  assert.equal(result.contentType,'text/html');assert.equal(result.body,undefined)
})
test('followRedirects 为 false 时只发一次请求，返回跳转状态和检查过的绝对 location；跳到本机地址照样拒绝', async t => {
  let visits = 0, location = '/next?x=1'
  const { fetcher, url } = await fixture(t, (_req, res) => { visits++; res.writeHead(302, { location }); res.end() })
  const result = await fetcher.get(`${url}/start`, { headersOnly: true, followRedirects: false })
  assert.equal(result.status, 302); assert.equal(result.location, `${url}/next?x=1`); assert.deepEqual(result.redirects, []); assert.equal(result.url, `${url}/start`)
  assert.equal(visits, 1)
  location = 'http://localhost/private'
  await assert.rejects(fetcher.get(`${url}/start`, { headersOnly: true, followRedirects: false }), isCode('blocked_url'))
  assert.equal(visits, 2)
})
test('只读接口的地址策略在每次跳转前检查，拒绝转发到其他服务', async t=>{
  let visits=0, location
  const {fetcher,url}=await fixture(t,(_req,res)=>{visits++;res.writeHead(302,{location});res.end()})
  location=`http://other.test:${new URL(url).port}/`
  await assert.rejects(fetcher.get(url,{validateUrl:next=>next.href===url+'/'}),isCode('blocked_url'))
  assert.equal(visits,1)
})
test('专用请求可以覆盖普通网页超时，迟于基础预算的响应仍能完成', async t=>{
  let ready=false, response
  const {fetcher,url}=await fixture(t,(_req,res)=>{response=res;if(ready)res.end('ok')},{timeoutSeconds:0.001})
  const timer=setTimeout(()=>{ready=true;response?.end('ok')},30);t.after(()=>clearTimeout(timer))
  assert.equal((await fetcher.get(url,{timeoutMs:5000})).body.toString(),'ok')
})

test('请求连接检查过的 IP，保留原 Host、配置 UA 和响应字段', async t => {
  let headers
  const { fetcher, url, server } = await fixture(t, (request, response) => {
    headers = request.headers
    response.writeHead(200, { 'Content-Type': 'text/html; charset="utf-8"' })
    response.end('<p>正文</p>')
  })
  const result = await fetcher.get(`${url}/article`, { maxBytes: 1000 })
  assert.equal(headers.host, `article.test:${server.address().port}`)
  assert.equal(headers['user-agent'], 'media-look/fixture')
  assert.equal(result.status, 200)
  assert.equal(result.url, `${url}/article`)
  assert.equal(result.contentType, 'text/html')
  assert.equal(result.charset, 'utf-8')
  assert.deepEqual(result.redirects, [])
  assert.equal(result.body.toString(), '<p>正文</p>')
})

test('初始 IP 字面量也过守卫，不依赖 Node 的 lookup 回调', async t => {
  let visits = 0
  const { config, server } = await fixture(t, (request, response) => { visits++; response.end('private') })
  await assert.rejects(createFetcher({ config }).get(`http://127.0.0.1:${server.address().port}/`), isCode('blocked_url'))
  assert.equal(visits, 0)
})

test('302 跳到私有地址、localhost 和带凭据的网址均拒绝', async t => {
  let location = 'http://10.0.0.1/'
  const { fetcher, url } = await fixture(t, (request, response) => { response.writeHead(302, { location }); response.end() })
  for (location of ['http://10.0.0.1/', 'http://[::ffff:127.0.0.1]/', 'http://localhost/', 'http://u:p' + '@' + 'article.test/']) await assert.rejects(fetcher.get(url), isCode('blocked_url'))
})

test('每一跳重新查全部 DNS 答案，公开转私有不会复用先前检查', async t => {
  let visits = 0
  const { config, url } = await fixture(t, (request, response) => { visits++; response.writeHead(302, { location: '/next' }); response.end() })
  let queries = 0
  const lookup = createLookup({ lookup: (host, options, cb) => cb(null, [{ address: queries++ === 0 ? '127.0.0.1' : '10.0.0.5', family: 4 }]), isAllowed: ip => ip === '127.0.0.1' })
  await assert.rejects(createFetcher({ config, lookup }).get(url), isCode('blocked_url'))
  assert.equal(visits, 1)
})

test('相对跳转返回最终网址和跳转记录，超过上限停止', async t => {
  let loopVisits = 0
  const { fetcher, url } = await fixture(t, (request, response) => {
    if (request.url === '/loop') loopVisits++
    if (request.url === '/done') response.end('done')
    else { response.writeHead(302, { location: request.url === '/start' ? '/done' : '/loop' }); response.end() }
  }, { maxRedirects: 2 })
  const result = await fetcher.get(`${url}/start`)
  assert.equal(result.url, `${url}/done`)
  assert.deepEqual(result.redirects, [`${url}/done`])
  assert.equal(result.body.toString(), 'done')
  await assert.rejects(fetcher.get(`${url}/loop`), error => error.code === 'fetch_failed' && /跳转/.test(error.message))
  assert.equal(loopVisits, 3)
})

test('普通和压缩响应按解压后的 maxBytes 限制读取', async t => {
  const body = Buffer.from('x'.repeat(4096))
  const encodings = { identity: body, gzip: gzipSync(body), deflate: deflateSync(body), br: brotliCompressSync(body) }
  const { fetcher, url } = await fixture(t, (request, response) => {
    const encoding = request.url.slice(1)
    response.writeHead(200, { 'Content-Encoding': encoding })
    response.end(encodings[encoding])
  })
  for (const encoding of Object.keys(encodings)) await assert.rejects(fetcher.get(`${url}/${encoding}`, { maxBytes: 1024 }), error =>
    error.code === 'too_large' && ['web.maxPageMB', 'look.image.maxInputMB', 'web.maxDownloadMB'].every(name => error.message.includes(name)))
  assert.equal((await fetcher.get(`${url}/gzip`, { maxBytes: 4096 })).body.length, 4096)
})

test('压缩数据在线上的字节也受 maxBytes 限制，解压后很小也不例外', async t => {
  const empty = gzipSync(Buffer.alloc(0))
  const members = Buffer.concat(Array(4096).fill(empty))
  const { fetcher, url } = await fixture(t, (_req, response) => {
    response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/html' })
    response.end(members)
  })
  assert.ok(members.length > 64 * 1024)
  const names = error => error.code === 'too_large' && ['web.maxPageMB', 'look.image.maxInputMB', 'web.maxDownloadMB'].every(name => error.message.includes(name))
  await assert.rejects(fetcher.get(url, { maxBytes: 64 * 1024 }), names)
})
test('未指定 maxBytes 时使用 web.maxPageMB', async t => {
  const { fetcher, url } = await fixture(t, (request, response) => response.end('x'.repeat(2048)), { maxPageMB: 0.001 })
  const names = error => error.code === 'too_large' && ['web.maxPageMB', 'look.image.maxInputMB', 'web.maxDownloadMB'].every(name => error.message.includes(name))
  await assert.rejects(fetcher.get(url), names)
})

test('gzip、deflate、br 和多层 Content-Encoding 正确还原', async t => {
  const text = '<p>压缩正文</p>'
  const encoded = { gzip: gzipSync(text), deflate: deflateSync(text), br: brotliCompressSync(text), layered: brotliCompressSync(gzipSync(text)) }
  const { fetcher, url } = await fixture(t, (request, response) => {
    const key = request.url.slice(1)
    response.writeHead(200, { 'Content-Encoding': key === 'layered' ? 'gzip, br' : key })
    response.end(encoded[key])
  })
  for (const key of Object.keys(encoded)) assert.equal((await fetcher.get(`${url}/${key}`)).body.toString(), text)
})

test('损坏压缩数据和中途断开的响应报 fetch_failed', async t => {
  const { fetcher, url } = await fixture(t, (request, response) => {
    if (request.url === '/broken') { response.writeHead(200, { 'Content-Length': '100' }); response.write('short'); setImmediate(() => response.destroy()) }
    else { response.writeHead(200, { 'Content-Encoding': 'gzip' }); response.end('invalid gzip') }
  })
  for (const path of ['/gzip', '/broken']) await assert.rejects(fetcher.get(`${url}${path}`), isCode('fetch_failed'))
})

test('cookie 字符串只发给配置的初始同源主机，跳出再返回也不重发', async t => {
  const seen = []
  const { fetcher, url, server } = await fixture(t, (request, response) => {
    seen.push([request.url, request.headers.cookie])
    if (request.url === '/start') { response.writeHead(302, { location: '/same' }); response.end() }
    else if (request.url === '/same') { response.writeHead(302, { location: `http://other.test:${server.address().port}/other` }); response.end() }
    else if (request.url === '/other') { response.writeHead(302, { location: `${url}/back` }); response.end() }
    else response.end('done')
  }, { cookies: [{ hosts: ['article.test', 'other.test'], file: '/fixture/cookies.txt' }] })
  await fetcher.get(`${url}/start`, { cookieHeader: 'session=fixture-only' })
  assert.deepEqual(seen, [['/start', 'session=fixture-only'], ['/same', 'session=fixture-only'], ['/other', undefined], ['/back', undefined]])
})

test('没配副本的主机不接收 Cookie，cookie resolver 逐跳按新路径筛选', async t => {
  const seen = []
  const { fetcher, url } = await fixture(t, (request, response) => { seen.push(request.headers.cookie); response.end('ok') })
  await fetcher.get(url, { cookieHeader: 'session=fixture-only' })
  assert.deepEqual(seen, [undefined])
  const paths = []
  const configured = await fixture(t, (request, response) => {
    paths.push([request.url, request.headers.cookie])
    if (request.url === '/start') { response.writeHead(302, { location: '/next' }); response.end() }
    else response.end('done')
  }, { cookies: [{ hosts: ['article.test'], file: '/fixture/cookies.txt' }] })
  await configured.fetcher.get(`${configured.url}/start`, { cookieHeader: url => url.pathname === '/start' ? 'start=yes' : 'next=yes' })
  assert.deepEqual(paths, [['/start', 'start=yes'], ['/next', 'next=yes']])
})

test('Cookie CRLF 注入在发送前被拒绝且不会进入错误消息', async t => {
  let visits = 0
  const { fetcher, url } = await fixture(t, (request, response) => { visits++; response.end('ok') }, { cookies: [{ hosts: ['article.test'], file: '/fixture/cookies.txt' }] })
  await assert.rejects(fetcher.get(url, { cookieHeader: 'sid=secret-marker\r\nInjected: x' }), error => error.code === 'bad_config' && !error.message.includes('secret-marker'))
  assert.equal(visits, 0)
})

test('超过体积上限立即关掉仍在发送的连接', { timeout: 20000 }, async t => {
  let closed
  const disconnected = new Promise(resolve => { closed = resolve })
  const { fetcher, url } = await fixture(t, (request, response) => {
    response.on('close', closed)
    response.write('x'.repeat(4096))
  })
  await assert.rejects(fetcher.get(url, { maxBytes: 1024 }), isCode('too_large'))
  await disconnected
})

test('超时包含等待响应头和 DNS，不留下仍在读取的请求', { timeout: 20000 }, async t => {
  let closed
  let connected = false
  const disconnected = new Promise(resolve => { closed = resolve })
  const { fetcher, config, url } = await fixture(t, (request, response) => { connected = true; response.on('close', closed) }, { timeoutSeconds: 0.05 })
  await assert.rejects(fetcher.get(url), error => error.code === 'fetch_failed' && /超时/.test(error.message))
  if (connected) await disconnected
  await assert.rejects(createFetcher({ config, lookup: () => {} }).get(url), error => error.code === 'fetch_failed' && /超时/.test(error.message))
})

test('取消正在读的压缩响应会关闭连接，预先取消不会发送请求', { timeout: 20000 }, async t => {
  const controller = new AbortController()
  let visits = 0
  let closed
  const disconnected = new Promise(resolve => { closed = resolve })
  const { fetcher, url } = await fixture(t, (request, response) => {
    visits++
    response.on('close', closed)
    response.writeHead(200, { 'Content-Encoding': 'gzip' })
    response.write(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]))
    setImmediate(() => controller.abort())
  })
  await assert.rejects(fetcher.get(url, { signal: controller.signal }), error => error.name === 'AbortError')
  await disconnected
  await assert.rejects(fetcher.get(url, { signal: controller.signal }), error => error.name === 'AbortError')
  assert.equal(visits, 1)
})

test('htmlOnly 立即结束成功的非 HTML 响应，但仍读取 HTML 和错误页', { timeout: 20000 }, async t => {
  let closed
  const disconnected = new Promise(resolve => { closed = resolve })
  const { fetcher, url } = await fixture(t, (request, response) => {
    if (request.url === '/file') { response.on('close', closed); response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': '999999999' }); response.write('pdf') }
    else { response.writeHead(request.url === '/error' ? 403 : 200, { 'Content-Type': request.url === '/error' ? 'text/plain' : 'text/html' }); response.end('read me') }
  })
  const result = await fetcher.get(`${url}/file`, { htmlOnly: true, maxBytes: 1 })
  assert.equal(result.contentType, 'application/pdf')
  assert.equal(result.body, undefined)
  await disconnected
  for (const path of ['/html', '/error']) assert.equal((await fetcher.get(`${url}${path}`, { htmlOnly: true })).body.toString(), 'read me')
})

test('HTML 解码识别 GBK、Big5、Shift-JIS 和两种 meta 声明', () => {
  for (const [meta, bytes, expected] of [
    ['<meta charset="gbk">', [0xd6, 0xd0, 0xce, 0xc4], '中文'],
    ["<meta content='text/html; charset=big5' http-equiv='Content-Type'>", [0xa4, 0xa4, 0xa4, 0xe5], '中文'],
    ['<meta charset=shift_jis>', [0x93, 0xfa, 0x96, 0x7b], '日本'],
  ]) assert.equal(decodeHtml(Buffer.concat([Buffer.from(meta), Buffer.from(bytes)])), meta + expected)
})

test('响应头编码优先于 meta，没有声明时 UTF-8，未知编码通知一次', () => {
  const html = '<meta charset="big5"><p>中文</p>'
  assert.equal(decodeHtml(Buffer.from(html), 'utf-8'), html)
  assert.equal(decodeHtml(Buffer.from('<p>中文</p>')), '<p>中文</p>')
  const warnings = []
  assert.equal(decodeHtml(Buffer.from('<p>中文</p>'), 'made-up-encoding', { onWarning: warning => warnings.push(warning) }), '<p>中文</p>')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /UTF-8/)
})

test('完整下载收到 200 但带 Content-Range 时保留分片标记', async t => {
  const { fetcher, url } = await fixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Range': 'bytes 0-4/13' })
    res.end('%PDF-')
  })
  assert.equal((await fetcher.get(url)).contentRange, 'bytes 0-4/13')
})
