import test from 'node:test'
import assert from 'node:assert/strict'
import { readCookieCopy, cookieFileFor, cookieHeaderFor } from '../../lib/look/web/cookies.js'

const cookie = overrides => ({ name: 'sid', value: 'fixture-value', domain: 'example.test', path: '/', secure: false, httpOnly: false, expires: 0, hostOnly: false, ...overrides })
const now = 2000000000000

test('只读注入的 Netscape 副本，识别 HttpOnly、域名和会话过期时间', async () => {
  const cookies = await readCookieCopy('/fixture/cookies.txt', { read: async (file, encoding) => {
    assert.equal(file, '/fixture/cookies.txt')
    assert.equal(encoding, 'utf8')
    return '# Netscape HTTP Cookie File\r\n\r\n# normal comment\r\n#HttpOnly_.Example.test\tTRUE\t/\tTRUE\t0\tsid\tfixture-value\r\nexample.test\tFALSE\t/article\tFALSE\t2100000000\tarticle\tallowed\r\n'
  } })
  assert.deepEqual(cookies, [cookie({ secure: true, httpOnly: true }), cookie({ name: 'article', value: 'allowed', path: '/article', expires: 2100000000, hostOnly: true })])
})

test('配置只匹配完整主机或点分隔的子域名', () => {
  const config = { web: { cookies: [{ hosts: ['example.test'], file: '/fixture/cookies.txt' }] } }
  for (const host of ['example.test', 'WWW.EXAMPLE.TEST', 'a.b.example.test.']) assert.equal(cookieFileFor(config, host), '/fixture/cookies.txt')
  for (const host of ['notexample.test', 'example.test.evil.test', 'other.test']) assert.equal(cookieFileFor(config, host), undefined)
})

test('Netscape domain flag 区分精确主机和子域名', () => {
  const cookies = [cookie({ name: 'domain' }), cookie({ name: 'host', hostOnly: true })]
  assert.equal(cookieHeaderFor(cookies, 'https://example.test/', now), 'domain=fixture-value; host=fixture-value')
  assert.equal(cookieHeaderFor(cookies, 'https://sub.example.test/', now), 'domain=fixture-value')
  assert.equal(cookieHeaderFor(cookies, 'https://notexample.test/', now), '')
  assert.equal(cookieHeaderFor(cookies, 'https://example.test.evil.test/', now), '')
})

test('cookie 路径按完整路径段匹配，较长路径排在前面', () => {
  const cookies = [cookie({ name: 'root' }), cookie({ name: 'article', path: '/article' }), cookie({ name: 'child', path: '/article/' })]
  assert.equal(cookieHeaderFor(cookies, 'https://example.test/article', now), 'article=fixture-value; root=fixture-value')
  assert.equal(cookieHeaderFor(cookies, 'https://example.test/article/1?q=x', now), 'child=fixture-value; article=fixture-value; root=fixture-value')
  assert.equal(cookieHeaderFor(cookies, 'https://example.test/articles', now), 'root=fixture-value')
})

test('secure 只用于 HTTPS，已过期和正好到期的不发送，会话 cookie 仍可用', () => {
  const cookies = [cookie({ name: 'secure', secure: true }), cookie({ name: 'expired', expires: 1999999999 }), cookie({ name: 'boundary', expires: 2000000000 }), cookie({ name: 'future', expires: 2000000001 }), cookie({ name: 'session' })]
  assert.equal(cookieHeaderFor(cookies, 'https://example.test/', now), 'secure=fixture-value; future=fixture-value; session=fixture-value')
  assert.equal(cookieHeaderFor(cookies, 'http://example.test/', now), 'future=fixture-value; session=fixture-value')
})

test('只认合法 Netscape 行，损坏和 CRLF 注入不会把值写进错误', async () => {
  const invalid = [
    '[{"name":"sid","value":"secret-marker"}]',
    'example.test\tTRUE\t/\tFALSE\t0\tsid\tsecret-marker\rX-Injected: value',
    'example.test\tTRUE\t/\tFALSE\t0\tsid\tsecret-marker\nX-Injected: value',
    'example.test\tTRUE\t/\tFALSE\t0\tbad name\tsecret-marker',
    'example.test\tYES\t/\tFALSE\t0\tsid\tsecret-marker',
    'example.test\tTRUE\trelative\tFALSE\t0\tsid\tsecret-marker',
    'example.test\tTRUE\t/\tFALSE\tNaN\tsid\tsecret-marker',
  ]
  for (const body of invalid) await assert.rejects(readCookieCopy('/fixture/cookies.txt', { read: async () => body }), error => error.code === 'bad_config' && !error.message.includes('secret-marker'))
})

test('生成 Cookie 头拒绝控制字符和分隔符注入', () => {
  for (const unsafe of [cookie({ name: 'x\r\ny' }), cookie({ value: 'secret-marker\r\nX: x' }), cookie({ value: 'secret-marker; other=yes' })]) {
    assert.throws(() => cookieHeaderFor([unsafe], 'https://example.test/', now), error => error.code === 'bad_config' && !error.message.includes('secret-marker'))
  }
})

test('读取失败不回显文件内容或底层错误中的敏感值', async () => {
  await assert.rejects(readCookieCopy('/fixture/cookies.txt', { read: async () => { throw Error('secret-marker') } }), error => error.code === 'bad_config' && !error.message.includes('secret-marker'))
})
