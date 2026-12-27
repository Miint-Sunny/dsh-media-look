import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import dgram from 'node:dgram'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import puppeteer from 'puppeteer-core'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createLookup } from '../../lib/look/web/address.js'
import { startGuardProxy } from '../../lib/look/web/proxy.js'
import { createChrome } from '../../lib/look/web/chrome.js'

const defaults = createConfig(Schema).resolveConfig({})
const chromeAvailable = await access(defaults.web.chrome.path).then(() => true, () => false)
// 假的 launch 不看路径；本机没装 Chrome 或 Edge 时默认路径为空，渲染在启动前就报未找到，所以这些用例给固定路径。
const fakeChrome = { path: '/fixture/Google Chrome' }
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
// 产品默认的页面时限是 30 秒，慢机器上冷启动浏览器就可能用完；与时限无关的用例用 120 秒。
const PAGE_TIMEOUT_SECONDS = 120
/** 接管渲染的总时限定时器，由用例在条件成立后调用返回的函数触发超时，结果与浏览器启动和加载页面的快慢无关。
 * 产品先用 pageTimeoutSeconds 建自己的定时器，再启动浏览器，所以只接管这个时长的第一个定时器。 */
const HELD_TIMEOUT_SECONDS = 600
function holdPageTimeout(t) {
  const real = globalThis.setTimeout
  let expire
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (expire || ms !== HELD_TIMEOUT_SECONDS * 1000) return real(callback, ms, ...args)
    expire = callback
    return real(() => {}, 0)
  })
  return () => { assert.ok(expire, '渲染应已设置总时限定时器'); expire() }
}
/** 记下截图前的准备：settles 是等待图片和字体的次数（每屏一次，回到顶部后一次），waited() 是主文档返回到开始截图的毫秒数，不含启动浏览器。 */
function watchScreenshot(records = {}) {
  records.settles = 0
  let loadedAt, shotAt
  records.waited = () => shotAt - loadedAt
  records.customize = async page => {
    const goto = page.goto.bind(page), evaluate = page.evaluate.bind(page), screenshot = page.screenshot.bind(page)
    page.goto = async (...args) => { const response = await goto(...args); loadedAt = Date.now(); return response }
    page.evaluate = (run, ...args) => { if (args.length === 2 && args[1] === true) records.settles++; return evaluate(run, ...args) }
    page.screenshot = (...args) => { shotAt = Date.now(); return screenshot(...args) }
  }
  return records
}
async function fixture(t, { launch = puppeteer.launch, allowedPorts = [80,443], chrome = {}, web = {}, lookup } = {}) {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'media-look-chrome-test-'))
  const config = { ...defaults, web: { ...defaults.web, ...web, allowedPorts, chrome: { ...defaults.web.chrome, pageTimeoutSeconds: PAGE_TIMEOUT_SECONDS, ...chrome } } }
  let proxy, starts = 0
  const instance = createChrome({ config, tmpRoot, launch, proxy: async options => {
    starts++
    proxy = await startGuardProxy({ ...options, lookup: lookup ?? createLookup({ lookup: (_host,_opts,cb) => cb(null,[{ address:'10.0.0.1', family:4 }]) }) })
    return proxy
  } })
  t.after(async () => { await instance.close(); await rm(tmpRoot, { recursive:true, force:true }) })
  return { instance, tmpRoot, get proxy() { return proxy }, get starts() { return starts } }
}
async function serve(t, handler) {
  const server = http.createServer(handler); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return server.address().port
}
const localLookup = createLookup({ lookup: (host,_opts,cb) => cb(null,[{ address:host === 'article.test' || host === 'other.test' ? '127.0.0.1' : '10.0.0.1', family:4 }]), isAllowed: ip => ip === '127.0.0.1' })
function recordingLaunch(records, customize) {
  return async options => {
    const browser = await puppeteer.launch(options)
    records.push({ process:browser.process(), profile:options.userDataDir })
    if (customize) {
      const newPage = browser.newPage.bind(browser)
      browser.newPage = async () => { const page = await newPage(); await customize(page, browser); return page }
    }
    return browser
  }
}
function dead(child) { assert.ok(child.exitCode !== null || child.signalCode !== null, '浏览器进程应已退出') }

test('代理按需启动，close之前没渲染就不启动', async t => {
  const f = await fixture(t)
  assert.equal(f.starts, 0)
  await f.instance.close()
  assert.equal(f.starts, 0)
  await assert.rejects(f.instance.render('https://article.test/'), { code:'fetch_failed' })
})
test('真的Chrome：主文档已返回403时，后续超时保留拒绝状态', { skip:!chromeAvailable, timeout:120000 }, async t => {
  const port = await serve(t, (req,res) => {
    if (req.url === '/pending.png') return
    res.writeHead(403, { 'Content-Type':'text/html' })
    res.end('<title>Forbidden</title><img src="/pending.png">')
  })
  let mainStatus
  const loaded = deferred()
  const launch = recordingLaunch([], async page => {
    const goto = page.goto.bind(page)
    page.goto = async (url, options) => {
      const response = await goto(url, { ...options, waitUntil:'domcontentloaded' })
      mainStatus = response.status()
      loaded.resolve()
      // 图片请求保持打开时网络空闲不会到来：挂起导航 Promise，由渲染自身的总时限中止。
      return new Promise(() => {})
    }
  })
  const expire = holdPageTimeout(t)
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup, chrome:{ pageTimeoutSeconds:HELD_TIMEOUT_SECONDS }, launch })
  const rejected = assert.rejects(f.instance.render(`http://article.test:${port}/`), { code:'fetch_failed', webReason:'timeout', responded:true, httpStatus:403 })
  await loaded.promise
  expire()
  await rejected
  assert.equal(mainStatus, 403)
})

test('真的Chrome：脚本和子框架访问本机秘密服务器都被代理阻挡', { skip:!chromeAvailable }, async t => {
  let hits = 0
  const port = await serve(t, (_req,res) => { hits++; res.end('secret') })
  const records = []
  const f = await fixture(t, { allowedPorts:[port,443], launch:recordingLaunch(records, async page => {
    page.goto = async () => {
      await page.setContent(`<title>隔离网页</title><script>fetch('http://127.0.0.1:${port}/secret').catch(()=>{})</script><iframe src="http://127.0.0.1:${port}/secret-frame"></iframe>`, { waitUntil:'load' })
      // 等代理拦下这两个请求。机器很忙时，setContent 之后 Chrome 可能不发出网络空闲的信号，不能用它判断。
      for (const deadline = Date.now() + 60000; f.proxy.blocked() < 2;) {
        assert.ok(Date.now() < deadline, '脚本和子框架的请求应已被代理拦下')
        await delay(20)
      }
      return { status:() => 200, headers:() => ({}) }
    }
  }) })
  const result = await f.instance.render('https://article.test/')
  assert.equal(result.title, '隔离网页')
  assert.equal(hits, 0)
  assert.ok(f.proxy.blocked() >= 2)
  assert.ok(result.notes.some(note => note.includes('安全限制')))
  dead(records[0].process)
  assert.deepEqual(await readdir(f.tmpRoot), [])
})

