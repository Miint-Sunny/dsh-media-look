/** 每次渲染使用独立临时 Chrome 配置和独立守卫代理；代理只转发网页自己请求过的主机，Chrome 自己发起的后台请求不出网。 */
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { checkUrl } from './address.js'
import { startGuardProxy } from './proxy.js'
import { LookError } from '../errors.js'
import { safeEnvironment } from '../../process.js'

/** 超时后最多等多久从页面取已加载的 HTML（毫秒）。 */
const PARTIAL_MS = 3000
/** 截图前等待图片和字体的时限（毫秒）：每一屏、每次截图合计。合计还不超过剩余时限的一半，其余时间用来取正文和截图。 */
const SCREEN_WAIT_MS = 2000, SCREENSHOT_WAIT_MS = 8000
/** 网页迟迟没有加载完，但只剩图片这类内容时，等这么久（毫秒）就开始准备截图。计入上面的合计时限，也不超过剩余时限的一半。 */
const ASSETS_WAIT_MS = 5000
/** 这么久（毫秒）没有图片或字体在加载，就不再等：没有开始加载的懒加载图片，等下去也不会开始。 */
const QUIET_MS = 300

/** Chrome 一次最多截取的高度（像素）：超过显卡纹理的上限后，图片会从网页顶部重新开始。 */
const MAX_CAPTURE_HEIGHT = 16384

const launchChrome = async options => (await import('puppeteer-core')).launch(options)

/** 创建有限并发的浏览器渲染器；close 取消排队与在途任务，等待进程退出后删除配置目录。
 * 每次渲染单开一个守卫代理，渲染结束就关。Chrome 不能下载文件，也不接管宿主进程的信号。
 * 截图等待可见图片与字体，等待有单独的时限；超过后照常截图，notes 写明有几张图片、几个字体没有加载完。
 * @param {{config:object,launch?:Function,proxy?:Function,tmpRoot?:string}} options 完整配置、浏览器/代理启动函数与临时目录根；proxy 收到 allowedPorts 和 allowHost。
 * @returns {{render:Function,close:()=>Promise<void>}} render 返回网页字段、可选 PNG 和截图截断说明；渲染后的 HTML 超过 web.maxPageMB（按字符数）时报 too_large；web.chrome.path 为空时报未找到浏览器（webReason 为 browser_missing），该路径的浏览器未能启动时报错写出这个路径（browser_failed）。
 *   render 的 cookieScope 是 web.cookies 里为起始主机登记的主机（见 cookieScopeFor）：不传时父域 Cookie 只发给起始主机及其子域；传了且它包含起始主机时，父域 Cookie 发给它和它的子域，范围不超过 Cookie 自己的域。
 *   结果的 navigations 按顺序列出主框架经过的每一个网址（服务器跳转的每一跳和页面脚本触发的跳转）；超时的报错带 responded（主框架是否收到过响应）和 partial：超时那一刻的最终网址、HTML、navigations 和主文档状态，取不到或超过 web.maxPageMB 时没有 partial。
 *   render 的 stopAt(url, { mainFrame }) 在主框架和子框架（iframe）的每一个导航请求（服务器跳转的每一跳和页面脚本触发的跳转）发出之前调用，mainFrame 说明是不是主框架，不能抛错；
 *   返回 true 时取消这个请求，整次渲染不等页面加载完就返回 { stoppedAt, url, navigations, status, html:'' }：stoppedAt 和 url 都是这一跳，主框架停下时 navigations 的最后一项也是它，
 *   status 是之前主框架最后收到的状态（可能没有）；停下以后网页的其他请求一律取消。
 *   页面弹出的新窗口：Chrome 的弹出窗口拦截照常开着，没有用户激活的 window.open 不会创建新窗口；有用户激活时开出的新窗口一出现就关掉。
 */
