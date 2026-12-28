/** DSH 插件入口 dsh-media-look：注册 look、look_zoom、look_find、look_fetch，以及卡片和配置页用的宿主接口。
 * 配置先读 ~/.media-look/config.json，再叠加 cordis 里这个插件的配置；缓存、费用账本和 MCP 入口共用。注册由 Cordis effect 管理。
 * 云端密钥按 dsh.keySource 取，每次请求实时读：models（默认）时，云端转写（MiMo、OpenAI、Gemini）与云端 OCR（Gemini、OpenAI）用 DSH「模型」页的凭据与 API 地址，不在模型页的 MOSS Pro 凭据从 DSH 凭据库按 asr['moss-pro'].apiKeyEnv 读取，不读 keysFile；
 * file 时和 MCP 入口一样，按配置里的凭据名从 keysFile 取密钥，API 地址和模型用配置里的，不读模型页。
 * 配置页保存了配置文件以后，等正在运行的调用和后台任务都结束，插件按新配置重新加载。
 */
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createDshModels } from './look/dsh-models.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LookError } from './look/errors.js'
import { fileKeys } from './look/keys.js'
import { Cache } from './cache.js'
import { CloudBudget } from './cloud.js'
import { createUploads } from './look/uploads.js'
import { DownloadManager } from './download.js'
import { cookieSources, detectCookieSource } from './browser-cookies.js'
import { DEFAULT_TOOL_TIMEOUT_SECONDS } from './config.js'
import { createDownloadIo } from './download-io.js'
import { createDshHost } from './dsh-host.js'
import { createAsrEngines } from './engines.js'
import { createIo, FileStore } from './io.js'
import { probeMedia } from './probe.js'
import { createAv } from './look/av.js'
import { configurationFailure, sharedConfigLocation, withConfigWarning } from './look/config.js'
import { createDocumentRuntime } from './look/doc/runtime.js'
import { createOcrRuntime } from './look/ocr/runtime.js'
import { openDefaultFile } from './look/open-file.js'
import { createLookTemp, prepareLookTempSweep } from './look/temp.js'
import { startMaintenance } from './maintenance.js'
import { createSpeed } from './look/speed.js'
import { createScreen, createScreenStore } from './look/screen.js'
import { createEnvironment } from './look/environment.js'
import { createJobs } from './look/jobs.js'
import { createPathGuard, outputRootCheck, prepareOutputRoots } from './look/paths.js'
import { cleanupZipEntries, zipEntriesDir } from './look/folder.js'
import { createLookService } from './look/service.js'
import { createSettings } from './look/settings.js'
import { createSources } from './look/sources.js'
import { registerRoutes } from './routes.js'
import { createWebRuntime } from './look/web/runtime.js'
import { socialCookieStatus } from './look/web/social-sites.js'
import { MediaLens } from './service.js'
import { windowsDshHome } from './windows.js'
import { registerGuide } from './skill.js'
import { registerTools } from './tools.js'

export const name = 'dsh-media-look'
export const inject = ['tools', 'workingDirectory']

const loadSharp = async () => (await import('sharp')).default

/** 注册 mediaLens 能力服务和四个 look 工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx DSH 上下文。
 * @param {object} raw cordis.yml 里这个插件的配置，只写只给 DSH 用的覆盖。
 * @returns {Promise<void>}
 */