test('真的Chrome：浏览器自己发起的请求不出代理，只连网页请求过的主机', { skip:!chromeAvailable }, async t => {
  const asked = []
  const lookup = createLookup({ lookup: (host,_opts,cb) => { asked.push(host); cb(null,[{ address:host === 'article.test' || host === 'other.test' ? '127.0.0.1' : '10.0.0.1', family:4 }]) }, isAllowed: ip => ip === '127.0.0.1' })
  let imageHits = 0
  const imagePort = await serve(t, (_req,res) => { imageHits++; res.writeHead(200,{ 'Content-Type':'image/svg+xml' }); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>') })
  // 页面正文拖 3 秒才结束，让 Chrome 的后台服务有时间发请求。
  const port = await serve(t, (_req,res) => {
    res.writeHead(200,{ 'Content-Type':'text/html; charset=utf-8' })
    res.write(`<title>本机页</title><img src="http://other.test:${imagePort}/a.svg">`)
    setTimeout(() => res.end('<p>完</p>'), 3000)
  })
  const f = await fixture(t, { allowedPorts:[port,imagePort], lookup })
  const result = await f.instance.render(`http://article.test:${port}/`)
  assert.equal(result.title, '本机页')
  assert.equal(imageHits, 1)
  assert.deepEqual([...new Set(asked)].sort(), ['article.test','other.test'])
  assert.equal(f.proxy.blocked(), 0)
  assert.ok(!result.notes.some(note => note.includes('安全限制')))
})

test('真的Chrome：网页触发的下载被拒绝，不写进下载目录', { skip:!chromeAvailable }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'media-look-chrome-home-'))
  t.after(() => rm(home, { recursive:true, force:true }))
  await mkdir(join(home, 'Downloads'))
  let downloads = 0
  const port = await serve(t, (req,res) => {
    if (req.url === '/note') { downloads++; res.writeHead(200,{ 'Content-Type':'text/plain', 'Content-Disposition':'attachment; filename="media-look-probe.txt"' }); res.end('planted'); return }
    res.writeHead(200,{ 'Content-Type':'text/html; charset=utf-8' })
    res.end(`<title>下载页</title><script>const a=document.createElement('a');a.href='/note';a.download='';document.documentElement.append(a);a.click()</script>`)
  })
  // 把 Chrome 的家目录指到临时目录，没拦住时文件也只会落在这里。
  const launch = options => puppeteer.launch({ ...options, env:{ ...options.env, HOME:home, CFFIXED_USER_HOME:home } })
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup, launch })
  const result = await f.instance.render(`http://article.test:${port}/`)
  assert.equal(result.title, '下载页')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(await readdir(join(home, 'Downloads')), [])
})

test('真的Chrome：渲染后的 HTML 超过 web.maxPageMB 时报 too_large，不交出正文', { skip:!chromeAvailable }, async t => {
  const port = await serve(t, (_req,res) => {
    res.writeHead(200,{ 'Content-Type':'text/html; charset=utf-8' })
    res.end(`<title>大页</title><script>document.documentElement.append('字'.repeat(1200000))</script>`)
  })
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup, web:{ maxPageMB:1 } })
  await assert.rejects(f.instance.render(`http://article.test:${port}/`), { code:'too_large' })
})

test('启动 Chrome 时不接管宿主进程的 SIGINT、SIGTERM、SIGHUP，也不允许下载', async t => {
  const seen = []
  const f = await fixture(t, { chrome: fakeChrome, launch: async options => { seen.push(options); throw new Error('不真的启动') } })
  await assert.rejects(f.instance.render('https://article.test/'))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].handleSIGINT, false); assert.equal(seen[0].handleSIGTERM, false); assert.equal(seen[0].handleSIGHUP, false)
  assert.deepEqual(seen[0].downloadBehavior, { policy:'deny' })
})

test('真的Chrome：顶层私有地址拒绝为blocked_url而非网页403', { skip:!chromeAvailable }, async t => {
  let hits = 0
  const port = await serve(t, (_req,res) => { hits++; res.end('secret') })
  const f = await fixture(t, { allowedPorts:[port] })
  await assert.rejects(f.instance.render(`http://127.0.0.1:${port}/secret`), { code:'blocked_url' })
  assert.equal(hits, 0)
  assert.deepEqual(await readdir(f.tmpRoot), [])
})

test('真的Chrome：页面超时后进程与临时配置目录都已清理', { skip:!chromeAvailable, timeout:120000 }, async t => {
  const reached = deferred()
  const port = await serve(t, () => reached.resolve())
  const records = []
  const expire = holdPageTimeout(t)
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup, chrome:{ pageTimeoutSeconds:HELD_TIMEOUT_SECONDS }, launch:recordingLaunch(records) })
  const result = f.instance.render(`http://article.test:${port}/hang`)
  // 网站一直没有应答：报错写明主框架没有收到过响应。
  const rejected = assert.rejects(result, error => error.code === 'fetch_failed' && error.webReason === 'timeout' && /超时/.test(error.message) && error.responded === false)
  // 服务器收到页面请求后才触发超时，不会落在启动浏览器的阶段。
  await reached.promise
  expire()
  await rejected
  assert.equal(records.length, 1)
  dead(records[0].process)
  assert.deepEqual(await readdir(f.tmpRoot), [])
})

test('真的Chrome：取消与close会清理在途渲染并拒绝排队请求', { skip:!chromeAvailable }, async t => {
  const reached = deferred()
  const port = await serve(t, () => reached.resolve())
  const records = []
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup, chrome:{ maxBrowsers:1 }, launch:recordingLaunch(records) })
  const controller = new AbortController()
  const first = f.instance.render(`http://article.test:${port}/hang`, { signal:controller.signal })
  const firstRejected = assert.rejects(first, { code:'fetch_failed' })
  await reached.promise
  const queued = f.instance.render(`http://article.test:${port}/queued`)
  const queuedRejected = assert.rejects(queued, { code:'fetch_failed' })
  controller.abort()
  await f.instance.close()
  await Promise.all([firstRejected,queuedRejected])
  assert.equal(records.length, 1)
  dead(records[0].process)
  assert.deepEqual(await readdir(f.tmpRoot), [])
})

test('三个render最多两个同时运行，第三个等前一个退出再开始', async t => {
  const entered = [deferred(),deferred(),deferred()]
  const released = [deferred(),deferred(),deferred()]
  let launches = 0, running = 0, peak = 0
  const launch = async () => {
    const index = launches++; running++; peak = Math.max(peak,running)
    return { process:() => null, async close() { running-- }, async newPage() { return {
      async setViewport() {}, async setRequestInterception() {}, on() {}, async setBypassServiceWorker() {},
      async goto() { entered[index].resolve(); await released[index].promise; return { status:() => 200, headers:() => ({}) } },
      async evaluate() { return 0 }, async content() { return '<title>完成</title>' }, async title() { return '完成' }, url:() => 'https://article.test/',
    } } }
  }
  const f = await fixture(t, { chrome: fakeChrome, launch })
  const jobs = [0,1,2].map(() => f.instance.render('https://article.test/'))
  await Promise.all([entered[0].promise,entered[1].promise])
  assert.equal(launches, 2)
  released[0].resolve(); await entered[2].promise
  released[1].resolve(); released[2].resolve()
  assert.equal((await Promise.all(jobs)).length, 3)
  assert.equal(peak, 2)
  assert.equal(running, 0)
  // 每次渲染单开一个守卫代理。
  assert.equal(f.starts, 3)
  assert.deepEqual(await readdir(f.tmpRoot), [])
})