export function createChrome({ config, launch = launchChrome, proxy = startGuardProxy, tmpRoot = tmpdir() }) {
  const chrome = config.web.chrome
  const shutdown = new AbortController()
  const jobs = new Set(), resources = new Set(), waiting = []
  let running = 0, closePromise
  const interruption = message => new LookError('fetch_failed', message)
  const onExit = () => {
    for (const resource of resources) {
      kill(resource.browser?.process())
      if (resource.dir) rmSync(resource.dir, { recursive:true, force:true })
    }
  }
  process.once('exit', onExit)

  function acquire(signal) {
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const ticket = { start() { signal.removeEventListener('abort', cancel); running++; resolve() } }
      const cancel = () => { const index = waiting.indexOf(ticket); if (index >= 0) waiting.splice(index,1); reject(signal.reason) }
      if (running < chrome.maxBrowsers) ticket.start()
      else { waiting.push(ticket); signal.addEventListener('abort', cancel, { once:true }) }
    })
  }
  function release() { running--; waiting.shift()?.start() }

  async function execute(text, { cookies = [], cookieScope, screenshot = false, signal: callerSignal, stopAt } = {}) {
    // 网址和浏览器路径在占用资源之前检查，报错原样交给调用方；下面的 catch 会改写其余错误。
    const url = checkUrl(text, { allowedPorts:config.web.allowedPorts })
    if (!chrome.path) throw Object.assign(new LookError('fetch_failed', '未找到 Chrome 或 Edge。请安装浏览器，或在 web.chrome.path 中填写可执行文件的绝对路径。'), { webReason: 'browser_missing' })
    const combined = callerSignal ? AbortSignal.any([callerSignal,shutdown.signal]) : shutdown.signal
    let acquired = false, timeout, launchPromise, starting = false
    const resource = {}
    const timed = new AbortController(), halted = new AbortController()
    const signal = AbortSignal.any([combined,timed.signal,halted.signal])
    let guard, guardPromise, observedStatus, restrictedStatus, page, stoppedAt, deadline, mainResponse
    const navigations = []
    const visit = address => { if (/^https?:/i.test(address) && navigations.at(-1) !== address) navigations.push(address) }
    const withStatus = error => {
      const httpStatus = restrictedStatus ?? observedStatus
      return Number.isInteger(httpStatus) ? Object.assign(error, { httpStatus }) : error
    }
    /** 超时的报错：写明主框架是否收到过响应，并把已经加载的部分交回调用方再判一次；页面正在跳转、已关闭或 HTML 太大时不交回。 */
    const withPartial = async error => {
      error.responded = observedStatus !== undefined
      if (!page || page.isClosed?.()) return error
      let timer
      try {
        const html = await Promise.race([page.content(), new Promise(resolve => { timer = setTimeout(resolve, PARTIAL_MS) })])
        const address = page.url()
        if (typeof html === 'string' && html.length <= config.web.maxPageMB * 1024 * 1024 && /^https?:/i.test(address)) {
          error.partial = { status: restrictedStatus ?? observedStatus ?? 200, url: address, html, title: '', notes: [], navigations: [...navigations] }
        }
      } catch {
        // 页面正在跳转或已经关掉时取不到 HTML，照常只报超时。
      } finally { clearTimeout(timer) }
      return error
    }
    try {
      await acquire(signal); acquired = true
      resources.add(resource)
      await mkdir(tmpRoot, { recursive:true })
      resource.dir = await mkdtemp(join(tmpRoot,'media-look-chrome-'))
      signal.throwIfAborted()
      // 网页每发一个请求都先经过下面的拦截，主机记进 requested 以后才会到代理；Chrome 自己的后台请求不经过拦截，代理就不转发。
      const requested = new Set([url.hostname])
      guardPromise = proxy({ allowedPorts:config.web.allowedPorts, allowHost:host => requested.has(host) })
      guard = await guardPromise
      signal.throwIfAborted()
      const timeoutMs = chrome.pageTimeoutSeconds * 1000
      timeout = setTimeout(() => timed.abort(Object.assign(interruption('网页浏览器处理超时'), { webReason: 'timeout' })), timeoutMs)
      deadline = Date.now()+timeoutMs
      starting = true
      // Puppeteer 默认加 --disable-popup-blocking；去掉它，Chrome 自己的弹出窗口拦截照常拦下没有用户激活的 window.open，新窗口不会创建，也就不发请求。
      launchPromise = launch({ executablePath:chrome.path, userDataDir:resource.dir, headless:true, pipe:true, timeout:timeoutMs, env:safeEnvironment(process.env),
        handleSIGINT:false, handleSIGTERM:false, handleSIGHUP:false, downloadBehavior:{ policy:'deny' }, ignoreDefaultArgs:['--disable-popup-blocking'], args:[
          `--proxy-server=http://127.0.0.1:${guard.port}`,
          '--proxy-bypass-list=<-loopback>',
          '--webrtc-ip-handling-policy=disable_non_proxied_udp',
          '--disable-quic',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-domain-reliability',
          // 这三项关掉网络时间、安全浏览实时查询和对搜索引擎的预连接，少一些被代理拒掉的后台请求。
          '--disable-features=NetworkTimeServiceQuerying,SafeBrowsingHashPrefixRealTimeLookups,PreconnectToSearch',
          '--no-first-run',
          '--no-default-browser-check',
        ] }).then(browser => { resource.browser = browser; return browser })
      const browser = await interruptible(launchPromise,signal)
      starting = false
      page = await interruptible(browser.newPage(),signal)
      // 页面有用户激活时（Puppeteer 在页面里执行脚本会给页面用户激活）Chrome 仍放行弹出窗口；这种新窗口一出现就关掉，不让它继续请求，它的第一个请求可能已经发出。
      page.on('popup', popup => { void popup?.close().catch(() => {}) })
      page.on('response', response => {
        if (page.isClosed() || !response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return
        visit(response.url())
        mainResponse = response
        observedStatus = response.status()
        if ([401, 402, 403, 429].includes(observedStatus)) restrictedStatus ??= observedStatus
      })
      page.on('framenavigated', frame => { if (!page.isClosed() && frame === page.mainFrame()) visit(frame.url()) })
      await interruptible(page.setViewport({ width:chrome.viewportWidth, height:Math.min(chrome.viewportWidth,chrome.maxScreenshotHeight), deviceScaleFactor:1 }),signal)
      await interruptible(page.setBypassServiceWorker(true),signal)
      await interruptible(page.setRequestInterception(true),signal)
      page.on('request', request => {
        // 主框架和子框架的导航请求（服务器跳转的每一跳和页面脚本跳转）先问 stopAt：命中就取消，整次渲染不等页面加载完就在这一跳停下；停下以后网页的其他请求一律取消。
        if (stoppedAt === undefined && stopAt && request.isNavigationRequest()) {
          const mainFrame = request.frame() === page.mainFrame()
          if (stopAt(request.url(), { mainFrame })) {
            stoppedAt = request.url()
            if (mainFrame) visit(stoppedAt)
            halted.abort(interruption('网页浏览器已按调用方的要求停在这一跳'))
          }
        }
        // 浏览器关闭会撤销尚未处理的请求，此时无需再向 CDP 回复。
        if (stoppedAt !== undefined) { void request.abort('blockedbyclient').catch(() => {}); return }
        const target = new URL(request.url())
        const allowed = ['http:','https:','data:','blob:'].includes(target.protocol)
        if (allowed && target.hostname) requested.add(target.hostname)
        void (allowed ? request.continue() : request.abort('blockedbyclient')).catch(() => {})
      })
      const loading = screenshot && trackLoading(page)
      const selected = cookiesForPage(cookies,url,cookieScope)
      if (selected.length) await interruptible(page.setCookie(...selected),signal)
      const navigation = page.goto(url.href, { waitUntil:'networkidle2', timeout:timeoutMs })
      let response, waited = 0
      if (loading) {
        // 三张以上图片一直没有响应时，networkidle2 等不到网络空闲。只剩这类内容时先往下走，由截图前的准备按时限等待。
        const loaded = new AbortController()
        navigation.catch(() => {})
        try {
          response = await interruptible(Promise.race([navigation,assetsLeft(page,loading,deadline,AbortSignal.any([signal,loaded.signal])).then(ms => { waited = ms; return mainResponse })]),signal)
        } finally { loaded.abort() }
      } else response = await interruptible(navigation,signal)
      if (response?.headers()['x-media-look-blocked'] === '1') throw new LookError('blocked_url','安全限制：网页目标地址或端口不允许访问')
      const prepared = screenshot && await prepareScreenshot(page,chrome,signal,{ deadline,assetsQuiet:loading.assetsQuiet,waited })
      const htmlChars = await interruptible(page.evaluate(() => document.documentElement?.outerHTML.length ?? 0),signal)
      if (htmlChars > config.web.maxPageMB * 1024 * 1024) throw new LookError('too_large','渲染后的网页超过 web.maxPageMB，未读取正文')
      const result = { status:restrictedStatus ?? response?.status() ?? 200, url:page.url(), html:await interruptible(page.content(),signal), title:await interruptible(page.title(),signal), notes:[], navigations:[...navigations] }
      if (prepared) {
        const { height,cap,images,fonts } = prepared
        result.screenshot = Buffer.from(await interruptible(page.screenshot({ type:'png', clip:{ x:0,y:0,width:chrome.viewportWidth,height:cap }, captureBeyondViewport:true }),signal))
        result.screenshotTruncated = height > cap
        if (result.screenshotTruncated) result.notes.push(`网页截图已截断：页面高 ${height} 像素，只保留顶部 ${cap} 像素。`)
        if (images) result.notes.push(`截图范围内有 ${images} 张图片未完成加载，截图可能包含占位或缺失图片。`)
        if (fonts) result.notes.push(`页面有 ${fonts} 个字体未完成加载，截图可能使用替代字体。`)
      }
      if (guard.blocked()) result.notes.push('安全限制：浏览器的部分请求被地址校验代理拒绝。')
      // 取完页面之后才命中 stopAt 的跳转同样按停下交回，不交出跳转之前的页面。
      if (halted.signal.aborted) throw halted.signal.reason
      return result
    } catch (error) {
      if (error.code === 'blocked_url' || error.code === 'too_large') throw withStatus(error)
      if (halted.signal.aborted && !combined.aborted) return { status:restrictedStatus ?? observedStatus, url:stoppedAt, html:'', title:'', notes:[], navigations:[...navigations], stoppedAt }
      if (timed.signal.aborted) throw await withPartial(withStatus(timed.signal.reason))
      if (combined.aborted) throw withStatus(interruption('网页浏览器处理已取消'))
      if (starting && error.name !== 'TimeoutError') throw Object.assign(new LookError('fetch_failed', `浏览器未能启动：${chrome.path}。请确认该文件存在且可以运行，或在 web.chrome.path 中改为其他 Chrome 或 Edge 的绝对路径。`), { webReason: 'browser_failed' })
      if (/net::ERR_(TUNNEL_CONNECTION_FAILED|PROXY_CONNECTION_FAILED)/.test(error.message) && guard?.blocked()) throw new LookError('blocked_url','安全限制：网页目标地址或端口不允许访问')
      const reason = error.name === 'TimeoutError' ? 'timeout' : /net::ERR_(?:CONNECTION_|NAME_NOT_RESOLVED|NETWORK_CHANGED|INTERNET_DISCONNECTED|TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SSL_|CERT_)/.test(error.message) ? 'network_error' : undefined
      const failure = withStatus(Object.assign(interruption(reason === 'timeout' ? '网页浏览器处理超时' : '网页浏览器无法完成读取'), reason ? { webReason: reason } : {}))
      throw reason === 'timeout' ? await withPartial(failure) : failure
    } finally {
      clearTimeout(timeout)
      // launch 的超时由 Puppeteer 执行；即使调用方取消，也等它交回进程所有权。
      if (launchPromise) await launchPromise.catch(() => {})
      try { if (resource.browser) await stopBrowser(resource.browser,config.process.killGraceMs) }
      finally {
        // 启动失败的代理没有监听端口，原请求已收到该失败。
        try {
          const started = guardPromise && await guardPromise.catch(() => undefined)
          try { if (started) await started.close() }
          finally { if (resource.dir) await rm(resource.dir, { recursive:true, force:true }) }
        } finally {
          resources.delete(resource)
          if (acquired) release()
        }
      }
    }
  }
  return {
    render(url,options) {
      if (shutdown.signal.aborted) return Promise.reject(interruption('网页浏览器已关闭'))
      const job = execute(url,options)
      jobs.add(job)
      job.then(() => jobs.delete(job), () => jobs.delete(job))
      return job
    },
    close() {
      if (!closePromise) {
        shutdown.abort(interruption('网页浏览器已关闭'))
        closePromise = (async () => {
          try { await Promise.allSettled([...jobs]) }
          finally { process.removeListener('exit',onExit) }
        })()
      }
      return closePromise
    },
  }
}

