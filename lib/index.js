/** DSH 插件入口 @miint-sunny/dsh-media-look：注册 look、look_zoom、look_find、look_fetch，以及卡片和配置页用的宿主接口。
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
import sharp from 'sharp'
import { Cache } from './cache.js'
import { CloudBudget, createCloudClient } from './cloud.js'
import { DownloadManager } from './download.js'
import { cookieSources, detectCookieSource } from './browser-cookies.js'
import { createDownloadIo } from './download-io.js'
import { createDshHost } from './dsh-host.js'
import { createAsrEngines } from './engines.js'
import { createIo, FileStore } from './io.js'
import { probeMedia } from './probe.js'
import { createAv } from './look/av.js'
import { overlayConfig, readSharedConfig, resolveLookConfig } from './look/config.js'
import { createDocumentRuntime } from './look/doc/runtime.js'
import { openDefaultFile } from './look/open-file.js'
import { createLookTemp } from './look/temp.js'
import { startMaintenance } from './maintenance.js'
import { createSpeed } from './look/speed.js'
import { createScreen, createScreenStore } from './look/screen.js'
import { createEnvironment } from './look/environment.js'
import { createJobs } from './look/jobs.js'
import { createPathGuard, prepareOutputRoots } from './look/paths.js'
import { cleanupZipEntries, zipEntriesDir } from './look/folder.js'
import { createLookService } from './look/service.js'
import { createSettings } from './look/settings.js'
import { createSources } from './look/sources.js'
import { registerRoutes } from './routes.js'
import { createWebRuntime } from './look/web/runtime.js'
import { MediaLens } from './service.js'
import { windowsDshHome } from './windows.js'
import { registerGuide } from './skill.js'
import { registerTools } from './tools.js'

export const name = '@miint-sunny/dsh-media-look'
export const inject = ['tools', 'workingDirectory']

/** 注册 mediaLens 能力服务和四个 look 工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx DSH 上下文。
 * @param {object} raw cordis.yml 里这个插件的配置，只写只给 DSH 用的覆盖。
 * @returns {Promise<void>}
 */