test('真的Chrome：截图按配置截断，保留Chrome自身UA，WebRTC只允许代理', { skip:!chromeAvailable }, async t => {
  const records = []
  let commandLine, ua
  const f = await fixture(t, { chrome:{ maxScreenshotHeight:300, viewportWidth:400 }, launch:recordingLaunch(records, async (page,browser) => {
    const cdp = await browser.target().createCDPSession()
    commandLine = (await cdp.send('Browser.getBrowserCommandLine')).arguments
    await cdp.detach()
    page.goto = async () => {
      await page.setContent('<title>长页</title><div style="height:1200px">正文</div>')
      ua = await page.evaluate(() => navigator.userAgent)
      return { status:() => 200, headers:() => ({}) }
    }
  }) })
  const result = await f.instance.render('https://article.test/', { screenshot:true })
  assert.equal(result.screenshot.readUInt32BE(16), 400)
  assert.equal(result.screenshot.readUInt32BE(20), 300)
  assert.equal(result.screenshotTruncated, true)
  assert.ok(result.notes.some(note => /截断/.test(note)))
  assert.match(ua, /HeadlessChrome\/\d+\./)
  assert.doesNotMatch(ua,/media-look/)
  assert.ok(commandLine.includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'))
  assert.ok(commandLine.includes('--proxy-bypass-list=<-loopback>'))
})

test('真的Chrome：cookie只送匹配站点，跳转到其他主机不携带', { skip:!chromeAvailable }, async t => {
  const seen = []
  const port = await serve(t, (req,res) => {
    seen.push({ host:req.headers.host, cookie:req.headers.cookie ?? '' })
    if (req.url === '/start') { res.writeHead(302, { location:`http://other.test:${port}/end` }); res.end() }
    else res.end('<title>终点</title><p>正文</p>')
  })
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup })
  await f.instance.render(`http://article.test:${port}/start`, { cookies:[
    { name:'session', value:'private-value', domain:'article.test', path:'/', secure:false, httpOnly:true, expires:0, hostOnly:true },
    { name:'wrong', value:'must-not-send', domain:'other.test', path:'/', secure:false, httpOnly:false, expires:0, hostOnly:true },
  ] })
  assert.equal(seen.find(item => item.host.startsWith('article.test')).cookie, 'session=private-value')
  assert.ok(seen.filter(item => item.host.startsWith('other.test')).every(item => item.cookie === ''))
})

test('真的Chrome：父域cookie只能发给起始授权主机，兄弟域跳转不携带', { skip:!chromeAvailable }, async t => {
  const seen = []
  const port = await serve(t, (req,res) => {
    seen.push({ host:req.headers.host, cookie:req.headers.cookie ?? '' })
    if (req.url === '/chapter/start') { res.writeHead(302, { location:`http://other.example.test:${port}/chapter/end` }); res.end() }
    else res.end('<title>兄弟域正文</title>')
  })
  const lookup = createLookup({ lookup:(host,_opts,cb) => cb(null,[{ address:['app.example.test','other.example.test'].includes(host) ? '127.0.0.1' : '10.0.0.1',family:4 }]),isAllowed:ip => ip === '127.0.0.1' })
  const f = await fixture(t, { allowedPorts:[port],lookup,web:{ cookies:[{ hosts:['app.example.test'],file:'/unused-approved-cookie-copy' }] } })
  await f.instance.render(`http://app.example.test:${port}/chapter/start`, { cookies:[
    { name:'session',value:'parent-domain-secret',domain:'example.test',path:'/chapter',secure:false,httpOnly:true,expires:0,hostOnly:false },
    { name:'expired',value:'expired-secret',domain:'example.test',path:'/chapter',secure:false,httpOnly:true,expires:1,hostOnly:false },
    { name:'otherPath',value:'wrong-path-secret',domain:'example.test',path:'/private',secure:false,httpOnly:true,expires:0,hostOnly:false },
  ] })
  assert.equal(seen.find(item => item.host.startsWith('app.example.test')).cookie,'session=parent-domain-secret')
  const sibling = seen.filter(item => item.host.startsWith('other.example.test'))
  assert.ok(sibling.length > 0)
  assert.ok(sibling.every(item => item.cookie === ''))
})

test('真的Chrome：后续API请求使用自己的path cookie，HTTP不发送Secure cookie', { skip:!chromeAvailable }, async t => {
  const seen = new Map()
  const port = await serve(t,(req,res) => {
    seen.set(req.url,req.headers.cookie ?? '')
    if (req.url === '/article') {
      res.writeHead(200,{ 'content-type':'text/html' })
      res.end('<title>文章</title><script>fetch("/api/session").then(response=>response.text()).then(text=>document.body.dataset.session=text)</script>')
    } else res.end('session-ready')
  })
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup })
  await f.instance.render(`http://article.test:${port}/article`,{ cookies:[
    { name:'root',value:'plain',domain:'article.test',path:'/',secure:false,httpOnly:true,expires:0,hostOnly:true },
    { name:'api',value:'session',domain:'article.test',path:'/api',secure:false,httpOnly:true,expires:0,hostOnly:true },
    { name:'httpsOnly',value:'secure',domain:'article.test',path:'/',secure:true,httpOnly:true,expires:0,hostOnly:true },
  ] })
  assert.equal(seen.get('/article'),'root=plain')
  assert.deepEqual(seen.get('/api/session')?.split('; ').sort(),['api=session','root=plain'])
})

test('HTTP起始页预装Secure cookie时只使用HTTPS设置来源，不改变导航地址', async t => {
  let installed = [], navigated
  const launch = async () => ({ process:() => null,async close() {},async newPage() { return {
    async setViewport() {},async setBypassServiceWorker() {},async setRequestInterception() {},on() {},
    async setCookie(...cookies) { installed = cookies },
    async goto(url) { navigated = url; return { status:() => 200,headers:() => ({}) } },
    async evaluate() { return 0 },async content() { return '<title>文章</title>' },async title() { return '文章' },url:() => navigated,
  } } })
  const f = await fixture(t,{ chrome:fakeChrome,launch,allowedPorts:[8080] })
  await f.instance.render('http://app.example.test:8080/article',{ cookies:[
    { name:'secureSession',value:'session',domain:'app.example.test',path:'/api',secure:true,httpOnly:true,expires:4102444800,hostOnly:true },
    { name:'parent',value:'narrowed',domain:'example.test',path:'/sso',secure:true,httpOnly:true,expires:0,hostOnly:false },
  ] })
  assert.deepEqual(installed,[
    { name:'secureSession',value:'session',path:'/api',secure:true,httpOnly:true,url:'https://app.example.test:8080/article',expires:4102444800 },
    { name:'parent',value:'narrowed',path:'/sso',secure:true,httpOnly:true,domain:'.app.example.test' },
  ])
  assert.equal(navigated,'http://app.example.test:8080/article')
})

