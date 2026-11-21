/** 每次渲染使用独立临时 Chrome 配置和独立守卫代理；代理只转发网页自己请求过的主机，Chrome 自己发起的后台请求不出网。 */
import { launch as launchChrome } from 'puppeteer-core'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { checkUrl } from './address.js'
import { startGuardProxy } from './proxy.js'
import { LookError } from '../errors.js'
import { safeEnvironment } from '../../process.js'

/** 创建有限并发的浏览器渲染器；close 取消排队与在途任务，等待进程退出后删除配置目录。
 * 每次渲染单开一个守卫代理，渲染结束就关。Chrome 不能下载文件，也不接管宿主进程的信号。
 * 截图等待可见图片与字体；持续挂起的资源遵守 pageTimeoutSeconds 总预算并使本次渲染超时。
 * @param {{config:object,launch?:Function,proxy?:Function,tmpRoot?:string}} options 完整配置、浏览器/代理启动函数与临时目录根；proxy 收到 allowedPorts 和 allowHost。
 * @returns {{render:Function,close:()=>Promise<void>}} render 返回网页字段、可选 PNG 和截图截断说明；渲染后的 HTML 超过 web.maxPageMB（按字符数）时报 too_large；web.chrome.path 为空时报未找到浏览器（webReason 为 browser_missing），该路径的浏览器未能启动时报错写出这个路径（browser_failed）。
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

  async function execute(text, { cookies = [], screenshot = false, signal: callerSignal } = {}) {
    // 网址和浏览器路径在占用资源之前检查，报错原样交给调用方；下面的 catch 会改写其余错误。
    const url = checkUrl(text, { allowedPorts:config.web.allowedPorts })
    if (!chrome.path) throw Object.assign(new LookError('fetch_failed', '未找到 Chrome 或 Edge。请安装浏览器，或在 web.chrome.path 中填写可执行文件的绝对路径。'), { webReason: 'browser_missing' })
    const combined = callerSignal ? AbortSignal.any([callerSignal,shutdown.signal]) : shutdown.signal
    let acquired = false, timeout, launchPromise, starting = false
    const resource = {}
    const timed = new AbortController()
    const signal = AbortSignal.any([combined,timed.signal])
    let guard, guardPromise, observedStatus, restrictedStatus
    const withStatus = error => {
      const httpStatus = restrictedStatus ?? observedStatus
      return Number.isInteger(httpStatus) ? Object.assign(error, { httpStatus }) : error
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
      starting = true
      launchPromise = launch({ executablePath:chrome.path, userDataDir:resource.dir, headless:true, pipe:true, timeout:timeoutMs, env:safeEnvironment(process.env),
        handleSIGINT:false, handleSIGTERM:false, handleSIGHUP:false, downloadBehavior:{ policy:'deny' }, args:[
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
      const page = await interruptible(browser.newPage(),signal)
      page.on('response', response => {
        if (page.isClosed() || !response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return
        observedStatus = response.status()
        if ([401, 402, 403, 429].includes(observedStatus)) restrictedStatus ??= observedStatus
      })
      await interruptible(page.setViewport({ width:chrome.viewportWidth, height:Math.min(chrome.viewportWidth,chrome.maxScreenshotHeight), deviceScaleFactor:1 }),signal)
      await interruptible(page.setBypassServiceWorker(true),signal)
      await interruptible(page.setRequestInterception(true),signal)
      page.on('request', request => {
        const target = new URL(request.url())
        const allowed = ['http:','https:','data:','blob:'].includes(target.protocol)
        if (allowed && target.hostname) requested.add(target.hostname)
        // 浏览器关闭会撤销尚未处理的请求，此时无需再向 CDP 回复。
        void (allowed ? request.continue() : request.abort('blockedbyclient')).catch(() => {})
      })
      const selected = cookiesForPage(cookies,url)
      if (selected.length) await interruptible(page.setCookie(...selected),signal)
      const response = await interruptible(page.goto(url.href, { waitUntil:'networkidle2', timeout:timeoutMs }),signal)
      if (response?.headers()['x-media-look-blocked'] === '1') throw new LookError('blocked_url','安全限制：网页目标地址或端口不允许访问')
      const prepared = screenshot && await prepareScreenshot(page,chrome,signal)
      const htmlChars = await interruptible(page.evaluate(() => document.documentElement?.outerHTML.length ?? 0),signal)
      if (htmlChars > config.web.maxPageMB * 1024 * 1024) throw new LookError('too_large','渲染后的网页超过 web.maxPageMB，未读取正文')
      const result = { status:response?.status() ?? 200, url:page.url(), html:await interruptible(page.content(),signal), title:await interruptible(page.title(),signal), notes:[] }
      if (prepared) {
        const { height,cap,images,fonts } = prepared
        result.screenshot = Buffer.from(await interruptible(page.screenshot({ type:'png', clip:{ x:0,y:0,width:chrome.viewportWidth,height:cap }, captureBeyondViewport:true }),signal))
        result.screenshotTruncated = height > cap
        if (result.screenshotTruncated) result.notes.push(`网页截图已截断：页面高 ${height} 像素，只保留顶部 ${cap} 像素。`)
        if (images) result.notes.push(`截图范围内有 ${images} 张图片未完成加载，截图可能包含占位或缺失图片。`)
        if (fonts) result.notes.push(`页面有 ${fonts} 个字体未完成加载，截图可能使用替代字体。`)
      }
      if (guard.blocked()) result.notes.push('安全限制：浏览器的部分请求被地址校验代理拒绝。')
      return result
    } catch (error) {
      if (error.code === 'blocked_url' || error.code === 'too_large') throw error
      if (timed.signal.aborted) throw withStatus(timed.signal.reason)
      if (combined.aborted) throw withStatus(interruption('网页浏览器处理已取消'))
      if (starting && error.name !== 'TimeoutError') throw Object.assign(new LookError('fetch_failed', `浏览器未能启动：${chrome.path}。请确认该文件存在且可以运行，或在 web.chrome.path 中改为其他 Chrome 或 Edge 的绝对路径。`), { webReason: 'browser_failed' })
      if (/net::ERR_(TUNNEL_CONNECTION_FAILED|PROXY_CONNECTION_FAILED)/.test(error.message) && guard?.blocked()) throw new LookError('blocked_url','安全限制：网页目标地址或端口不允许访问')
      const reason = error.name === 'TimeoutError' ? 'timeout' : /net::ERR_(?:CONNECTION_|NAME_NOT_RESOLVED|NETWORK_CHANGED|INTERNET_DISCONNECTED|TIMED_OUT|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SSL_|CERT_)/.test(error.message) ? 'network_error' : undefined
      throw withStatus(Object.assign(interruption(reason === 'timeout' ? '网页浏览器处理超时' : '网页浏览器无法完成读取'), reason ? { webReason: reason } : {}))
    } finally {
      clearTimeout(timeout)
      // launch 的超时由 Puppeteer 执行；即使调用方取消，也等它交回进程所有权。
      if (launchPromise) await launchPromise.catch(() => {})
      try { if (resource.browser) await stopBrowser(resource.browser,config.process.killGraceMs) }
      finally {
        // 启动失败的代理没有监听端口，原请求已收到该失败。
        const started = guardPromise && await guardPromise.catch(() => undefined)
        if (started) await started.close()
        if (resource.dir) await rm(resource.dir, { recursive:true, force:true })
        resources.delete(resource)
        if (acquired) release()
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

async function prepareScreenshot(page,chrome,signal) {
  const height = await interruptible(page.evaluate(() => Math.max(document.documentElement.scrollHeight,document.body?.scrollHeight ?? 0,window.innerHeight)),signal)
  const cap = Math.min(height,chrome.maxScreenshotHeight)
  const viewportHeight = Math.min(chrome.viewportWidth,cap)
  const lastTop = Math.max(0,cap-viewportHeight)
  // 保持普通视口，覆盖初始截图范围；页面后来增加的内容不能延长滚动范围。
  for (let top = 0; ; top = Math.min(top+viewportHeight,lastTop)) {
    await interruptible(page.evaluate(async top => {
      scrollTo({ top,behavior:'instant' })
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const images = [...document.images].filter(image => {
        const rect = image.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth
      })
      await Promise.allSettled([...images.map(image => image.decode()),document.fonts.ready])
    },top),signal)
    if (top === lastTop) break
  }
  const state = await interruptible(page.evaluate(async cap => {
    scrollTo({ top:0,behavior:'instant' })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const visibleImages = () => [...document.images].filter(image => {
      const rect = image.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < cap && rect.right > 0 && rect.left < window.innerWidth
    })
    await Promise.allSettled([...visibleImages().map(image => image.decode()),document.fonts.ready])
    return {
      height:Math.max(document.documentElement.scrollHeight,document.body?.scrollHeight ?? 0,window.innerHeight),
      images:visibleImages().filter(image => {
        const pendingSource = image.getAttribute('data-src')
        const placeholder = pendingSource && pendingSource !== image.getAttribute('src') && image.currentSrc.startsWith('data:') && image.naturalWidth === 1 && image.naturalHeight === 1
        return !image.complete || image.naturalWidth === 0 || placeholder
      }).length,
      fonts:[...document.fonts].filter(font => font.status !== 'loaded' && font.status !== 'unloaded').length,
    }
  },cap),signal)
  return { ...state,cap }
}

// 父域 cookie 只授予起始主机及其子域；Path 和 Secure 由 Chrome 按每次请求判断。
function cookiesForPage(cookies,url) {
  const now = Date.now()/1000
  const secureSource = new URL(url)
  secureSource.protocol = 'https:'
  return cookies.filter(cookie => {
    const host = url.hostname.toLowerCase(), domain = cookie.domain.toLowerCase().replace(/^\./,'')
    const domainMatches = host === domain || (!cookie.hostOnly && host.endsWith(`.${domain}`))
    return domainMatches && (!cookie.expires || cookie.expires > now)
  }).map(cookie => ({ name:cookie.name, value:cookie.value, path:cookie.path, secure:cookie.secure, httpOnly:cookie.httpOnly,
    ...(cookie.hostOnly ? { url:cookie.secure ? secureSource.href : url.href } : { domain:`.${url.hostname}` }),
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
    try { process.kill(-child.pid,'SIGKILL'); return } catch (error) { if (error.code !== 'ESRCH') throw error }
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