/** 记录页面里正在加载的内容。
 * @returns {{assetsQuiet:(since:number)=>boolean,onlyAssets:()=>boolean}} assetsQuiet 判断从 since（毫秒时间戳）起，是否已有 QUIET_MS 没有图片或字体在加载；
 *   onlyAssets 判断是否只剩图片、字体和音视频没有加载完，其他请求和 networkidle2 一样可以有 2 个。
 */
function trackLoading(page) {
  const assets = new Set(), media = new Set(), others = new Set()
  let changedAt = 0
  const track = (event,update) => page.on(event,request => {
    const type = request.resourceType(), asset = ['image','font'].includes(type)
    update(asset ? assets : type === 'media' ? media : others,request)
    if (asset) changedAt = Date.now()
  })
  track('request',(group,request) => group.add(request))
  track('requestfinished',(group,request) => group.delete(request))
  track('requestfailed',(group,request) => group.delete(request))
  return {
    assetsQuiet:since => !assets.size && Date.now()-Math.max(since,changedAt) >= QUIET_MS,
    onlyAssets:() => assets.size+media.size > 0 && others.size <= 2,
  }
}

/** 等到页面已经载入、只剩图片这类内容没有加载完，并且持续了 ASSETS_WAIT_MS。
 * @returns {Promise<number|undefined>} 已经等待的毫秒数；signal 取消时为 undefined。
 */