// macOS 上，进程组内的进程都已退出、尚未回收时，结束整组会返回 EPERM。浏览器关得慢的机器上，读完网页会因此失败。
test('浏览器进程已退出、尚未回收时关闭浏览器，网页仍正常返回', { skip: process.platform === 'win32' }, async t => {
  let child
  const launch = async () => {
    child = spawn('/bin/sleep', ['0.05'], { detached:true, stdio:'ignore' })
    return { process:() => child,
      // 同步等待期间 Node 不回收子进程，关闭浏览器时它已经退出，但还没有退出码。
      async close() {
        const deadline = Date.now() + 20000
        while (!execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(child.pid)], { encoding:'utf8' }).trim().startsWith('Z')) {
          assert.ok(Date.now() < deadline, '子进程应已退出')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
        }
      },
      async newPage() { return {
        async setViewport() {},async setBypassServiceWorker() {},async setRequestInterception() {},on() {},async setCookie() {},
        async goto() { return { status:() => 200,headers:() => ({}) } },
        async evaluate() { return 0 },async content() { return '<title>文章</title>' },async title() { return '文章' },url:() => 'https://article.example.test/',
      } } }
  }
  const f = await fixture(t, { chrome:fakeChrome, launch, allowedPorts:[443] })
  assert.equal((await f.instance.render('https://article.example.test/')).title, '文章')
  assert.equal(child.exitCode, 0)
})

test('cookieScope 包含起始主机时，父域cookie交给登记的主机及其子域，不超过cookie自己的域；不传或不包含时照旧只给起始主机', async t => {
  const runs = []
  const launch = async () => ({ process:() => null,async close() {},async newPage() { const installed = []; runs.push(installed); return {
    async setViewport() {},async setBypassServiceWorker() {},async setRequestInterception() {},on() {},
    async setCookie(...cookies) { installed.push(...cookies) },
    async goto() { return { status:() => 200,headers:() => ({}) } },
    async evaluate() { return 0 },async content() { return '<title>笔记</title>' },async title() { return '笔记' },url:() => 'https://www.example.test/note',
  } } })
  const f = await fixture(t,{ chrome:fakeChrome,launch })
  const cookies = [
    { name:'parent',value:'p',domain:'example.test',path:'/',secure:true,httpOnly:true,expires:0,hostOnly:false },
    { name:'narrow',value:'n',domain:'www.example.test',path:'/',secure:true,httpOnly:true,expires:0,hostOnly:false },
  ]
  for (const cookieScope of ['example.test', undefined, 'www.example.test', 'other.test']) await f.instance.render('https://www.example.test/note',{ cookies,cookieScope })
  const domains = installed => installed.map(cookie => `${cookie.name} ${cookie.domain}`)
  assert.deepEqual(domains(runs[0]),['parent .example.test','narrow .www.example.test'])
  for (const run of runs.slice(1)) assert.deepEqual(domains(run),['parent .www.example.test','narrow .www.example.test'])
})

test('真的Chrome：cookieScope 是登记的父域时，同一父域下其他子域的请求也带上父域cookie；不在登记范围内的主机收不到', { skip:!chromeAvailable }, async t => {
  const seen = []
  const port = await serve(t, (req,res) => {
    seen.push({ host:req.headers.host, cookie:req.headers.cookie ?? '' })
    if (req.url === '/note') { res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>笔记</title><img src="http://api.example.test:${port}/pixel.png"><img src="http://cdn.elsewhere.test:${port}/pixel.png"><img src="http://example.test.elsewhere.test:${port}/pixel.png">`) }
    else { res.writeHead(204); res.end() }
  })
  const local = ['www.example.test','api.example.test','cdn.elsewhere.test','example.test.elsewhere.test']
  const lookup = createLookup({ lookup:(host,_opts,cb) => cb(null,[{ address:local.includes(host) ? '127.0.0.1' : '10.0.0.1',family:4 }]),isAllowed:ip => ip === '127.0.0.1' })
  const f = await fixture(t, { allowedPorts:[port],lookup })
  await f.instance.render(`http://www.example.test:${port}/note`, { cookieScope:'example.test', cookies:[
    { name:'session',value:'parent-scope-secret',domain:'example.test',path:'/',secure:false,httpOnly:true,expires:0,hostOnly:false },
  ] })
  assert.equal(seen.find(item => item.host.startsWith('www.example.test')).cookie,'session=parent-scope-secret')
  const sibling = seen.filter(item => item.host.startsWith('api.example.test'))
  assert.ok(sibling.length > 0)
  assert.ok(sibling.every(item => item.cookie === 'session=parent-scope-secret'))
  const outside = seen.filter(item => item.host.startsWith('cdn.elsewhere.test') || item.host.startsWith('example.test.elsewhere.test'))
  assert.equal(outside.length, 2)
  assert.ok(outside.every(item => item.cookie === ''), JSON.stringify(outside))
})

test('真的Chrome：结果按顺序列出主框架经过的每一个网址：服务器跳转的每一跳、页面脚本触发的跳转和页面内的路由切换都算', { skip:!chromeAvailable }, async t => {
  const port = await serve(t, (req,res) => {
    if (req.url === '/post') { res.writeHead(302,{ location:`http://passport.example.test:${port}/visitor` }); res.end() }
    else if (req.url === '/visitor') { res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>访客</title><script>location.replace('http://www.example.test:${port}/final')</script>`) }
    // 单页应用不发请求就把地址换成别的路由，只有 framenavigated 看得到。
    else { res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>正文</title><p>跳回来的正文</p><script>history.pushState(null, '', '/spa-route')</script>`) }
  })
  const lookup = createLookup({ lookup:(host,_opts,cb) => cb(null,[{ address:['www.example.test','passport.example.test'].includes(host) ? '127.0.0.1' : '10.0.0.1',family:4 }]),isAllowed:ip => ip === '127.0.0.1' })
  const f = await fixture(t, { allowedPorts:[port],lookup })
  const result = await f.instance.render(`http://www.example.test:${port}/post`)
  assert.equal(result.url, `http://www.example.test:${port}/spa-route`)
  assert.deepEqual(result.navigations, [`http://www.example.test:${port}/post`, `http://passport.example.test:${port}/visitor`, `http://www.example.test:${port}/final`, `http://www.example.test:${port}/spa-route`])
})

test('真的Chrome：超时时报错带上已经加载的 HTML、最终网址和经过的网址，调用方可以再判一次', { skip:!chromeAvailable }, async t => {
  const port = await serve(t, (req,res) => {
    // 这几张图一直不回，页面等不到网络空闲。
    if (req.url.startsWith('/hang')) return
    res.writeHead(200,{ 'content-type':'text/html; charset=utf-8' })
    res.end(`<title>慢页面</title><p>已经加载的正文</p>${[1,2,3,4].map(n => `<img src="/hang${n}.png">`).join('')}`)
  })
  const expire = holdPageTimeout(t)
  const parsed = deferred()
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup, chrome:{ pageTimeoutSeconds:HELD_TIMEOUT_SECONDS }, launch:recordingLaunch([], async page => { page.once('domcontentloaded', () => parsed.resolve()) }) })
  const rendering = f.instance.render(`http://article.test:${port}/page`).then(() => assert.fail('应当超时'), failure => failure)
  await parsed.promise
  expire()
  const error = await rendering
  assert.equal(error.webReason, 'timeout')
  assert.equal(error.responded, true)
  assert.match(error.partial.html, /已经加载的正文/)
  assert.equal(error.partial.url, `http://article.test:${port}/page`)
  assert.deepEqual(error.partial.navigations, [`http://article.test:${port}/page`])
  assert.equal(error.partial.status, 200)
})

