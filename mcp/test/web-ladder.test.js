import test from 'node:test'
import assert from 'node:assert/strict'
import { createSiteMemory } from '../../lib/look/web/sites.js'
import { createLadder } from '../../lib/look/web/ladder.js'
import { createEgo } from '../../lib/look/web/ego.js'
import { createConfig } from '../../lib/config.js'
import Schema from '@deepseek-ai/schemastery'
const article = '<html><head><title>文章</title></head><body><article><h1>主题</h1><p>' + '这是一篇公开的长文章，正文有完整的信息。'.repeat(40) + '</p></article></body></html>'
const login = '<html><title>登录</title><body><input type="password"><p>请登录</p></body></html>'
const challenge = '<html><title>安全验证</title><body><div id="cf-chl-widget">请完成人机验证</div></body></html>'
function setup(overrides = {}, extra = {}) {
  let time = 1000; const records = new Map(), visits = [], progress = []
  const config = createConfig(Schema).resolveConfig(overrides)
  const siteMemory = createSiteMemory({ store: { read: async key => records.get(key), write: async (key, value) => records.set(key, value) }, now: () => time, days: 7 })
  const response = (html, status = 200, contentType = 'text/html') => ({ status, url: 'https://example.com/a', contentType, body: Buffer.from(html), html, title: '文章' })
  let direct = response(article), rendered = response(article)
  const fetcher = { get: async (url, options) => { visits.push(options.cookieHeader ? 'cookie' : 'direct'); return typeof direct === 'function' ? direct(url, options) : direct } }
  const chrome = { render: async (_url, options) => { visits.push(options.cookies ? 'chrome-cookie' : 'chrome'); return rendered } }
  const ego = extra.ego?.(config) ?? { usable: host => config.web.ego.sites.includes(host), read: async () => { visits.push('ego'); return { ...response(article), html: article } } }
  const ladder = createLadder({ config, fetcher, chrome, ego, siteMemory, now: () => time, readCookies: async () => [] })
  return { config, response, siteMemory, visits, ladder, progress, read: () => ladder.read('https://example.com/a', { progress: value => progress.push(value) }), direct: value => { direct = value }, rendered: value => { rendered = value }, advance: ms => { time += ms } }
}
test('直接正文停在 direct，记录站点和进度', async () => {
  const s = setup(); const result = await s.read()
  assert.equal(result.kind, 'page'); assert.equal(result.rung, 'direct'); assert.deepEqual(s.visits, ['direct'])
  assert.equal(await s.siteMemory.startRung('example.com'), 'direct'); assert.deepEqual(s.progress, [{ stage: 'web', rung: 'direct' }])
})
test('403 和 SPA 外壳升级 Chrome，并保留失败和跳过的原因', async () => {
  for (const [html, status, reason] of [['forbidden',403,'http_403'],['<html><div id="app"></div></html>',200,'too_short']]) {
    const s = setup(); s.direct(s.response(html, status)); const result = await s.read()
    assert.equal(result.rung, 'chrome'); assert.equal(result.attempts[0].reason, reason)
    assert.equal(result.attempts[1].reason, 'no_cookie'); assert.deepEqual(s.visits, ['direct', 'chrome'])
  }
})
test('无 cookie 的登录页说明要登录及配副本，不调用 cookie 级', async () => {
  const s = setup(); s.direct(s.response(login)); s.rendered(s.response(login))
  await assert.rejects(s.read(), e => e.code === 'fetch_failed' && /需要登录/.test(e.message) && /登记 Cookie 副本/.test(e.message))
  assert.deepEqual(s.visits, ['direct','chrome'])
})
test('有配置副本时登录页先升 cookie 直接请求', async () => {
  const s = setup({ web: { cookies: [{ hosts: ['example.com'], file: '/fixture/cookies' }] } })
  s.direct((_url, o) => s.response(o.cookieHeader ? article : login)); const result = await s.read()
  assert.equal(result.rung, 'cookie'); assert.deepEqual(s.visits, ['direct','cookie'])
})
test('验证页只升一次无头 Chrome；还是验证页、又没有获准级别就停，说明被拦', async () => {
  const s = setup(); s.direct(s.response(challenge)); s.rendered(s.response(challenge))
  await assert.rejects(s.read(), e => e.code === 'fetch_failed' && /返回验证页/.test(e.message))
  assert.deepEqual(s.visits, ['direct', 'chrome'])
})
test('直接请求是验证页、无头 Chrome 拿到正文时停在 chrome', async () => {
  const s = setup(); s.direct(s.response(challenge)); const result = await s.read()
  assert.equal(result.rung, 'chrome'); assert.equal(result.attempts[0].reason, 'challenge'); assert.deepEqual(s.visits, ['direct', 'chrome'])
})
test('Ego 只向配置允许的适配器分派', async () => {
  const s = setup({ web: { ego: { sites: ['example.com'] } } }); s.direct(s.response(login)); s.rendered(s.response(login))
  assert.equal((await s.read()).rung, 'ego'); assert.equal(s.visits.at(-1), 'ego')
  const disabled = setup(); disabled.direct(disabled.response(login)); disabled.rendered(disabled.response(login))
  await assert.rejects(disabled.read()); assert.ok(!disabled.visits.includes('ego'))
})
test('站点记忆 7 天内从 Chrome 起步，第 8 天回到 direct', async () => {
  const s = setup(); await s.siteMemory.remember('example.com', 'chrome')
  assert.equal((await s.read()).rung, 'chrome'); s.advance(8*86400000)
  assert.equal((await s.read()).rung, 'direct')
})
test('非 HTML 按文件返回，不升级或要求读取正文', async () => {
  for (const contentType of ['image/png','application/pdf','video/mp4']) {
    const s = setup(); s.direct({ ...s.response('',200,contentType), body: undefined })
    const result = await s.read(); assert.equal(result.kind, 'file'); assert.equal(result.contentType, contentType); assert.deepEqual(s.visits, ['direct'])
  }
})
test('地址拒绝、超大和取消不改走浏览器绕过', async () => {
  for (const code of ['blocked_url','too_large','ABORT_ERR']) {
    const s = setup(); s.direct(() => { throw Object.assign(Error('安全限制'), { code }) })
    await assert.rejects(s.read(), e => e.code === code); assert.deepEqual(s.visits, ['direct'])
  }
})
test('真实 Ego 适配器不能走地址守卫，点名的网站也不可用', async () => {
  let invoked = false; const config = setup({ web: { ego: { sites: ['example.com'] } } }).config
  const ego = createEgo({ config, run: async () => { invoked = true }, exists: () => true })
  assert.equal(ego.usable('example.com'), false)
  assert.equal(ego.usable('elsewhere.example'), false)
  await assert.rejects(ego.read('https://example.com/'), e => e.code === 'blocked_url' && /Ego/.test(e.message))
  assert.equal(invoked, false)
})
test('Chrome 为无正文403显示内部错误页时，保留网站403原因', async () => {
  const s=setup(); s.direct(s.response('',403)); s.rendered({...s.response('',403),url:'chrome-error://chromewebdata/'})
  await assert.rejects(s.read(), e=>e.code==='fetch_failed' && /无头 Chrome：HTTP 403/.test(e.message))
})
test('记忆 Chrome 不能跳过同站 PDF、图片和视频的文件类型探测', async () => {
  for (const contentType of ['application/pdf','image/png','video/mp4']) {
    const s=setup();await s.siteMemory.remember('example.com','chrome')
    s.direct((_url,options)=>{assert.equal(options.headersOnly,true);return {...s.response('',200,contentType),body:undefined}})
    const value=await s.read();assert.equal(value.kind,'file');assert.equal(value.contentType,contentType);assert.deepEqual(s.visits,['direct'])
  }
})
test('带 cookie 的 Chrome 记忆在文件探测后保留 cookie 下载级别', async () => {
  const s=setup({web:{cookies:[{hosts:['example.com'],file:'/fixture/cookies'}]}})
  await s.siteMemory.remember('example.com','chrome-cookie')
  s.direct((_url,options)=>{assert.equal(options.headersOnly,true);assert.equal(typeof options.cookieHeader,'function');return {...s.response('',200,'application/pdf'),body:undefined}})
  const value=await s.read();assert.equal(value.kind,'file');assert.equal(value.rung,'cookie');assert.deepEqual(s.visits,['cookie'])
})