async function assetsLeft(page,loading,deadline,signal) {
  for (let since;;) {
    await new Promise(resolve => setTimeout(resolve,100))
    if (signal.aborted) return
    if (!loading.onlyAssets()) { since = undefined; continue }
    since ??= Date.now()
    const waited = Date.now()-since
    // 页面正在跳转时不能执行脚本，按还没有载入处理。
    if (waited >= Math.min(ASSETS_WAIT_MS,(deadline-since)/2) && await page.evaluate(() => document.readyState !== 'loading').catch(() => false)) return waited
  }
}

/** 从上到下滚动一遍，触发懒加载，再回到顶部，统计截图范围内没有加载完的图片和字体。
 * 有的图片一直不会加载完，例如服务器不响应，或者网页锁定了滚动、没有触发懒加载。等待有时限，之后照常截图。 */
async function prepareScreenshot(page,chrome,signal,{ deadline,assetsQuiet,waited }) {
  const height = await interruptible(page.evaluate(() => Math.max(document.documentElement.scrollHeight,document.body?.scrollHeight ?? 0,window.innerHeight)),signal)
  const cap = Math.min(height,chrome.maxScreenshotHeight,MAX_CAPTURE_HEIGHT)
  const viewportHeight = Math.min(chrome.viewportWidth,cap)
  const lastTop = Math.max(0,cap-viewportHeight)
  let left = Math.max(0,Math.min(SCREENSHOT_WAIT_MS-waited,(deadline-Date.now())/2))
  const scroll = top => interruptible(page.evaluate(async top => {
    scrollTo({ top,behavior:'instant' })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  },top),signal)
  /** 等视口顶部到 bottom 之间的图片和字体加载完；没有图片或字体在加载，或者超过时限时不再等。计时放在这边，网页可以替换自己的 setTimeout。 */
  const settle = async (bottom,limit) => {
    if (!left) return
    const started = Date.now(), until = started+Math.min(limit,left)
    const finished = page.evaluate(visibleAssets,bottom,true).then(() => true)
    do {
      if (await interruptible(Promise.race([finished,new Promise(resolve => setTimeout(resolve,50))]),signal)) break
    } while (Date.now() < until && !assetsQuiet(started))
    left = Math.max(0,left-(Date.now()-started))
  }
  // 保持普通视口，覆盖初始截图范围；页面后来增加的内容不能延长滚动范围。
  for (let top = 0; ; top = Math.min(top+viewportHeight,lastTop)) {
    await scroll(top)
    await settle(undefined,SCREEN_WAIT_MS)
    if (top === lastTop) break
  }
  await scroll(0)
  await settle(cap,SCREENSHOT_WAIT_MS)
  return { ...await interruptible(page.evaluate(visibleAssets,cap,false),signal),cap }
}