test('真的Chrome：stopAt 命中的一跳在发出之前取消，不等页面加载完；服务器跳转和页面脚本跳转到访客页时，访客页和它的脚本请求都没有发出', { skip:!chromeAvailable }, async t => {
  const hits = []
  const port = await serve(t, (req,res) => {
    hits.push(`${req.headers.host.split(':')[0]}${req.url}`)
    if (req.url === '/post') { res.writeHead(302,{ location:`http://passport.example.test:${port}/visitor` }); res.end() }
    // 访客页的脚本先向网站登记访客，再跳回正文；停在这一跳时这些请求都不该发出。
    else if (req.url === '/visitor') { res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>访客</title><script>fetch('/visitor/genvisitor',{ method:'POST' }).finally(() => location.replace('http://www.example.test:${port}/final'))</script>`) }
    else if (req.url === '/script') { res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>正文</title><script>location.replace('http://passport.example.test:${port}/visitor')</script>`) }
    else { res.writeHead(200,{ 'content-type':'text/html' }); res.end('<title>正文</title><p>跳回来的正文</p>') }
  })
  const lookup = createLookup({ lookup:(host,_opts,cb) => cb(null,[{ address:['www.example.test','passport.example.test'].includes(host) ? '127.0.0.1' : '10.0.0.1',family:4 }]),isAllowed:ip => ip === '127.0.0.1' })
  const f = await fixture(t, { allowedPorts:[port],lookup })
  const visitor = `http://passport.example.test:${port}/visitor`
  // 对照：不给 stopAt 时访客页的脚本会运行。
  await f.instance.render(`http://www.example.test:${port}/post`)
  assert.ok(hits.includes('passport.example.test/visitor/genvisitor'), hits.join(' '))
  hits.length = 0
  const asked = []
  for (const start of ['/post','/script']) {
    const began = Date.now()
    const result = await f.instance.render(`http://www.example.test:${port}${start}`, { stopAt:url => { asked.push(url); return new URL(url).hostname.startsWith('passport.') } })
    assert.equal(result.stoppedAt, visitor)
    assert.equal(result.url, visitor)
    assert.equal(result.html, '')
    assert.deepEqual(result.navigations, [`http://www.example.test:${port}${start}`, visitor])
    assert.ok(Date.now() - began < PAGE_TIMEOUT_SECONDS * 1000 / 2, `用时 ${Date.now() - began} 毫秒`)
  }
  // 问的是导航请求（这两个页面没有子框架）：起始网址和访客页，各两次。
  assert.deepEqual(asked, [`http://www.example.test:${port}/post`, visitor, `http://www.example.test:${port}/script`, visitor])
  assert.deepEqual(hits.filter(hit => !hit.endsWith('/favicon.ico')), ['www.example.test/post','www.example.test/script'])
})

test('真的Chrome：子框架（iframe）的导航请求同样先问 stopAt，命中就整次渲染停在这一跳；同站和跨站的 iframe 都一样，访客页和它的脚本请求都没有发出', { skip:!chromeAvailable }, async t => {
  const hits = []
  const port = await serve(t, (req,res) => {
    hits.push(`${req.headers.host.split(':')[0]}${req.url}`)
    if (req.url === '/same' || req.url === '/cross') {
      const visitorHost = req.url === '/same' ? 'passport.example.test' : 'visitor.other.test'
      res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>正文</title><p>正文</p><iframe src="http://${visitorHost}:${port}/visitor"></iframe>`)
    }
    else if (req.url === '/visitor') { res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>访客</title><script>fetch('/visitor/genvisitor',{ method:'POST' })</script>`) }
    else { res.writeHead(204); res.end() }
  })
  const local = ['www.example.test','passport.example.test','visitor.other.test']
  const lookup = createLookup({ lookup:(host,_opts,cb) => cb(null,[{ address:local.includes(host) ? '127.0.0.1' : '10.0.0.1',family:4 }]),isAllowed:ip => ip === '127.0.0.1' })
  const f = await fixture(t, { allowedPorts:[port],lookup })
  // 对照：不给 stopAt 时 iframe 里的访客页会加载，它的脚本会运行。
  await f.instance.render(`http://www.example.test:${port}/cross`)
  assert.ok(hits.includes('visitor.other.test/visitor/genvisitor'), hits.join(' '))
  hits.length = 0
  const asked = []
  for (const [start, visitorHost] of [['/same','passport.example.test'],['/cross','visitor.other.test']]) {
    const visitor = `http://${visitorHost}:${port}/visitor`
    const result = await f.instance.render(`http://www.example.test:${port}${start}`, { stopAt:(url, frame) => { asked.push([url, frame.mainFrame]); return new URL(url).pathname === '/visitor' } })
    assert.equal(result.stoppedAt, visitor)
    assert.equal(result.url, visitor)
    assert.equal(result.html, '')
    // navigations 只列主框架经过的网址，子框架停下的这一跳不在里面。
    assert.deepEqual(result.navigations, [`http://www.example.test:${port}${start}`])
  }
  assert.deepEqual(asked, [[`http://www.example.test:${port}/same`, true], [`http://passport.example.test:${port}/visitor`, false], [`http://www.example.test:${port}/cross`, true], [`http://visitor.other.test:${port}/visitor`, false]])
  assert.deepEqual(hits.filter(hit => !hit.endsWith('/favicon.ico')), ['www.example.test/same','www.example.test/cross'])
})

