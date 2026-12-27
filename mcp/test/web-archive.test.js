import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createArchive } from '../../lib/look/web/archive.js'
import { MemoryStore } from '../../test/support/memory-store.js'

const source = 'https://example.com/article?topic=science'
const timestamp = '20240102123456'
const clock = Date.UTC(2026, 10, 2, 16)
const failures = [{ rung: 'direct', ok: false, reason: 'http_503', ms: 5 }]
const json = value => ({ status: 200, contentType: 'application/json', body: Buffer.from(JSON.stringify(value)) })
const missing = () => json({ archived_snapshots: {} })
const found = (closest = {}) => json({ archived_snapshots: { closest: { available: true, url: 'http://web.archive.org/web/20130919044612/http://untrusted.example/', timestamp, status: '200', ...closest } } })
const html = '<html><head><title>旧文章</title></head><body><p>存档内容。</p></body></html>'
const snapshot = () => ({ status: 200, contentType: 'text/html', charset: 'utf-8', body: Buffer.from(html) })

function setup({ lookup = (_host,_options,done)=>done(null,[{address:"93.184.216.34",family:4}]), archive, cookies = [], sites = [], offlineOnly = false, now = () => clock, store = new MemoryStore(), withLock, respond = () => missing(), log } = {}) {
  const config = { offlineOnly, cloud: { timeZone: 'Asia/Shanghai' }, web: { allowedPorts: [80, 443], maxPageMB: 10, archive: { enabled: true, maxPerDay: 20, timeoutSeconds: 15, ...archive }, cookies, ego: { sites } } }
  const calls = [], logs = []
  const fetcher = { async get(url, options) { calls.push({ url, options }); return respond(url, options, calls.length) } }
  const reader = createArchive({ config, lookup, fetcher, store, now, withLock, log: log ?? (entry => logs.push(entry)) })
  return { config, calls, logs, store, reader }
}
const reason = value => error => error.code === 'fetch_failed' && error.archiveReason === value

test('已配置视频下载 cookie 的站点及子域也不交给存档', async () => {
  const s=setup();s.config.download={cookiesFile:'/fixture/bili.cookies',allowedHosts:['bilibili.com']}
  assert.deepEqual(s.reader.usable('https://h5.bilibili.com/article',failures),{ok:false,reason:'cookie_site'})
  await assert.rejects(s.reader.read('https://h5.bilibili.com/article'),reason('cookie_site'));assert.equal(s.calls.length,0)
})
test('快照编码无法识别时保留UTF8回退警告', async () => {
  const s=setup({respond:(_url,_options,count)=>count===1?found():{...snapshot(),charset:'unknown-encoding'}})
  const result=await s.reader.read(source);assert.match(result.warnings.join(''),/UTF-8/)
})
test('存档服务429正文读取失败也保留限流原因且不重试',async()=>{
  const s=setup({respond:()=>{throw Object.assign(Error('no body'),{code:'fetch_failed',webReason:'network_error',httpStatus:429})}})
  await assert.rejects(s.reader.read(source),reason('rate_limited'));assert.equal(s.calls.length,1)
})

test('存档默认关闭；直接调用 read 也不会扣额或请求', async () => {
  const s = setup({ archive: { enabled: false } })
  assert.deepEqual(s.reader.usable(source, failures), { ok: false, reason: 'disabled' })
  await assert.rejects(s.reader.read(source), reason('disabled'))
  assert.equal(s.calls.length, 0)
  assert.equal(s.store.rows.size, 0)
  delete s.config.web.archive
  assert.equal(s.reader.usable(source, failures).ok, false)
})