/** 在页面里运行：解码从视口顶部到 bottom（默认是视口底部）之间的图片，再统计没有加载完的图片和字体；loading 为真时也等正在加载的图片和字体。
 * 折叠内容（content-visibility: hidden）里的图片不显示，Chrome 也不会加载，不等也不统计。 */
async function visibleAssets(bottom,loading) {
  const visibleImages = () => [...document.images].filter(image => {
    const rect = image.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < (bottom ?? window.innerHeight) && rect.right > 0 && rect.left < window.innerWidth && image.checkVisibility?.() !== false
  })
  await Promise.allSettled([...visibleImages().filter(image => loading || image.complete).map(image => image.decode()),...(loading ? [document.fonts.ready] : [])])
  return {
    height:Math.max(document.documentElement.scrollHeight,document.body?.scrollHeight ?? 0,window.innerHeight),
    images:visibleImages().filter(image => {
      const pendingSource = image.getAttribute('data-src')
      const placeholder = pendingSource && pendingSource !== image.getAttribute('src') && image.currentSrc.startsWith('data:') && image.naturalWidth === 1 && image.naturalHeight === 1
      return !image.complete || image.naturalWidth === 0 || placeholder
    }).length,
    fonts:[...document.fonts].filter(font => font.status !== 'loaded' && font.status !== 'unloaded').length,
  }
}