test('真的Chrome：页面用 window.open 弹出访客页时，Chrome 的弹出窗口拦截拦下，新窗口不创建、不发请求；放开拦截时开出来的新窗口也马上关掉', { skip:!chromeAvailable }, async t => {
  const hits = []
  const port = await serve(t, (req,res) => {
    hits.push(`${req.headers.host.split(':')[0]}${req.url}`)
    if (req.url === '/popup') {
      // 先引用一次访客页所在的主机，守卫代理才放行这个主机；正文拖 2.5 秒才结束，渲染至少持续这么久。
      res.writeHead(200,{ 'content-type':'text/html; charset=utf-8' })
      res.write(`<title>正文</title><img src="http://visitor.other.test:${port}/pixel.png"><script>window.open('http://visitor.other.test:${port}/visitor')</script>`)
      setTimeout(() => res.end('<p>正文</p>'), 2500)
    }
    // 弹出的访客页 1 秒后再发一个请求：新窗口没被关掉就会发出。
    else if (req.url === '/visitor') { res.writeHead(200,{ 'content-type':'text/html' }); res.end(`<title>访客</title><script>setTimeout(() => fetch('/visitor/later'), 1000)</script>`) }
    else { res.writeHead(204); res.end() }
  })
  const lookup = createLookup({ lookup:(host,_opts,cb) => cb(null,[{ address:['www.example.test','visitor.other.test'].includes(host) ? '127.0.0.1' : '10.0.0.1',family:4 }]),isAllowed:ip => ip === '127.0.0.1' })
  const visits = () => hits.filter(hit => hit.startsWith('visitor.other.test/visitor'))
  // 对照：Puppeteer 的默认参数放开弹出窗口，新窗口会开出来、请求访客页；它一出现就被关掉，1 秒后的请求没有发出。
  const allowing = await fixture(t, { allowedPorts:[port],lookup,launch:options => puppeteer.launch({ ...options, ignoreDefaultArgs:false }) })
  assert.equal((await allowing.instance.render(`http://www.example.test:${port}/popup`)).title, '正文')
  assert.deepEqual(visits(), ['visitor.other.test/visitor'])
  hits.length = 0
  const f = await fixture(t, { allowedPorts:[port],lookup })
  assert.equal((await f.instance.render(`http://www.example.test:${port}/popup`)).title, '正文')
  assert.ok(hits.includes('visitor.other.test/pixel.png'), hits.join(' '))
  assert.deepEqual(visits(), [])
})

test('代理启动失败后仍能close并删掉临时配置目录', async t => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'media-look-chrome-failed-proxy-'))
  t.after(() => rm(tmpRoot,{ recursive:true,force:true }))
  const instance = createChrome({ config:{ ...defaults, web:{ ...defaults.web, chrome:{ ...defaults.web.chrome, ...fakeChrome } } }, tmpRoot, proxy:async () => { throw Error('listen failed') } })
  await assert.rejects(instance.render('https://article.test/'), { code:'fetch_failed' })
  await instance.close()
  assert.deepEqual(await readdir(tmpRoot), [])
})

test('真的Chrome：close不能正常结束浏览器时杀进程并清理配置', { skip:!chromeAvailable }, async t => {
  const records = []
  const f = await fixture(t, { launch:recordingLaunch(records, async (page,browser) => {
    page.goto = async () => { await page.setContent('<title>结束</title>'); return { status:() => 200, headers:() => ({}) } }
    browser.close = () => new Promise(() => {})
  }) })
  await f.instance.render('https://article.test/')
  dead(records[0].process)
  assert.deepEqual(await readdir(f.tmpRoot), [])
})

test('真的Chrome：每次render配置独立，前次cookie不进入下一次', { skip:!chromeAvailable }, async t => {
  const seen = [], records = []
  const port = await serve(t, (req,res) => { if (req.url === '/article') seen.push(req.headers.cookie ?? ''); res.end('<title>正文</title>') })
  const f = await fixture(t, { allowedPorts:[port], lookup:localLookup, launch:recordingLaunch(records) })
  const url = `http://article.test:${port}/article`
  await f.instance.render(url, { cookies:[{ name:'session', value:'one-time', domain:'article.test', path:'/', secure:false, httpOnly:true, expires:0, hostOnly:true }] })
  await f.instance.render(url)
  assert.deepEqual(seen,['session=one-time',''])
  assert.notEqual(records[0].profile,records[1].profile)
  assert.deepEqual(await readdir(f.tmpRoot), [])
})

test('真的Chrome：HTTPS私有目标被拒绝为blocked_url', { skip:!chromeAvailable }, async t => {
  let hits = 0
  const port = await serve(t, (_req,res) => { hits++; res.end('secret') })
  const f = await fixture(t, { allowedPorts:[port] })
  await assert.rejects(f.instance.render(`https://127.0.0.1:${port}/secret`), { code:'blocked_url' })
  assert.equal(hits,0)
})

test('真的Chrome：WebRTC候选收集完成后仍未向本机STUN端口发送UDP', { skip:!chromeAvailable }, async t => {
  const udp = dgram.createSocket('udp4')
  let packets = 0
  udp.on('message', () => packets++)
  udp.bind(0,'127.0.0.1'); await once(udp,'listening')
  t.after(() => new Promise(resolve => udp.close(resolve)))
  const port = udp.address().port
  let gathered = false
  const f = await fixture(t, { launch:recordingLaunch([], async page => {
    page.goto = async () => {
      await page.setContent('<title>WebRTC检查</title>')
      gathered = await page.evaluate(async port => {
        const peer = new RTCPeerConnection({ iceServers:[{ urls:`stun:127.0.0.1:${port}` }] })
        try {
          const complete = new Promise(resolve => peer.addEventListener('icegatheringstatechange', () => { if (peer.iceGatheringState === 'complete') resolve(true) }))
          peer.createDataChannel('probe')
          await peer.setLocalDescription(await peer.createOffer())
          return await complete
        } finally { peer.close() }
      },port)
      return { status:() => 200, headers:() => ({}) }
    }
  }) })
  await f.instance.render('https://article.test/')
  assert.equal(gathered,true)
  assert.equal(packets,0)
})

test('真的Chrome：整页截图加载范围内的原生和观察器懒加载图片', { skip:!chromeAvailable }, async t => {
  const requested = new Set()
  const port = await serve(t, (req,res) => {
    if (req.url.endsWith('.svg')) {
      requested.add(req.url)
      res.writeHead(200,{ 'content-type':'image/svg+xml' })
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#00aa00"/></svg>')
      return
    }
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end(`<style>body{margin:0;height:7000px}img{position:absolute;width:80px;height:60px;left:0}</style>
      <img loading="lazy" style="top:5000px" src="/native.svg">
      <img data-src="/observed.svg" style="top:5500px">
      <img data-src="/beyond-cap.svg" style="top:6500px">
      <script>const observer=new IntersectionObserver(entries=>{for(const entry of entries)if(entry.isIntersecting){entry.target.src=entry.target.dataset.src;observer.unobserve(entry.target)}});document.querySelectorAll('[data-src]').forEach(image=>observer.observe(image))</script>`)
  })
  // 视口宽 1200 时只有 5 屏。每屏至少等 300 毫秒，屏数多时慢机器会用完截图前的合计时限。
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,chrome:{ viewportWidth:1200,maxScreenshotHeight:6000 } })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.ok(requested.has('/native.svg'),'应请求截图范围内的原生懒加载图片')
  assert.ok(requested.has('/observed.svg'),'应触发截图范围内的观察器懒加载图片')
  assert.equal(requested.has('/beyond-cap.svg'),false)
  for (const top of [5020,5520]) {
    const pixel = await sharp(result.screenshot).extract({ left:20,top,width:1,height:1 }).removeAlpha().raw().toBuffer()
    assert.deepEqual([...pixel],[0,170,0])
  }
  assert.equal(result.screenshot.readUInt32BE(20),6000)
  assert.equal(result.screenshotTruncated,true)
})

test('真的Chrome：截图说明范围内加载失败的图片和字体', { skip:!chromeAvailable }, async t => {
  const port = await serve(t,(req,res) => {
    if (req.url !== '/') { res.writeHead(404); res.end(); return }
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end('<style>@font-face{font-family:Missing;src:url(/missing.woff2)}body{font-family:Missing}</style><p>正文</p><img width="80" height="60" src="/missing.png">')
  })
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.ok(result.screenshot.length > 0)
  assert.ok(result.notes.some(note => /1.*图片.*未.*加载/.test(note)))
  assert.ok(result.notes.some(note => /1.*字体.*未.*加载/.test(note)))
})