test('仅接受 5xx 和超时，跳过和成功类型探测不冒充正文成功', () => {
  const { reader } = setup()
  for (const why of ['http_500', 'http_503', 'http_599', 'timeout']) {
    assert.deepEqual(reader.usable(source, [{ rung: 'direct', ok: true, purpose: 'type' }, { rung: 'cookie', skipped: true, ok: false, reason: 'no_cookie' }, { rung: 'chrome', ok: false, reason: why }]), { ok: true }, why)
  }
  for (const attempts of [[], [{ skipped: true, ok: false, reason: 'no_cookie' }], [{ purpose: 'type', ok: true }]]) assert.deepEqual(reader.usable(source, attempts), { ok: false, reason: 'no_failure' })
  assert.deepEqual(reader.usable(source, [...failures, { rung: 'chrome', ok: true }]), { ok: false, reason: 'already_read' })
  for (const why of ['http_404', 'http_410', 'network_error', 'too_short', 'request_failed', 'http_400', 'http_600', 'invalid_response']) assert.deepEqual(reader.usable(source, [...failures, { ok: false, reason: why }]), { ok: false, reason: 'unsupported_failure' })
})

test('任一实际登录、限流、拒绝访问或付费墙都阻止存档', () => {
  const { reader } = setup()
  for (const why of ['http_401', 'http_402', 'http_403', 'http_429', 'login', 'challenge', 'paywall']) {
    assert.deepEqual(reader.usable(source, [...failures, { rung: 'chrome', ok: false, reason: why }]), { ok: false, reason: 'access_restricted' }, why)
  }
  assert.deepEqual(reader.usable(source, [...failures, { skipped: true, ok: false, reason: 'challenge' }]), { ok: true })
})

test('只允许公开HTTPS；私有IP、localhost、单标签和内部后缀不外发', async () => {
  const s = setup()
  for (const url of ['http://example.com/', 'ftp://example.com/', 'https://u:p' + '@' + 'example.com/', 'https://example.com:22/', 'https://127.0.0.1/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[64:ff9b::7f00:1]/', 'https://localhost/', 'https://printer/', 'https://machine.local/', 'https://host.internal/', 'https://host.lan/', 'https://router.home.arpa/', 'https://host.localdomain/', 'https://host.corp/', 'https://host.test/', 'https://host.invalid/', 'https://host.example/', 'https://host.onion/']) {
    assert.deepEqual(s.reader.usable(url, failures), { ok: false, reason: 'ineligible_url' }, url)
    await assert.rejects(s.reader.read(url), reason('ineligible_url'))
  }
  assert.equal(s.reader.usable('https://8.8.8.8/', failures).ok, true)
  assert.equal(s.reader.usable('https://[2606:4700:4700::1111]/', failures).ok, true)
  assert.equal(s.calls.length, 0)
  assert.equal(s.store.rows.size, 0)
})

test('查询参数按解码后的名字检查敏感片段；fragment丢弃，普通查询可保留', async () => {
  const s = setup()
  for (const key of ['token', 'apiKey', 'SIGnature', 'session_id', 'code', 'AUTH', 'password', '%74oken', 'sid', 'credential', 'x-amz-security-token', 'ticket', 'user', 'pass', 'access', 'custom_field']) {
    const url = `https://example.com/?${key}=secret-marker`
    assert.deepEqual(s.reader.usable(url, failures), { ok: false, reason: 'sensitive_url' }, key)
    await assert.rejects(s.reader.read(url), error => reason('sensitive_url')(error) && !error.message.includes('secret-marker'))
  }
  assert.deepEqual(s.reader.usable(`${source}#token=secret-marker`, failures), { ok: true })
  await s.reader.read(`${source}#token=secret-marker`)
  assert.equal(new URL(s.calls[0].url).searchParams.get('url'), source)
  assert.ok(!s.calls[0].url.includes('secret-marker'))
})

test('畸形DNS主机不能借额外尾点或空标签冒充公开多标签主机', async () => {
  const s = setup()
  for (const url of ['https://printer../', 'https://host.local../', 'https://foo..example.com/', 'https://_private.example.com/']) {
    assert.deepEqual(s.reader.usable(url, failures), { ok: false, reason: 'ineligible_url' }, url)
    await assert.rejects(s.reader.read(url), reason('ineligible_url'))
  }
  assert.equal(s.calls.length, 0)
})

