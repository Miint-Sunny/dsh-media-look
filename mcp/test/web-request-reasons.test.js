import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createFetcher } from '../../lib/look/web/fetch.js'
import { createLookup } from '../../lib/look/web/address.js'
import { createLadder } from '../../lib/look/web/ladder.js'
import { stepsOf } from '../../lib/look/web/sites.js'

/** 本机假服务加真的请求器和读取阶梯；无头 Chrome 一级只是读不了网页的占位，各测试只看直接请求和 Cookie 副本两级。 */
async function setup(t, handler, { cookies = [] } = {}) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const port = server.address().port
  const config = createConfig(Schema).resolveConfig({ web: { allowedPorts: [port], timeoutSeconds: 2, maxRedirects: 2, cookies: cookies.length ? [{ hosts: ['article.test'], file: '/fixture/cookies.txt' }] : [] } })
  const lookup = createLookup({ lookup: (host, options, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: ip => ip === '127.0.0.1' })
  const chrome = { async render() { throw Error('浏览器不在这条测试的范围内') } }
  const ladder = createLadder({ config, fetcher: createFetcher({ config, lookup }), chrome, ego: { usable: () => false }, siteMemory: { async startRung() {}, async remember() {} }, now: () => 0, readCookies: async () => cookies })
  const error = await ladder.read(`http://article.test:${port}/a`).then(() => assert.fail('读取应当失败'), failure => failure)
  return { error, port }
}
const reasons = error => Object.fromEntries(error.attempts.filter(a => a.rung === 'direct' || a.rung === 'cookie').map(a => [a.rung, a.reason]))

test('网页一直跳转：直接请求和 Cookie 副本两级都写跳转次数超过 web.maxRedirects，不写请求未完成', async t => {
  const { error } = await setup(t, (request, response) => { response.writeHead(302, { location: '/loop' }); response.end() }, { cookies: [{ name: 'sid', value: 'ok', domain: 'article.test', path: '/', secure: false, expires: 0, hostOnly: true }] })
  assert.deepEqual(reasons(error), { direct: 'too_many_redirects', cookie: 'too_many_redirects' })
  assert.match(error.message, /直接请求：网页跳转次数超过 web\.maxRedirects；使用 Cookie 副本请求：网页跳转次数超过 web\.maxRedirects/)
  assert.doesNotMatch(error.message, /请求未完成/)
  assert.equal(stepsOf(error.attempts).find(step => step.rung === 'direct').reason, 'too_many_redirects')
})

test('网页用了不支持的压缩格式：写压缩格式不支持并列出支持的三种，不写请求未完成', async t => {
  const { error } = await setup(t, (request, response) => { response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'zstd' }); response.end('x') })
  assert.equal(reasons(error).direct, 'unsupported_compression')
  assert.match(error.message, /直接请求：网页使用了不支持的压缩格式，仅支持 gzip、deflate 和 br/)
  assert.doesNotMatch(error.message, /请求未完成/)
})

test('Cookie 副本里有不安全字符：Cookie 副本一级写明原因和核对的配置，不向网站发请求', async t => {
  let visits = 0
  const { error } = await setup(t, (request, response) => { visits++; response.writeHead(403, { 'Content-Type': 'text/html' }); response.end('<html><body>Forbidden</body></html>') },
    { cookies: [{ name: 'sid', value: 'secret marker', domain: 'article.test', path: '/', secure: false, expires: 0, hostOnly: true }] })
  assert.deepEqual(reasons(error), { direct: 'http_403', cookie: 'cookie_header_invalid' })
  assert.match(error.message, /使用 Cookie 副本请求：Cookie 副本含有不安全字符，无法写入请求头，请检查 web\.cookies 登记的文件/)
  assert.doesNotMatch(error.message, /secret marker/)
  assert.equal(visits, 1)
})