export async function apply(ctx, raw) {
  const home = homedir()
  const dshModels = createDshModels({
    llm: () => ctx.get('llm'),
    settings: () => ctx.get('settings'),
    credentials: () => ctx.get('credentials'),
    credentialRef,
  })
  const settings = createSettings({
    home,
    env: process.env,
    Schema,
    cordis: raw ?? {},
    readCloud: current => dshModels.readCloud(current),
    writeDshKeys: ops => dshModels.writeDshKeys(ops),
  })

  // 配置无效时只提供诊断和恢复。修复后并发到达的请求共用一次初始化。
  let active, pending, registeredTimeout
  const ready = () => pending ??= settings.resolved()
    .then(config => start(ctx, config, home, dshModels))
    .then(instance => {
      active = instance
      // 修复后的超时时间与注册值不一致时，等本次调用结束再更新工具注册。
      if (registeredTimeout && registeredTimeout !== active.config.timeoutSeconds) active.reload.request()
      return active
    }, error => { pending = undefined; throw error })
  ctx.inject(['connection'], scope => registerRoutes(scope.connection, {
    settings: {
      ...settings,
      async save(request, published) {
        const { uploads } = await ready()
        return uploads.settings(settings).save(request, published)
      },
    },
    logger: ctx.logger,
    status: async (current, isCurrent) => current ? (await ready()).status(current, isCurrent) : { home, platform: process.platform },
    progress: callId => active?.progress(callId) ?? { running: false },
    openFile: async which => {
      const { file: configFile, dataDir } = sharedConfigLocation({ home, env: process.env })
      const file = which === 'sources' ? join(dataDir, 'sources.jsonl') : configFile
      if (!await stat(file).then(info => info.isFile(), () => false)) throw new LookError('not_found', which === 'sources' ? '尚未下载过视频，清单文件尚未创建' : '配置文件尚不存在')
      await openDefaultFile(file)
    },
    saved: request => {
      const hasKeys = req => Boolean(Object.keys(req?.set ?? {}).some(name => String(req.set[name]).trim()) || req?.unset?.length)
      return {
        dsh: Object.keys(request.changes ?? {}).some(key => key !== 'uploadConsent') ? active?.reload.request() ?? 'now' : 'none',
        keys: hasKeys(request.keys),
        ...(hasKeys(request.dshKeys) ? { dshKeys: true } : {}),
      }
    },
  }))

  try { await ready() } catch (error) {
    if (error.code !== 'bad_config') throw error
    ctx.logger.warn(`media-look：${error.message}`)
  }
  async function contextFor(exec) {
    let instance
    try { instance = await ready() }
    catch (error) { return { failure: configurationFailure(error), finish: result => result, release() {} } }
    return instance.contextFor(exec)
  }
  const service = Object.fromEntries(['look', 'zoom', 'find', 'fetch'].map(method => [
    method, (args, context) => context.failure ?? active.uploads.run(context.scope.agent, () => context.look[method](args, context)),
  ]))
  // 这里只用超时值注册工具，工具执行前仍须取得有效配置。
  registeredTimeout = active?.config.timeoutSeconds ?? DEFAULT_TOOL_TIMEOUT_SECONDS
  registerTools(ctx, { service, config: { timeoutSeconds: registeredTimeout }, contextFor })
  registerGuide(ctx)
}