test('Ego 点名的网站读不到时照常列出各级原因，Ego 一级写明暂不可用', async () => {
  const s = setup({ web: { ego: { sites: ['example.com'] } } }, { ego: config => createEgo({ config, run: async () => {}, exists: () => true }) })
  s.direct(s.response(login)); s.rendered(s.response(login))
  await assert.rejects(s.read(), e => e.code === 'fetch_failed' && /Ego 浏览器：[^；]*暂不可用/.test(e.message))
  assert.deepEqual(s.visits, ['direct', 'chrome'])
})
test('记住的级别现在用不了时（cookie 配置删了），从直接请求重新开始', async () => {
  const s = setup()
  await s.siteMemory.remember('example.com', 'chrome-cookie')
  const result = await s.read()
  assert.equal(result.rung, 'direct'); assert.deepEqual(s.visits, ['direct'])
})

test('站点偏好写入失败保留成功正文且不换浏览器重试', async () => {
  const s = setup()
  s.siteMemory.remember = async () => { throw Object.assign(Error('fixture'), { code: 'EIO' }) }
  const result = await s.read()
  assert.equal(result.rung, 'direct')
  assert.deepEqual(s.visits, ['direct'])
  assert.match(result.warnings.join(' '), /偏好/)
  assert.match(result.page.text, /公开的长文章/)
})

test('文件响应在直接读取和先探测类型时均保留状态码', async () => {
  for (const preflight of [false, true]) {
    const s = setup()
    if (preflight) await s.siteMemory.remember('example.com', 'chrome')
    s.direct(s.response('%PDF-', 206, 'application/pdf'))
    assert.equal((await s.read()).status, 206)
  }
})