export async function apply(ctx, raw) {
  const home = homedir()
  const shared = await readSharedConfig({ home, env: process.env })
  const source = `${shared.file} 加 cordis 里的 media-look 配置`
  const config = resolveLookConfig(overlayConfig(shared.raw, raw ?? {}, source), { Schema, home, env: process.env, dataDir: shared.dataDir, file: source })
  let service, environment
  const io = createIo(config, { sharp, protectedMedia: () => service ? [...service.activeMedia.keys()] : [], power: () => environment?.power() ?? 'ac' })
  await io.initialize()
  const speed = createSpeed({ file: join(config.dataDir, 'speed.json'), samples: config.router.speedSamples, withLock: io.withLock })
  const cache = new Cache({ store: new FileStore(join(io.root, 'entries'), { pruneArtifacts: io.prune }), now: Date.now, ttlMs: config.cache.ttlDays * 86400000, maxBytes: config.cache.maxGB * 1e9, pruneIntervalMs: config.cache.pruneIntervalSeconds * 1000 })
  const host = createDshHost(ctx, config)
  const downloadIo = createDownloadIo(config, io)
  await downloadIo.initialize()
  const downloads = new DownloadManager({ config, io: downloadIo, store: new FileStore(join(downloadIo.root, 'state')), now: Date.now })
  service = new MediaLens({ config, speed, cache, io, host, downloads })
  const dshModels = createDshModels({
    llm: () => ctx.get('llm'),
    settings: () => ctx.get('settings'),
    credentials: () => ctx.get('credentials'),
    credentialRef,
  })
  const budget = new CloudBudget({ store: new FileStore(join(io.root, 'usage')), now: Date.now, withLock: io.withLock, config: config.cloud })
  const keysFromFile = config.dsh.keySource === 'file'
  const cloud = createCloudClient({
    config,
    budget,
    ...(keysFromFile ? { resolveKey: fileKeys(config.keysFile) } : {
      resolveKey: provider => dshModels.resolveKey(provider, config),
      resolveOcr: provider => dshModels.resolveOcr(provider, config),
    }),
  })
  const asrEngines = createAsrEngines({ io, config, cloud })
  for (const engine of asrEngines) ctx.effect(() => service.registerAsr(engine))
  const temp = await createLookTemp(io.root)
  const tmpDir = temp.path
  ctx.effect(() => () => temp.close())
  environment = createEnvironment({ run: io.run, config })
  const sources = createSources({ file: join(config.dataDir, 'sources.jsonl'), withLock: io.withLock, warn: message => ctx.logger.warn(`media-look：${message}`) })
  // 用密钥文件时 API 地址就是配置里的，不传 resolveBaseURL，路由按配置的地址探测网络。
  const resolveBaseURL = keysFromFile ? undefined : (provider, fallback) => dshModels.resolveBaseURL(provider, fallback)
  const av = createAv({ media: service, config, environment, speed, sources, resolveBaseURL })
  // PaddleOCR-VL 进程输出的末尾可能带用户名，只写进插件日志。
  const docs = createDocumentRuntime({ config, cache, io, cloud, sharp, run: io.run, tmpDir, environment, speed, resolveBaseURL, entry: 'dsh', logger: { warn: message => ctx.logger.warn(`media-look：${message}`) } })
  ctx.effect(() => () => docs.close())
  const web = createWebRuntime({ config, cache, io, sharp, run: io.run, tmpDir })
  ctx.effect(() => () => web.close())
  const screenStore = createScreenStore({ dir: join(io.root, 'screens'), ttlMs: config.cache.mediaFileTtlHours * 3600000 })
  const zipDir = zipEntriesDir(io.root)
  const outputRoots = await prepareOutputRoots([screenStore.dir, downloadIo.root, zipDir])
  const screen = createScreen({ config, run: io.run, store: screenStore, sharp })
  const jobs = createJobs({ keepMs: config.mcp.keepMinutes * 60000 })
  const look = createLookService({ config, sharp, run: io.run, probe: probeMedia, jobs, tmpDir, zipDir, waitMs: Math.max(1, config.timeoutSeconds - 10) * 1000, av, web, screen, docs })
  const dshHome = process.platform === 'win32' ? windowsDshHome(home, process.env) : process.env.DSH_HOME ?? join(home, '.dsh')
  const attachmentsDir = join(dshHome, 'attachments')
  // 调用 id 到读进度的函数；卡片在调用运行时轮询 media-look.progress。
  const live = new Map()
  let activeCalls = 0

  /** 每次调用按会话工作区建路径检查器，确认当前模型能不能看图，并登记这次调用的进度。 */
  async function contextFor(exec) {
    const cwd = exec.agent ? await ctx.workingDirectory.ensure(exec.agent, exec.signal) : undefined
    const guard = createPathGuard({ allowedRoots: [...(cwd ? [cwd] : []), ...config.allowedRoots, attachmentsDir, ...outputRoots], deniedPaths: config.deniedPaths, cwd: cwd ?? home, home, configFile: shared.file })
    let images = true
    try {
      await host.assertAttach({ agent: exec.agent, signal: exec.signal }, 1)
    } catch {
      // 认不出调用模型、模型没声明图片输入、附件服务不在或 offlineOnly 时都不给图，降成只给文字；原因写在结果里。
      images = false
    }
    activeCalls++
    let released = false
    return {
      guard, guardWrite: target => guard.resolveWritable(target), images, scope: { agent: exec.agent, signal: exec.signal, cwd }, finish: result => finish(result, images),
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
  const reload = { pending: false, timer: undefined, restart: undefined,
    check() {
      if (!this.pending || activeCalls > 0 || jobs.busy()) return false
      this.pending = false
      clearInterval(this.timer)
      // 稍等一下再重新加载，让这次保存的响应先回到页面。
      this.restart = setTimeout(() => { fiber.restart().catch(error => ctx.logger.warn(`media-look：按新配置重新加载失败：${error.message}`)) }, 200)
      this.restart.unref()
      return true
    },
    request() {
      this.pending = true
      if (this.check()) return 'now'
      clearInterval(this.timer)
      this.timer = setInterval(() => this.check(), 2000)
      this.timer.unref()
      return 'after_jobs'
    },
  }
  ctx.effect(() => () => { clearInterval(reload.timer); clearTimeout(reload.restart) })

  const settings = createSettings({
    home,
    env: process.env,
    Schema,
    cordis: raw ?? {},
    readCloud: current => dshModels.readCloud(current),
    writeDshKeys: ops => dshModels.writeDshKeys(ops),
  })
  /** 网络探测用的地址：当前云端转写提供方的 API 地址；跟随 DSH「模型」页时用模型页里的地址。 */
  const onlineURL = current => {
    const fallback = current.asr[current.router.cloudAsr].baseURL
    return current.dsh.keySource === 'file' ? fallback : dshModels.resolveBaseURL(current.router.cloudAsr, fallback)
  }
  /** 配置页「视频下载的 Cookie」：副本文件看在不在；浏览器按顺序检查每一个是否登录了允许下载的网站，只看 Cookie 的域名、名称和到期时间，不读取钥匙串。 */
  async function downloadCookies(download, exists) {
    if (download.cookiesFile) return { kind: 'file', file: download.cookiesFile, exists: await exists(download.cookiesFile) }
    const sources = cookieSources(download.cookiesFromBrowser, process.platform)
    if (!sources.length) return { kind: 'none' }
    if (sources[0].browser === 'yt-dlp') return { kind: 'yt-dlp', value: sources[0].value }
    const { checks, chosen } = await io.temp(workDir => detectCookieSource({ sources, hosts: download.allowedHosts, workDir, all: true }))
    return { kind: 'browser', chosen: checks.indexOf(chosen), checks: checks.map(check => ({ label: check.label, state: check.state })) }
  }
  /** 配置页上的运行状态：电源和网络、用量、本机引擎（各自是否可用）、PaddleOCR-VL 模型目录里是哪一版、版面引擎空闲多少秒后释放、cookie 副本在不在、下载用哪个浏览器的 Cookie。除了按哈希认版本时读的 PaddleOCR-VL 的 config.json 和浏览器 Cookie 的名称与到期时间，只看文件在不在，不读内容。 */
  async function status() {
    const current = await settings.resolved()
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
    const ocr = await docs.ocrStatus()
    const local = await Promise.all(asrEngines.filter(engine => engine.installed).map(async engine => [engine.id, await engine.installed()]))
    return {
      home, dataDir: config.dataDir, platform: process.platform,
      environment: { power: await environment.power(), online: current.offlineOnly ? null : await environment.online(await onlineURL(current)) },
      usage: { days, archive: archiveCount },
      engines: { ...Object.fromEntries(local), paddle: ocr.paddle.ok, 'paddle-vl': ocr['paddle-vl'].ok, lighton: ocr.lighton.ok },
      paddleVlModel: ocr['paddle-vl'].model ?? null,
      layoutIdleSeconds: config.ocr.layout.idleSeconds,
      cookies: await Promise.all(current.web.cookies.map(async cookie => ({ hosts: cookie.hosts, file: cookie.file, exists: await exists(cookie.file) }))),
      download: await downloadCookies(current.download, exists),
      ego: current.web.ego.sites,
      sources: { file: sources.file, count: await sources.count() },
    }
  }
  ctx.inject(['connection'], scope => registerRoutes(scope.connection, {
    settings, status, progress, logger: ctx.logger,
    openFile: async which => {
      const file = which === 'sources' ? sources.file : shared.file
      if (!await stat(file).then(info => info.isFile(), () => false)) throw new LookError('not_found', which === 'sources' ? '尚未下载过视频，清单文件尚未创建' : '配置文件尚不存在')
      await openDefaultFile(file)
    },
    saved: request => {
      const hasKeys = req => Boolean(Object.keys(req?.set ?? {}).some(name => String(req.set[name]).trim()) || req?.unset?.length)
      return {
        dsh: Object.keys(request.changes ?? {}).length ? reload.request() : 'none',
        keys: hasKeys(request.keys),
        ...(hasKeys(request.dshKeys) ? { dshKeys: true } : {}),
      }
    },
  }))

  /** sharp 输出的图存成 DSH 附件，结果里只留附件引用，可以原样写进会话。 */
  async function finish(result, images) {
    const raw = result.images.filter(image => image.data)
    const attachments = ctx.get('attachments')
    const refs = images && raw.length && attachments ? await attachments.saveImages(raw.map(image => ({ data: new Uint8Array(image.data), mediaType: image.mimeType, name: image.mimeType === 'image/png' ? 'media-look.png' : 'media-look.jpg' }))) : []
    let next = 0
    const kept = []
    for (const { label, anchor, width, height, mimeType, attachment, data } of result.images) {
      const ref = data ? refs[next++] : attachment
      if (ref) kept.push({ label, anchor, width, height, mimeType, attachment: ref })
    }
    const dropped = result.images.length - kept.length
    return { ...result, images: kept, lines: dropped ? [...result.lines, `当前会话模型不支持图片输入，${dropped} 张图未提供给模型；不要描述未提供的画面`] : result.lines }
  }

  // 到期清理在后台进行，工具不等它；单步失败（缓存被其他进程占用、下载登记损坏）只记警告，本地媒体照常能看。
  ctx.effect(() => {
    const warn = message => ctx.logger.warn(`media-look：${message}`)
    const maintenance = startMaintenance([
      { label: '下载视频清理', work: async () => { if ((await downloads.cleanup()).warnings.length) warn('部分到期视频未能清理，请检查下载目录') } },
      { label: '缓存回收', work: () => cache.prune() },
      { label: '临时目录清理', work: () => io.sweepTemp() },
      { label: '过期文档和浏览器临时目录清理', work: () => temp.sweep(), startupOnly: true },
      { label: '屏幕截图清理', work: () => screenStore.cleanup() },
      { label: '解压条目清理', work: () => cleanupZipEntries(zipDir, { ttlMs: config.cache.mediaFileTtlHours * 3600000 }) },
    ], { intervalMs: config.download.cleanupIntervalSeconds * 1000, warn: message => warn('到期清理时' + message) })
    return async () => { await Promise.allSettled([maintenance.stop(), service.dispose()]) }
  })
  ctx.effect(() => ctx.provide('mediaLens', service))
  registerTools(ctx, { service: look, config, contextFor })
  registerGuide(ctx)
}