async function start(ctx, config, home, dshModels) {
  let service, environment
  const io = createIo(config, { loadSharp, protectedMedia: () => service ? [...service.activeMedia.keys()] : [], power: () => environment?.power() ?? 'ac' })
  // 账本、缓存和默认下载目录必须从同一个已校验的真实路径派生。
  await io.initialize()
  const speed = createSpeed({ file: join(config.dataDir, 'speed.json'), samples: config.router.speedSamples, withLock: io.withLock })
  const cache = new Cache({ store: new FileStore(join(io.root, 'entries'), { pruneArtifacts: io.prune }), now: Date.now, ttlMs: config.cache.ttlDays * 86400000, maxBytes: config.cache.maxGB * 1e9, pruneIntervalMs: config.cache.pruneIntervalSeconds * 1000 })
  const host = createDshHost(ctx, config)
  const downloadIo = createDownloadIo(config, io)
  const downloads = new DownloadManager({ config, io: downloadIo, store: new FileStore(join(downloadIo.root, 'state')), now: Date.now })
  const budget = new CloudBudget({ store: new FileStore(join(io.root, 'usage')), now: Date.now, withLock: io.withLock, config: config.cloud })
  const keysFromFile = config.dsh.keySource === 'file'
  const uploads = createUploads({config,io,questions:()=>ctx.get('userQuestions'),resolveBaseURL:dshModels.resolveBaseURL})
  service = new MediaLens({ config, speed, cache, io, host, downloads, uploadBlock: uploads.blocked })
  const cloud = uploads.client({
    config,
    budget,
    ...(keysFromFile ? { resolveKey: fileKeys(config.keysFile) } : {
      resolveKey: provider => dshModels.resolveKey(provider, config),
      resolveOcr: provider => dshModels.resolveOcr(provider, config),
    }),
  })
  const asrEngines = createAsrEngines({ io, config, cloud })
  for (const engine of asrEngines) ctx.effect(() => service.registerAsr(engine))
  environment = createEnvironment({ run: io.run, config })
  const sources = createSources({ file: join(config.dataDir, 'sources.jsonl'), withLock: io.withLock, warn: message => ctx.logger.warn(`media-look：${message}`), sourceHashes: io.sourceHashes })
  // 用密钥文件时 API 地址就是配置里的，不传 resolveBaseURL，路由按配置的地址探测网络。
  const resolveBaseURL = keysFromFile ? undefined : (provider, fallback) => dshModels.resolveBaseURL(provider, fallback)
  const av = createAv({ media: service, config, environment, speed, sources, resolveBaseURL })
  const jobs = createJobs({ keepMs: config.mcp.keepMinutes * 60000 })
  const logger = { warn: message => ctx.logger.warn(`media-look：${message}`) }

  // 推迟输出目录核对和独占临时目录子进程的启动，已有文件的清理仍从插件加载时开始计时。
  let storageReady, runtimeReady, currentRuntime, disposed = false
  function ensureStorage() {
    if (storageReady) return storageReady
    storageReady = (async () => {
      const screenStore = createScreenStore({ dir: join(io.root, 'screens'), ttlMs: config.cache.mediaFileTtlHours * 3600000 })
      const zipDir = zipEntriesDir(io.root)
      const outputRoots = await prepareOutputRoots(screenStore, downloads, zipDir)
      // 附件目录由宿主创建。不存在时等宿主创建后再确认，不能主动创建。
      const attachments = outputRootCheck(attachmentsDir)
      await attachments().catch(() => {})
      outputRoots.set(attachmentsDir, attachments)
      return { screenStore, zipDir, outputRoots }
    })().catch(error => { storageReady = undefined; throw error })
    return storageReady
  }

  // 直接调用 mediaLens 服务时也先核对已有的输出目录。
  for (const method of ['withMedia', 'withMediaSession', 'download']) {
    const original = service[method].bind(service)
    service[method] = async (...args) => { await ensureStorage(); return uploads.run(args[1]?.agent, () => original(...args)) }
  }

  const warn = message => ctx.logger.warn(`media-look：${message}`)
  const sweepExisting = await prepareLookTempSweep(io.root).catch(error => {
    warn('无法核对过期临时目录：' + error.message)
    return async () => {}
  })
  const maintenance = startMaintenance([
    { label: '下载视频清理', work: async () => { await ensureStorage(); if ((await downloads.cleanup()).warnings.length) warn('部分到期视频未能清理，请检查下载目录') } },
    { label: '缓存回收', work: () => cache.prune() },
    { label: '临时目录清理', work: () => io.sweepTemp() },
    { label: '过期文档和浏览器临时目录清理', work: sweepExisting ?? (() => currentRuntime?.temp.sweep()), startupOnly: true },
    { label: '屏幕截图清理', work: async () => (await ensureStorage()).screenStore.cleanup() },
    { label: '解压条目清理', work: async () => {
      const { zipDir, outputRoots } = await ensureStorage()
      await cleanupZipEntries(await outputRoots.get(zipDir)(), { ttlMs: config.cache.mediaFileTtlHours * 3600000 })
    } },
  ], { intervalMs: config.download.cleanupIntervalSeconds * 1000, warn: message => warn('到期清理：' + message) })

  async function closeRuntime(runtime) {
    if (!runtime) return
    await Promise.allSettled([runtime.docs.close(), runtime.web.close(), runtime.temp.close()])
  }

  function ensureRuntime() {
    if (disposed) return Promise.reject(new LookError('unsupported', 'media look 插件已停止'))
    if (runtimeReady) return runtimeReady
    runtimeReady = (async () => {
      const storage = await ensureStorage()
      const temp = await createLookTemp(io.root)
      const tmpDir = temp.path
      // PaddleOCR-VL 进程输出的末尾可能带用户名，只写进插件日志。
      const docs = createDocumentRuntime({ config, cache, io, cloud, loadSharp, run: io.run, tmpDir, environment, speed, resolveBaseURL, entry: 'dsh', logger })
      const web = createWebRuntime({ config, cache, io, loadSharp, run: io.run, tmpDir })
      const screen = createScreen({ config, run: io.run, store: storage.screenStore, loadSharp })
      const look = withConfigWarning(createLookService({ config, loadSharp, run: io.run, probe: probeMedia, jobs, tmpDir, zipDir: storage.zipDir, waitMs: Math.max(1, config.timeoutSeconds - 10) * 1000, av, web, screen, docs }), config.ignoredFields)
      const runtime = { ...storage, temp, docs, web, look }
      if (disposed) {
        await closeRuntime(runtime)
        throw new LookError('unsupported', 'media look 插件已停止')
      }
      currentRuntime = runtime
      return runtime
    })().catch(error => { runtimeReady = undefined; throw error })
    return runtimeReady
  }

  // 配置页在工具尚未运行前查看本机引擎状态时只检查文件存在性，不起临时目录子进程。
  let statusOcr
  const readOcrStatus = () => (currentRuntime ? currentRuntime.docs.ocrStatus() : (statusOcr ??= createOcrRuntime({ config, cache, io, loadSharp, environment, speed, resolveBaseURL, logger })).status())

  const dshHome = process.platform === 'win32' ? windowsDshHome(home, process.env) : process.env.DSH_HOME ?? join(home, '.dsh')
  const attachmentsDir = join(dshHome, 'attachments')
  // 调用 id 到读进度的函数；卡片在调用运行时轮询 media-look.progress。
  const live = new Map()
  let activeCalls = 0

  /** 每次调用按会话工作区建路径检查器，确认当前模型能不能看图，并登记这次调用的进度。 */
  async function contextFor(exec) {
    activeCalls++
    try { return await prepareContext(exec) }
    catch (error) { activeCalls--; reload.check(); throw error }
  }
  async function prepareContext(exec) {
    const { outputRoots, look } = await ensureRuntime()
    const cwd = exec.agent ? await ctx.workingDirectory.ensure(exec.agent, exec.signal) : undefined
    const guard = createPathGuard({
      defaultMcpRoots: false, explicitRoots: config.allowedRoots, dataDir: config.dataDir, cacheDir: io.root, downloadDir: downloadIo.root,
      allowedRoots: [...(cwd ? [cwd] : []), ...config.allowedRoots], outputRoots, deniedPaths: config.deniedPaths, cwd: cwd ?? home, home, configFile: join(config.dataDir, 'config.json') })
    let imageReason
    try {
      await host.assertAttach({ agent: exec.agent, signal: exec.signal }, 1)
    } catch (error) {
      exec.signal?.throwIfAborted()
      imageReason = error.code === 'text_only' ? error.message : '当前会话无法附图，请检查模型设置和附件服务'
    }
    const images = !imageReason
    let released = false
    return {
      look, guard, guardWrite: target => guard.resolveWritable(target), images, scope: { agent: exec.agent, signal: exec.signal, cwd }, finish: result => finish(result, imageReason, exec.signal),
      watch: read => { if (exec.callId) live.set(exec.callId, read) },
      release: () => {
        if (released) return
        released = true
        activeCalls--
        if (exec.callId) live.delete(exec.callId)
        reload.check()
      },
    }
  }

  /** 卡片查进度：还在运行就给阶段和已用时间，否则只说不在运行。 */
  function progress(callId) {
    const state = live.get(callId)?.()
    if (!state) return { running: false }
    const { stage, done, total, rung } = state.progress ?? {}
    return { running: true, elapsedMs: state.elapsedMs, ...(stage ? { progress: { stage, done, total, rung } } : {}) }
  }

  // 配置页保存配置文件以后，没有调用和后台任务在跑时才重新加载，免得打断正在识别或转写的任务。
  const fiber = ctx.fiber
  const busy = () => activeCalls > 0 || jobs.busy() || service.active.size > 0
  const reload = {
    pending: false, timer: undefined,
    check() {
      if (!this.pending || disposed) return false
      clearTimeout(this.timer)
      const waiting = busy()
      this.timer = setTimeout(() => {
        if (!this.pending || disposed) return
        if (busy()) return this.check()
        this.pending = false
        fiber.restart().catch(error => ctx.logger.warn(`media-look：按新配置重新加载失败：${error.message}`))
      }, waiting ? 2000 : 200)
      this.timer.unref()
      return !waiting
    },
    request() {
      this.pending = true
      return this.check() ? 'now' : 'after_jobs'
    },
  }
  ctx.effect(() => () => { reload.pending = false; clearTimeout(reload.timer) })

  /** 网络探测用的地址：当前云端转写提供方的 API 地址；跟随 DSH「模型」页时用模型页里的地址。 */
  const onlineURL = current => {
    const fallback = current.asr[current.router.cloudAsr].baseURL
    return current.dsh.keySource === 'file' ? fallback : dshModels.resolveBaseURL(current.router.cloudAsr, fallback)
  }
  /** 配置页「视频下载的 Cookie」：副本文件看在不在；浏览器按顺序检查每一个是否登录了允许下载的网站，只看 Cookie 的域名、名称和到期时间，不读取钥匙串。 */
  async function downloadCookies(download, exists, isCurrent) {
    if (!isCurrent()) return { kind: 'none' }
    if (download.cookiesFile) return { kind: 'file', file: download.cookiesFile, exists: await exists(download.cookiesFile) }
    const sources = cookieSources(download.cookiesFromBrowser, process.platform)
    if (!sources.length) return { kind: 'none' }
    if (sources[0].browser === 'yt-dlp') return { kind: 'yt-dlp', value: sources[0].value }
    await ensureStorage()
    const detected = await io.temp(workDir => isCurrent() ? detectCookieSource({ sources, hosts: download.allowedHosts, workDir, all: true }) : undefined)
    if (!detected) return { kind: 'none' }
    const { checks, chosen } = detected
    return { kind: 'browser', chosen: checks.indexOf(chosen), checks: checks.map(check => ({ label: check.label, state: check.state })) }
  }
  /** 配置页上的运行状态：电源和网络、用量、本机引擎（各自是否可用）、PaddleOCR-VL 模型目录里是哪一版、版面引擎空闲多少秒后释放、cookie 副本在不在、下载用哪个浏览器的 Cookie。除了按哈希认版本时读的 PaddleOCR-VL 的 config.json 和浏览器 Cookie 的名称与到期时间，只看文件在不在，不读内容。 */
  async function status(current, isCurrent) {
    const exists = file => stat(file).then(info => info.isFile(), () => false)
    const archiveStore = new FileStore(join(io.root, 'web-archive'))
    const days = await budget.usage(7)
    let archiveCount = 0
    try {
      const record = JSON.parse((await archiveStore.read(`daily-${days[0].date}`)) ?? 'null')
      if (record?.date === days[0].date && Number.isSafeInteger(record.count)) archiveCount = record.count
    } catch {
      // 计数文件坏了时存档查询本身会拒绝并说明；配置页只按 0 显示。
    }
    const ocr = await readOcrStatus()
    const local = await Promise.all(asrEngines.filter(engine => engine.installed).map(async engine => [engine.id, await engine.installed()]))
    const cookies = await Promise.all(current.web.cookies.map(async cookie => ({ hosts: cookie.hosts, file: cookie.file, exists: await exists(cookie.file) })))
    const power = await environment.power()
    const endpoint = !current.offlineOnly && isCurrent() ? await onlineURL(current) : undefined
    const online = endpoint && isCurrent() ? await environment.online(endpoint) : null
    return {
      home, dataDir: config.dataDir, platform: process.platform,
      environment: { power, online },
      usage: { days, archive: archiveCount },
      uploads: await uploads.recipients().catch(() => null),
      engines: { ...Object.fromEntries(local), paddle: ocr.paddle.ok, 'paddle-vl': ocr['paddle-vl'].ok, lighton: ocr.lighton.ok },
      paddleVlModel: ocr['paddle-vl'].model ?? null,
      layoutIdleSeconds: config.ocr.layout.idleSeconds,
      cookies,
      social: socialCookieStatus(cookies),
      download: await downloadCookies(current.download, exists, isCurrent),
      ego: current.web.ego.sites,
      sources: { file: sources.file, count: await sources.count() },
    }
  }
  /** sharp 输出的图存成 DSH 附件，结果里只留附件引用，可以原样写进会话。 */
  async function finish(result, imageReason, signal) {
    // 只有宿主确认模型不支持图片输入时，才向会话报告这项限制。
    if (imageReason) result = { ...result, lines: result.lines.map(line => line
      .replace(/^当前会话不能向模型提供图片（[^）]*）|^当前会话模型不支持图片输入/, imageReason)) }
    if (result.images.length) signal?.throwIfAborted()
    const raw = result.images.filter(image => image.data)
    const attachments = ctx.get('attachments')
    const refs = !imageReason && raw.length && attachments ? await attachments.saveImages(raw.map(image => ({ data: new Uint8Array(image.data), mediaType: image.mimeType, name: image.mimeType === 'image/png' ? 'media-look.png' : 'media-look.jpg' }))) : []
    if (result.images.length) signal?.throwIfAborted()
    let next = 0
    const kept = []
    for (const { label, anchor, width, height, mimeType, attachment, data } of result.images) {
      const ref = data ? refs[next++] : attachment
      if (ref) kept.push({ label, anchor, width, height, mimeType, attachment: ref })
    }
    const dropped = result.images.length - kept.length
    return { ...result, images: kept, lines: dropped ? [...result.lines, `本次无法向模型提供图片，${dropped} 张图未提供；不要描述未提供的画面`] : result.lines }
  }

  ctx.effect(() => async () => {
    disposed = true
    await maintenance.stop()
    const pending = runtimeReady
    const runtime = currentRuntime ?? (pending ? await pending.catch(() => undefined) : undefined)
    await Promise.allSettled([closeRuntime(runtime), statusOcr?.close(), service.dispose()])
    await io.sourceCopies.close()
  })
  ctx.effect(() => ctx.provide('mediaLens', service))
  return { config, contextFor, status, progress, reload, uploads }
}
