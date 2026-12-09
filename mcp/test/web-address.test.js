import test from 'node:test'
import assert from 'node:assert/strict'
import { isPublicAddress, checkUrl, createLookup } from '../../lib/look/web/address.js'

const ports = { allowedPorts: [80, 443] }
const resolve = (lookup, host, options = {}) => new Promise((resolve, reject) => {
  lookup(host, options, (error, address, family) => error ? reject(error) : resolve({ address, family }))
})

test('地址只允许公网 IPv4；拒绝私有、保留、多播和无效输入', () => {
  for (const ip of ['0.0.0.0', '0.255.255.255', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.9', '192.0.2.1', '192.88.99.1', '192.168.1.1', '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255', 'example.com', '127.1', '', '8.8.8.999']) {
    assert.equal(isPublicAddress(ip), false, ip)
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '198.17.255.255', '198.20.0.1', '223.255.255.255']) assert.equal(isPublicAddress(ip), true, ip)
})

test('IPv6 拒绝本地和保留范围并检查 mapped IPv4、NAT64 内嵌地址', () => {
  for (const ip of ['::', '::1', 'fe80::1', 'febf::1', 'fec0::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2001:db8::1', '2001:20::1', '2001::1', '2002:7f00:1::1', '3fff::1', '100::1', '64:ff9b:1::1', '::127.0.0.1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:c0a8:101', '64:ff9b::7f00:1', '64:ff9b::a00:1', 'fe80::1%lo0', 'not::an::ip']) assert.equal(isPublicAddress(ip), false, ip)
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::808:808']) assert.equal(isPublicAddress(ip), true, ip)
})

test('URL 拒绝其他协议、凭据、未允许端口和 localhost', () => {
  for (const url of ['ftp://a.com', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'http://u:p' + '@' + 'a.com/', 'http://u' + '@' + 'a.com/', 'http://a.com:22/', 'http://localhost/', 'http://A.LOCALHOST/', 'http://localhost./', 'http://sub.localhost./', 'bad url']) {
    assert.throws(() => checkUrl(url, ports), error => error.code === 'blocked_url' && /安全限制/.test(error.message), url)
  }
  assert.equal(checkUrl('https://example.com/a', ports).href, 'https://example.com/a')
  assert.equal(checkUrl('http://example.com:8080/', { allowedPorts: [8080] }).port, '8080')
})

test('解析的全部地址都要检查，任一私有答案阻止连接', async () => {
  const lookup = createLookup({ lookup: (host, options, cb) => {
    assert.equal(host, 'mixed.test')
    assert.equal(options.all, true)
    cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }])
  } })
  await assert.rejects(resolve(lookup, 'mixed.test'), error => error.code === 'blocked_url')
})

test('只交给连接第一个已检查的地址，兼容 Node 的 all 形式', async () => {
  const lookup = createLookup({ lookup: (host, options, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }]) })
  assert.deepEqual(await resolve(lookup, 'public.test'), { address: '8.8.8.8', family: 4 })
  assert.deepEqual(await resolve(lookup, 'public.test', { all: true }), { address: [{ address: '8.8.8.8', family: 4 }], family: undefined })
})

test('IP 字面量直接过守卫，localhost 不会触发 DNS', async () => {
  const lookup = createLookup({ lookup: () => assert.fail('字面量和 localhost 不应走 DNS') })
  for (const host of ['127.0.0.1', '::1', '[::1]', 'localhost', 'sub.localhost.']) await assert.rejects(resolve(lookup, host), error => error.code === 'blocked_url')
  assert.deepEqual(await resolve(lookup, '[2606:4700:4700::1111]'), { address: '2606:4700:4700::1111', family: 6 })
})

test('空 DNS 答案和解析错误不会变成可连接地址', async () => {
  await assert.rejects(resolve(createLookup({ lookup: (host, options, cb) => cb(null, []) }), 'empty.test'), error => error.code === 'fetch_failed')
  await assert.rejects(resolve(createLookup({ lookup: (host, options, cb) => cb(new Error('fixture DNS failure')) }), 'failed.test'), error => error.code === 'fetch_failed')
})