test('cookie或Ego授权主机及子域不交给存档，offlineOnly也不外发', async () => {
  for (const [s, expected] of [
    [setup({ cookies: [{ hosts: ['example.com'], file: '/fixture/never-read.cookies' }] }), 'cookie_site'],
    [setup({ sites: ['example.com'] }), 'ego_site'],
    [setup({ offlineOnly: true }), 'offline'],
  ]) {
    for (const url of [source, 'https://SUB.EXAMPLE.COM./article']) {
      assert.deepEqual(s.reader.usable(url, failures), { ok: false, reason: expected })
      await assert.rejects(s.reader.read(url), reason(expected))
    }
    assert.equal(s.calls.length, 0)
  }
  assert.equal(setup({ sites: ['notexample.com'] }).reader.usable(source, failures).ok, true)
})

test('只构造两个固定只读接口，忽略API给出的快照URL，并以原URL返回HTML和日期', async () => {
  const s = setup({ respond: (url, options, count) => count === 1 ? found({ url: 'https://attacker.example/collect?token=secret-marker' }) : snapshot() })
  const result = await s.reader.read(`${source}#private-fragment`)
  const expectedSnapshot = `https://web.archive.org/web/${timestamp}id_/${source}`
  assert.deepEqual(result, { html, snapshotUrl: expectedSnapshot, timestamp })
  assert.equal(s.calls.length, 2)
  const api = new URL(s.calls[0].url)
  assert.equal(api.origin, 'https://archive.org')
  assert.equal(api.pathname, '/wayback/available')
  assert.deepEqual([...api.searchParams], [['url', source]])
  assert.equal(s.calls[1].url, expectedSnapshot)
  for (const call of s.calls) {
    assert.equal(call.options.cookieHeader, undefined)
    assert.equal(call.options.timeoutMs, 15000)
    assert.equal(call.options.maxBytes, 10 * 1024 * 1024)
    assert.ok(call.options.signal instanceof AbortSignal)
    assert.equal(call.options.validateUrl(new URL(call.url)), true)
    for (const wrong of ['http://archive.org/wayback/available', 'https://archive.org/other', 'https://web.archive.org/web/20200101000000id_/https://elsewhere.example/', 'https://attacker.example/']) assert.equal(call.options.validateUrl(new URL(wrong)), false, wrong)
    const changed = new URL(call.url); changed.searchParams.set('extra', 'leak')
    assert.equal(call.options.validateUrl(changed), false)
    assert.ok(!/\/save\//.test(call.url))
  }
  assert.equal(JSON.parse([...s.store.rows.values()][0]).count, 1)
})

test('没有快照或不可用快照只查询一次', async () => {
  for (const response of [missing(), found({ available: false }), found({ status: '404' })]) {
    const s = setup({ respond: () => response })
    assert.equal(await s.reader.read(source), undefined)
    assert.equal(s.calls.length, 1)
  }
})

test('JSON结构、状态与时间字段损坏时不请求快照', async () => {
  const invalid = [
    { status: 200, body: Buffer.from('{ broken') }, json(null), json([]), json({}), json({ archived_snapshots: [] }),
    json({ archived_snapshots: { closest: null } }), json({ archived_snapshots: { closest: [] } }),
    found({ available: 'true' }), found({ status: 200 }), found({ timestamp: 20240102123456 }),
    ...['20240102', '20240102123456/extra', '20240230000000', '20241301000000', '20240101246000', '00000101000000', '20990101000000'].map(timestamp => found({ timestamp })),
  ]
  for (const response of invalid) {
    const s = setup({ respond: () => response })
    await assert.rejects(s.reader.read(source), reason('invalid_response'))
    assert.equal(s.calls.length, 1)
  }
})

test('最终响应URL离开精确接口或快照不是HTML时拒绝返回正文', async () => {
  for (const respond of [
    () => ({ ...missing(), url: 'https://elsewhere.example/' }),
    (url, options, count) => count === 1 ? found() : { ...snapshot(), url: 'https://elsewhere.example/' },
    (url, options, count) => count === 1 ? found() : { ...snapshot(), contentType: 'application/pdf' },
  ]) {
    const s = setup({ respond })
    await assert.rejects(s.reader.read(source), error => ['redirect_blocked', 'invalid_response'].includes(error.archiveReason))
  }
})

test('默认每天20次，第21次不请求；已有快照的两次HTTP只扣一次', async () => {
  const s = setup()
  for (let index = 0; index < 20; index++) await s.reader.read(source)
  await assert.rejects(s.reader.read(source), reason('daily_limit'))
  assert.equal(s.calls.length, 20)
  assert.equal(JSON.parse([...s.store.rows.values()][0]).count, 20)
})

test('同实例并发预扣不会超额，拒绝的调用不污染队列', async () => {
  const s = setup({ archive: { maxPerDay: 2 } })
  const results = await Promise.allSettled(Array.from({ length: 9 }, () => s.reader.read(source)))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2)
  assert.equal(results.filter(result => result.status === 'rejected' && reason('daily_limit')(result.reason)).length, 7)
  assert.equal(s.calls.length, 2)
})