test('真的Chrome：图片一直没有响应时，等待几秒后照常截图并写明，进程照常清理', { skip:!chromeAvailable }, async t => {
  let imageRequested = false
  const port = await serve(t,(req,res) => {
    if (req.url === '/hang.png') { imageRequested = true; return }
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end('<style>body{height:6000px}img{position:absolute;top:5000px;width:80px;height:60px}</style><img loading="lazy" src="/hang.png">')
  })
  const records = []
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,chrome:{ maxScreenshotHeight:6000,viewportWidth:400 },launch:recordingLaunch(records) })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.equal(imageRequested,true)
  assert.equal(result.screenshot.readUInt32BE(20),6000)
  assert.ok(result.notes.some(note => /有 1 张图片未完成加载/.test(note)),result.notes.join('；'))
  dead(records[0].process)
  assert.deepEqual(await readdir(f.tmpRoot),[])
})

test('真的Chrome：首屏四张图片一直不响应，页面等不到网络空闲，仍在时限内截图；脚本跳转后的页面、状态和之后插入的正文都正确', { skip:!chromeAvailable }, async t => {
  const port = await serve(t,(req,res) => {
    if (req.url.startsWith('/hang')) return
    if (req.url === '/late.txt') { setTimeout(() => res.end('稍后插入的正文'),1500); return }
    res.writeHead(req.url === '/' ? 200 : 203,{ 'content-type':'text/html; charset=utf-8' })
    res.end(req.url === '/' ? "<script>location.replace('/article')</script>" : `<title>文章</title><p>已经加载的正文</p>${[1,2,3,4].map(n => `<img width="80" height="60" src="/hang${n}.png">`).join('')}
      <script>fetch('/late.txt').then(reply => reply.text()).then(text => document.body.append(text))</script>`)
  })
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup })
  const started = Date.now(), result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.ok(result.screenshot.length > 0)
  assert.match(result.html,/已经加载的正文/)
  assert.match(result.html,/稍后插入的正文/)
  assert.ok(result.notes.some(note => /有 4 张图片未完成加载/.test(note)),result.notes.join('；'))
  assert.deepEqual([result.status,result.url,result.title],[203,`http://article.test:${port}/article`,'文章'])
  assert.ok(Date.now()-started < PAGE_TIMEOUT_SECONDS * 1000 / 2,`用了 ${Date.now()-started} 毫秒`)
})

test('真的Chrome：首屏图片只是加载慢时等它们加载完再截图', { skip:!chromeAvailable }, async t => {
  const port = await serve(t,(req,res) => {
    if (req.url.endsWith('.svg')) { setTimeout(() => { res.writeHead(200,{ 'content-type':'image/svg+xml' }); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#00aa00"/></svg>') },2500); return }
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end(`<style>body{margin:0}img{display:block}</style>${[1,2,3,4].map(n => `<img width="80" height="60" src="/${n}.svg">`).join('')}`)
  })
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.deepEqual(result.notes,[])
  for (const top of [20,200]) assert.deepEqual([...await sharp(result.screenshot).extract({ left:20,top,width:1,height:1 }).removeAlpha().raw().toBuffer()],[0,170,0])
})

test('真的Chrome：很高的页面里多屏都有不响应的图片时，合计等待时间也有上限', { skip:!chromeAvailable }, async t => {
  const tops = [4000,4400,4800,5200,5600,6000,6400,6800]
  const port = await serve(t,(req,res) => {
    if (req.url !== '/') return
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end(`<style>body{height:7200px}img{position:absolute;width:80px;height:60px}</style>${tops.map(top => `<img loading="lazy" style="top:${top}px" src="/hang-${top}.png">`).join('')}`)
  })
  const watch = watchScreenshot()
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,chrome:{ maxScreenshotHeight:7200,viewportWidth:400 },launch:recordingLaunch([],watch.customize) })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.equal(result.screenshot.readUInt32BE(20),7200)
  assert.ok(result.notes.some(note => /有 8 张图片未完成加载/.test(note)),result.notes.join('；'))
  // 7200 像素是 18 屏，逐次等待共 19 次；合计时限用完后，后面的屏不再等。
  assert.ok(watch.settles > 0 && watch.settles < 19, `等待了 ${watch.settles} 次`)
})

test('真的Chrome：折叠内容里的懒加载图片不会加载，截图不等它们，也不算作未加载', { skip:!chromeAvailable }, async t => {
  const requested = new Set()
  const port = await serve(t,(req,res) => {
    if (req.url !== '/') { requested.add(req.url); res.writeHead(200,{ 'content-type':'image/svg+xml' }); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"/>'); return }
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end('<p>正文</p><img loading="lazy" width="40" height="30" src="/shown.svg"><div style="content-visibility:hidden"><img loading="lazy" width="40" height="30" src="/folded.svg"></div>')
  })
  const watch = watchScreenshot()
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,launch:recordingLaunch([],watch.customize) })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.ok(result.screenshot.length > 0)
  assert.deepEqual(result.notes,[])
  assert.ok(requested.has('/shown.svg'))
  // 只计截图前的等待，取截图合计时限 8 秒的一半。
  assert.ok(watch.waited() < 4000,`折叠内容里的图片不应占用等待时间：等了 ${watch.waited()} 毫秒`)
})

test('真的Chrome：响应慢的懒加载图片，截图等它加载完', { skip:!chromeAvailable }, async t => {
  const port = await serve(t,(req,res) => {
    if (req.url === '/slow.svg') {
      setTimeout(() => { res.writeHead(200,{ 'content-type':'image/svg+xml' }); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#00aa00"/></svg>') },1200)
      return
    }
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end('<style>body{margin:0;height:6000px}img{position:absolute;left:0;top:5000px;width:80px;height:60px}</style><img loading="lazy" src="/slow.svg">')
  })
  // 视口宽 1200 时只有 5 屏，慢机器上截图前的合计时限还够等这张图。
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,chrome:{ viewportWidth:1200,maxScreenshotHeight:6000 } })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.deepEqual(result.notes,[])
  const pixel = await sharp(result.screenshot).extract({ left:20,top:5020,width:1,height:1 }).removeAlpha().raw().toBuffer()
  assert.deepEqual([...pixel],[0,170,0])
})

test('真的Chrome：一直没有开始加载的懒加载图片不占用等待时间，截图写明有图片未加载', { skip:!chromeAvailable }, async t => {
  const requested = new Set()
  const port = await serve(t,(req,res) => {
    if (req.url.endsWith('.svg')) requested.add(req.url)
    res.writeHead(200,{ 'content-type':'text/html' })
    // 图片在页面范围内，但被外层的固定高度裁掉，Chrome 不会开始加载。
    res.end('<style>body{margin:0;height:6000px}.clip{position:absolute;top:0;height:100px;overflow:hidden}.inner{height:5600px;padding-top:5000px}</style><div class="clip"><div class="inner"><img loading="lazy" width="80" height="60" src="/never.svg"></div></div>')
  })
  const watch = watchScreenshot()
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,chrome:{ viewportWidth:1200,maxScreenshotHeight:6000 },launch:recordingLaunch([],watch.customize) })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.deepEqual([...requested],[])
  assert.ok(result.notes.some(note => /有 1 张图片未完成加载/.test(note)),result.notes.join('；'))
  // 5 屏加回到顶部后一次，共 6 次。某一屏等满 2 秒的单屏时限时，8 秒的合计时限在第 4 屏用完，后面不再等。
  assert.equal(watch.settles,6,'没有图片正在加载时不应用完等待时限')
})