test('Fake IP 只允许 DNS 返回的 198.18.0.0/15，禁用后说明配置项', async () => {
  const dns = (...addresses) => (_host, _opts, cb) => cb(null, addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 })))
  for (const address of ['198.18.0.0', '198.18.0.146', '198.19.255.255']) {
    assert.deepEqual(await resolve(createLookup({ lookup: dns(address) }), 'example.com'), { address, family: 4 })
  }
  for (const host of ['198.18.0.146', '[::ffff:198.18.0.146]', 'localhost']) {
    await assert.rejects(resolve(createLookup({ lookup: dns('198.18.0.146') }), host), { code: 'blocked_url' })
  }
  const disabled = createLookup({ lookup: dns('198.18.0.146'), allowFakeIpRange: false })
  await assert.rejects(resolve(disabled, 'example.com'), error => error.code === 'blocked_url' && /web\.allowFakeIpRange/.test(error.message))
  for (const address of ['127.0.0.1', '192.168.1.2', '169.254.169.254', '198.51.100.4', 'not-an-ip']) {
    await assert.rejects(resolve(createLookup({ lookup: dns('198.18.0.146', address) }), 'example.com'), { code: 'blocked_url' })
  }
})

test('Fake IP 的 IPv6 网段 2001:2::/48 和 198.18.0.0/15 一样只认 DNS 答案', async () => {
  const dns = (...addresses) => (_host, _opts, cb) => cb(null, addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 })))
  // Clash TUN 开着 Fake IP 时，同一个域名同时解析出两个网段的假地址。
  assert.deepEqual(await resolve(createLookup({ lookup: dns('198.18.0.39', '2001:2::27') }), 'example.com'), { address: '198.18.0.39', family: 4 })
  for (const address of ['2001:2::', '2001:2::27', '2001:2:0:ffff:ffff:ffff:ffff:ffff']) {
    assert.deepEqual(await resolve(createLookup({ lookup: dns(address) }), 'example.com'), { address, family: 6 })
  }
  await assert.rejects(resolve(createLookup({ lookup: dns('2001:2::27') }), '[2001:2::27]'), { code: 'blocked_url' })
  const disabled = createLookup({ lookup: dns('198.18.0.39', '2001:2::27'), allowFakeIpRange: false })
  await assert.rejects(resolve(disabled, 'example.com'), error => error.code === 'blocked_url' && /web\.allowFakeIpRange/.test(error.message))
  for (const address of ['2001:2:1::1', '2001:3::1', '2001::1', '2001:db8::1', 'fd00::1', 'fe80::1']) {
    await assert.rejects(resolve(createLookup({ lookup: dns('2001:2::27', address) }), 'example.com'), { code: 'blocked_url' })
  }
})

test('Fake IP 的答案里有 198.18.0.0/15 时只连这个 IPv4，同时返回的 IPv6 答案不检查也不连', async () => {
  const dns = (...addresses) => (_host, _opts, cb) => cb(null, addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 })))
  // 各家的 IPv6 假地址网段不同：Xray 默认和 sing-box 文档是 2001:2::/48，GUI.for.SingBox 是 fc00::/18，mihomo 文档和 Clash Verge 的 DNS 覆写预填 fdfe:dcba:9876::/64；也可能夹着真实或内网的 IPv6。
  for (const v6 of ['fc00::27', 'fdfe:dcba:9876::27', '2001:2::27', '2606:4700:4700::1111', '::1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', 'fe80::1']) {
    for (const order of [[v6, '198.18.0.39'], ['198.18.0.39', v6]]) {
      assert.deepEqual(await resolve(createLookup({ lookup: dns(...order) }), 'example.com'), { address: '198.18.0.39', family: 4 }, order.join(' '))
    }
  }
  assert.deepEqual(await resolve(createLookup({ lookup: dns('fc00::27', '198.18.0.39') }), 'example.com', { all: true }), { address: [{ address: '198.18.0.39', family: 4 }], family: undefined })
  // IPv4 答案仍逐个检查；没有 198.18.0.0/15 的答案时，私有或保留的 IPv6 照旧整个拒绝。
  await assert.rejects(resolve(createLookup({ lookup: dns('198.18.0.39', '10.0.0.5', 'fc00::27') }), 'example.com'), { code: 'blocked_url' })
  for (const answers of [['8.8.8.8', 'fc00::27'], ['fc00::27'], ['fdfe:dcba:9876::27'], ['2001:2::27', 'fc00::27']]) {
    await assert.rejects(resolve(createLookup({ lookup: dns(...answers) }), 'example.com'), { code: 'blocked_url' }, answers.join(' '))
  }
  const disabled = createLookup({ lookup: dns('fc00::27', '198.18.0.39'), allowFakeIpRange: false })
  await assert.rejects(resolve(disabled, 'example.com'), error => error.code === 'blocked_url' && /web\.allowFakeIpRange/.test(error.message))
})