test('共享withLock让不同实例共享同一每日上限', async () => {
  const store = new MemoryStore(), queues = new Map()
  const withLock = (key, signal, work) => {
    const task = (queues.get(key) ?? Promise.resolve()).then(() => work(signal))
    queues.set(key, task.catch(() => {}))
    return task
  }
  const a = setup({ archive: { maxPerDay: 1 }, store, withLock })
  const b = setup({ archive: { maxPerDay: 1 }, store, withLock })
  const results = await Promise.allSettled([a.reader.read(source), b.reader.read(source)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected' && reason('daily_limit')(result.reason)).length, 1)
  assert.equal(a.calls.length + b.calls.length, 1)
})

test('每日计数按配置时区跨日，新实例继续读取已有额度', async () => {
  let time = Date.UTC(2026, 10, 2, 15, 59, 59)
  const store = new MemoryStore()
  const s = setup({ archive: { maxPerDay: 1 }, store, now: () => time })
  await s.reader.read(source)
  await assert.rejects(setup({ archive: { maxPerDay: 1 }, store, now: () => time }).reader.read(source), reason('daily_limit'))
  time += 1000
  await s.reader.read(source)
  assert.deepEqual([...store.rows.values()].map(text => JSON.parse(text)).map(row => [row.date, row.count]), [['2026-11-02', 1], ['2026-11-03', 1]])
})

test('损坏的计数或读写失败均不请求，不退款', async () => {
  for (const text of ['bad json', 'null', '[]', '{"version":1,"date":"2026-11-03","count":-1}', '{"version":1,"date":"2026-11-03","count":0.5}', '{"version":1,"date":"2026-11-03","count":"0"}', '{"version":1,"date":"2026-11-02","count":0}']) {
    const s = setup({ store: { read: async () => text, write: async () => assert.fail('损坏账本不能被覆盖') } })
    await assert.rejects(s.reader.read(source), reason('quota_invalid'))
    assert.equal(s.calls.length, 0)
  }
  for (const stage of ['read', 'write']) {
    const s = setup({ store: { read: async () => { if (stage === 'read') throw Error('secret-marker'); return undefined }, write: async () => { throw Error('secret-marker') } } })
    await assert.rejects(s.reader.read(source), error => reason('quota_unavailable')(error) && !error.message.includes('secret-marker'))
    assert.equal(s.calls.length, 0)
  }
  const s = setup({ archive: { maxPerDay: 1 }, respond: () => ({ status: 503 }) })
  await assert.rejects(s.reader.read(source), reason('http_503'))
  await assert.rejects(s.reader.read(source), reason('daily_limit'))
  assert.equal(s.calls.length, 1)
})

test('两个接口各自遇到429立即停止且不重试，额度保留', async () => {
  for (const stage of [1, 2]) {
    const s = setup({ respond: (url, options, count) => count === stage ? { status: 429 } : found() })
    await assert.rejects(s.reader.read(source), reason('rate_limited'))
    assert.equal(s.calls.length, stage)
    assert.equal(JSON.parse([...s.store.rows.values()][0]).count, 1)
    assert.equal(s.logs.at(-1).outcome, 'http_429')
  }
})

test('每次外发只记时间、原主机、阶段和结果，不写路径、查询串或API快照地址', async () => {
  const s = setup({ respond: (url, options, count) => count === 1 ? found({ url: 'https://attacker.example/secret-marker' }) : snapshot() })
  await s.reader.read('https://example.com/private-path/secret-marker?topic=science#private-fragment')
  assert.deepEqual(s.logs, [
    { time: '2026-11-02T16:00:00.000Z', host: 'example.com', stage: 'available', outcome: 'http_200' },
    { time: '2026-11-02T16:00:00.000Z', host: 'example.com', stage: 'snapshot', outcome: 'http_200' },
  ])
  assert.ok(!JSON.stringify(s.logs).includes('secret-marker'))
})

test('默认日志写stderr并使用中文前缀，stdout仍可专供MCP协议', () => {
  const code = `
    import {createArchive} from './lib/look/web/archive.js'
    import {MemoryStore} from './test/support/memory-store.js'
    const config={cloud:{timeZone:'UTC'},web:{allowedPorts:[443],maxPageMB:1,archive:{enabled:true,maxPerDay:1,timeoutSeconds:1},cookies:[],ego:{sites:[]}}}
    const archive=createArchive({config,lookup:(_host,_options,done)=>done(null,[{address:"93.184.216.34",family:4}]),store:new MemoryStore(),now:()=>${clock},fetcher:{get:async()=>({status:200,body:Buffer.from(JSON.stringify({archived_snapshots:{}}))})}})
    await archive.read('https://example.com/private-path/secret-marker?topic=science')
    process.stdout.write('protocol-only')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: new URL('../../', import.meta.url), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'protocol-only')
  assert.match(result.stderr, /网页存档.*example\.com/)
  assert.ok(!result.stderr.includes('private-path') && !result.stderr.includes('secret-marker'))
})

test('只有明确传输错误标记归为网络或超时，其他异常不回显原始消息', async () => {
  for (const [webReason, expected] of [['network_error', 'network_error'], ['timeout', 'timeout'], [undefined, 'invalid_response']]) {
    const s = setup({ respond: () => { throw Object.assign(Error('secret-marker'), { webReason }) } })
    await assert.rejects(s.reader.read(source), error => reason(expected)(error) && !error.message.includes('secret-marker'))
    assert.equal(s.calls.length, 1)
    assert.equal(s.logs[0].outcome, expected)
  }
})

test('整次read超时覆盖两个请求，取消传递且预先取消不扣额', { timeout: 20000 }, async () => {
  // 时限内要走完第一个请求并发出第二个，留 1 秒。
  const s = setup({ archive: { timeoutSeconds: 1 }, respond: (url, options, count) => count === 1 ? found() : new Promise(() => {}) })
  await assert.rejects(s.reader.read(source), reason('timeout'))
  assert.equal(s.calls.length, 2)
  assert.equal(s.calls[1].options.signal.aborted, true)
  assert.equal(s.logs.at(-1).outcome, 'timeout')
  const controller = new AbortController()
  const cancelled = setup({ respond: () => { controller.abort(); return new Promise(() => {}) } })
  await assert.rejects(cancelled.reader.read(source, { signal: controller.signal }), error => error.name === 'AbortError')
  assert.equal(cancelled.calls[0].options.signal.aborted, true)
  const fresh = setup()
  await assert.rejects(fresh.reader.read(source, { signal: controller.signal }), error => error.name === 'AbortError')
  assert.equal(fresh.calls.length, 0)
  assert.equal(fresh.store.rows.size, 0)
})

test('发送存档请求之前确认原站域名解析为公网地址，失败时不扣额',async()=>{
 for(const answers of [null,[],['10.0.0.1'],['198.18.0.10'],['93.184.216.34','127.0.0.1']]){
  const s=setup({lookup:(_host,_options,done)=>done(answers?null:Error('域名解析失败'),answers?.map(address=>({address,family:4})))})
  assert.equal(s.reader.usable(source,failures).ok,true)
  await assert.rejects(s.reader.read(source),reason('ineligible_url'))
  assert.equal(s.calls.length,0)
  assert.equal(s.store.rows.size,0)
 }
})