test('真的Chrome：很高的网页最多截取 16384 像素并说明，后面不会重复网页顶部', { skip:!chromeAvailable }, async t => {
  const port = await serve(t,(_req,res) => {
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end('<style>body{margin:0;height:18000px;background:#fff}div{height:2000px;background:#00aa00}</style><div>正文</div>')
  })
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,chrome:{ viewportWidth:400,maxScreenshotHeight:20000 } })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  const { width,height } = await sharp(result.screenshot).metadata()
  const pixel = await sharp(result.screenshot).extract({ left:200,top:height-1,width:1,height:1 }).removeAlpha().raw().toBuffer()
  assert.deepEqual([...pixel],[255,255,255])
  assert.deepEqual([width,height],[400,16384])
  assert.ok(result.notes.some(note => /页面高 18000 像素，只保留顶部 16384 像素/.test(note)))
})

const transparentPixel = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/%3E'.replaceAll('"','%22')

test('真的Chrome：截图在初始上限内滚动加载占位图，复位顶部并返回更新后的HTML', { skip:!chromeAvailable }, async t => {
  const requested = new Set()
  const port = await serve(t,(req,res) => {
    if (req.url.endsWith('.svg')) {
      requested.add(req.url)
      res.writeHead(200,{ 'content-type':'image/svg+xml' })
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#00aa00"/></svg>')
      return
    }
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end(`<style>body{margin:0;height:7000px}img{position:absolute;left:0;width:80px;height:60px}</style>
      <img src="${transparentPixel}" data-src="/scroll-a.svg" style="top:2500px">
      <img src="${transparentPixel}" data-src="/scroll-b.svg" style="top:5000px">
      <img src="${transparentPixel}" data-src="/beyond-cap.svg" style="top:6500px">
      <script>addEventListener('scroll',()=>{document.body.dataset.scrollY=scrollY;for(const image of document.images){const rect=image.getBoundingClientRect();if(rect.top<innerHeight&&rect.bottom>0&&image.dataset.src){image.src=image.dataset.src;delete image.dataset.src;image.onload=()=>image.dataset.loaded='yes'}}})</script>`)
  })
  // 视口宽 1200 时只有 5 屏，慢机器上不会用完截图前的合计时限。
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup,chrome:{ viewportWidth:1200,maxScreenshotHeight:6000 } })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.ok(requested.has('/scroll-a.svg'))
  assert.ok(requested.has('/scroll-b.svg'))
  assert.equal(requested.has('/beyond-cap.svg'),false)
  assert.match(result.html,/data-scroll-y="0"/)
  assert.equal((result.html.match(/data-loaded="yes"/g) ?? []).length,2)
  for (const top of [2520,5020]) {
    const pixel = await sharp(result.screenshot).extract({ left:20,top,width:1,height:1 }).removeAlpha().raw().toBuffer()
    assert.deepEqual([...pixel],[0,170,0])
  }
})

test('真的Chrome：未替换的1像素data-src占位图必须写入截图说明', { skip:!chromeAvailable }, async t => {
  let unexpectedImage = false
  const port = await serve(t,(req,res) => {
    if (req.url === '/not-started.svg') unexpectedImage = true
    res.writeHead(200,{ 'content-type':'text/html' })
    res.end(`<img width="80" height="60" src="${transparentPixel}" data-src="/not-started.svg">`)
  })
  const f = await fixture(t,{ allowedPorts:[port],lookup:localLookup })
  const result = await f.instance.render(`http://article.test:${port}/`,{ screenshot:true })
  assert.ok(result.screenshot.length > 0)
  assert.ok(result.notes.some(note => /1.*图片.*未.*加载/.test(note)))
  assert.equal(unexpectedImage,false)
})

test('浏览器临时目录清理失败后下一个任务仍能取得唯一名额', async t => {
  const { default: fs } = await import('node:fs/promises')
  const { syncBuiltinESMExports } = await import('node:module')
  const f = await fixture(t, { chrome: { ...fakeChrome, maxBrowsers: 1 }, launch: async () => { throw Error('fixture') } })
  const clean = fs.rm
  let fail = true
  const mock = t.mock.method(fs, 'rm', async (path, options) => {
    if (fail && path.startsWith(f.tmpRoot)) {
      fail = false
      throw Object.assign(Error('busy'), { code: 'EBUSY' })
    }
    return clean(path, options)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(f.instance.render('https://example.com/'), { code: 'EBUSY' })
    const cancel = new AbortController()
    const timer = setTimeout(() => cancel.abort(), 20000)
    try { await assert.rejects(f.instance.render('https://example.com/', { signal: cancel.signal }), { webReason: 'browser_failed' }) }
    finally { clearTimeout(timer) }
  } finally { mock.mock.restore(); syncBuiltinESMExports() }
})

test('真的Chrome：429 超大正文仍记下网站停读，正常状态只报超限', { skip: !chromeAvailable }, async t => {
  const { createSocial } = await import('../../lib/look/web/social.js')
  const { planSocial } = await import('../../lib/look/web/social-sites.js')
  const { MemoryStore } = await import('../../test/support/memory-store.js')
  let requests = 0
  const port = await serve(t, (req, res) => {
    if (req.url === '/limited') requests++
    res.writeHead(req.url === '/limited' ? 429 : 200, { 'Content-Type': 'text/html' })
    res.end('<title>large</title><p>' + 'x'.repeat(1200000) + '</p>')
  })
  const f = await fixture(t, { allowedPorts: [port], lookup: localLookup, web: { maxPageMB: 1 } })
  const config = createConfig(Schema).resolveConfig({ web: {
    social: { enabled: true, sites: ['weibo'] }, cookies: [{ hosts: ['weibo.cn'], file: '/fixture/copy' }],
  } })
  const social = createSocial({
    config, store: new MemoryStore(), cookieVersion: async () => 'fixture',
    readCookies: async () => [{ domain: 'weibo.cn', expires: 0 }],
    chrome: { render: () => f.instance.render(`http://article.test:${port}/limited`) },
  })
  const url = new URL('https://m.weibo.cn/status/AbCdEfGhI')
  const read = () => social.read(url, planSocial(config, url)).catch(e => e)
  const first = await read(), next = await read()
  assert.equal(first.attempts?.[0].reason, 'social_challenge', first.message)
  assert.equal(first.attempts[0].status, 429)
  assert.equal(next.attempts[0].remembered, true)
  assert.equal(requests, 1)
  await assert.rejects(f.instance.render(`http://article.test:${port}/large`), { code: 'too_large' })
})