// 父域 cookie 默认只授予起始主机及其子域；scope（登记主机）包含起始主机时授予 scope 及其子域，不超过 cookie 自己的域。Path 和 Secure 由 Chrome 按每次请求判断。
function cookiesForPage(cookies,url,scope) {
  const now = Date.now()/1000
  const secureSource = new URL(url)
  secureSource.protocol = 'https:'
  const host = url.hostname.toLowerCase()
  const registered = typeof scope === 'string' ? scope.toLowerCase().replace(/\.$/,'') : ''
  const covered = registered !== '' && (host === registered || host.endsWith(`.${registered}`))
  const normalized = cookie => cookie.domain.toLowerCase().replace(/^\./,'')
  // 两个域都是起始主机的后缀，取更长（更具体）的那个。
  const parentOf = domain => covered && domain.length < registered.length ? registered : covered ? domain : host
  return cookies.filter(cookie => {
    const domain = normalized(cookie)
    const domainMatches = host === domain || (!cookie.hostOnly && host.endsWith(`.${domain}`))
    return domainMatches && (!cookie.expires || cookie.expires > now)
  }).map(cookie => ({ name:cookie.name, value:cookie.value, path:cookie.path, secure:cookie.secure, httpOnly:cookie.httpOnly,
    ...(cookie.hostOnly ? { url:cookie.secure ? secureSource.href : url.href } : { domain:`.${parentOf(normalized(cookie))}` }),
    ...(cookie.expires ? { expires:cookie.expires } : {}),
  }))
}
function interruptible(promise,signal) {
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); return Promise.reject(signal.reason) }
  return new Promise((resolve,reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort',abort,{ once:true })
    Promise.resolve(promise).then(resolve,reject).finally(() => signal.removeEventListener('abort',abort))
  })
}
function kill(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') {
    // macOS 上，组内进程都已退出、尚未回收时返回 EPERM，按已退出处理。
    try { process.kill(-child.pid,'SIGKILL'); return } catch (error) { if (!['ESRCH','EPERM'].includes(error.code)) throw error }
  }
  child.kill('SIGKILL')
}
async function stopBrowser(browser,graceMs) {
  const child = browser.process()
  const exited = child && child.exitCode === null && child.signalCode === null ? once(child,'exit') : Promise.resolve()
  let timer
  const deadline = new Promise(resolve => { timer = setTimeout(resolve,graceMs) })
  try {
    await Promise.race([Promise.resolve().then(() => browser.close()).catch(() => {}),deadline])
    kill(child)
    await exited
  } finally { clearTimeout(timer) }
}
