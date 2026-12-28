/** look 的服务：按类型分派。图片走 image.js；视频和音频走 av.js（经 MediaLens）；允许下载的视频网站链接先下载再看；
 * 网页走 web；屏幕和窗口走 screen.js；文件夹和 ZIP 压缩包走 folder.js；其他类型说明在哪个阶段支持。 */
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { SOCIAL_RISK } from '../config.js'
import { formatAnchor, parseAnchor } from './anchor.js'
import { platformError } from './capabilities.js'
import { LookError } from './errors.js'
import { withDocSource } from './doc/source.js'
import { createFolderViews, DOCUMENTS, MEDIA_EXTENSIONS, RASTER_EXTENSIONS, UNFINISHED_ARCHIVES, zipEntriesDir } from './folder.js'
import { loadImage, overview, region } from './image.js'
import { fileVersion } from './paths.js'
import { parseScreenTarget } from './screen.js'
import { checkUrl } from './web/address.js'
import { RUNG_LABELS, stepsOf } from './web/sites.js'
import { planSocial, publicNoteUrl } from './web/social-sites.js'
import { PENDING_TITLE } from './tool-text.js'

const MB = 1024 * 1024
/** 微博、小红书的风险声明：给模型的一行和卡片的一条，原文照 SOCIAL_RISK。 */
const RISK_LINE = `风险声明（请告知用户）：${SOCIAL_RISK}`, RISK_NOTE = `风险声明：${SOCIAL_RISK}`
const STAGES = { transcribe: progress => `转写 ${progress.done}/${progress.total} 段`, frames: () => '抽帧中', grids: progress => `拼接宫格 ${progress.done + 1}/${progress.total}`, download: () => '下载中', web: progress => RUNG_LABELS[progress.rung] ?? '读取网页', ocr: progress => `识别文字 ${progress.done}/${progress.total} 页` }
const SCREEN_FIRST = '先用 look 截取屏幕或窗口，再对结果中的截图路径调用 look_zoom 或 look_find。'
const unfinishedArchive = name => new LookError('not_yet', `暂不支持 ${name} 的压缩格式；目前仅支持 .zip。`)

/** 建服务。waitMs 由入口决定：MCP 是 mcp.waitSeconds，DSH 等到快超时。testDelayMs 只给验收测试用：任务开始前先等这么久，好测「进行中」。
 * 四个方法的第二个参数是这次调用的上下文：guard、guardWrite 覆盖建服务时给的（DSH 每次按会话工作区建）；images 为 false 时不给图（当前模型不能看图）；scope 交给 MediaLens（DSH 的 agent、取消信号）；
 * watch 拿到一个读进度的函数（DSH 卡片轮询用），同一个任务被几次调用接上时，每次调用读到的都是这个任务的进度。
 * @param {{config:object,guard?:{resolve:Function,resolveEntry:Function,resolveWritable:Function,denyFilter:Function},sharp:Function,run:Function,probe?:Function,jobs:{run:Function},tmpDir:string,zipDir?:string,waitMs:number,av:object,web?:object,screen?:object,docs?:object,guardWrite?:(target:string)=>Promise<string>,testDelayMs?:number,now?:()=>number}} options 配置和注入的依赖；av 是 createAv 的结果，screen 是 createScreen 的结果，probe 读音视频时长（lib/probe.js 的 probeMedia）；zipDir 放解压出的 ZIP 条目，入口传缓存目录下的 zipEntriesDir，插件重启后路径仍然有效，不传时放在 tmpDir 下、只在本进程内有效。
 * @returns {{look:Function,zoom:Function,find:Function,fetch:Function}} 四个工具的实现，都返回 LookResult；和微博、小红书有关的结果（网页层标的 socialRisk）在每个会话第一次交出时带上风险声明。
 */
export function createLookService({ config, guard, sharp, loadSharp, run, probe, jobs, tmpDir, zipDir = zipEntriesDir(tmpDir), waitMs, av, web, screen, docs, guardWrite, testDelayMs = 0, now = Date.now, platform = process.platform }) {
  const options = { sharp, loadSharp, run, tmpDir, image: config.look.image, platform }
  const imageLimit = config.look.image.maxInputMB * MB
  const agentKeys = new WeakMap()
  let nextAgentKey = 0
  /** 已经交出过风险声明的会话：DSH 入口按会话（scope.agent.id），MCP 入口没有会话，按服务进程算一次。 */
  const told = new Set()

  /** 交出结果之前加上微博、小红书的风险声明：social 为真（结果或报错带 socialRisk，或者「进行中」的任务会改用微博、小红书读取）、本会话还没交出过声明时加。
   * 只有交出完成的结果或报错时（settle）才记成已给，「进行中」时每次都给；调用已取消时不给，也不记成已给。
   * @returns {object} 结果；加了声明时给模型的说明多一行（报错接在原因后面，其余放在开头），卡片的 notes 多一条。
   */
  function withNotice(result, social, context, { settle, after = false }) {
    const session = context.scope?.agent?.id ?? ''
    if (!social || told.has(session) || context.scope?.signal?.aborted) return result
    if (settle) told.add(session)
    const notes = result.ui?.notes ?? []
    return { ...result, lines: after ? [...result.lines, RISK_LINE] : [RISK_LINE, ...result.lines], ui: { ...(result.ui ?? {}), notes: after ? [...notes, RISK_NOTE] : [RISK_NOTE, ...notes] } }
  }

  async function imageVersion(file) {
    const info = await lstat(file.realPath)
    if (!info.isFile() || info.nlink !== 1 || info.size !== file.size || info.mtimeMs !== file.mtimeMs)
      throw new LookError('denied', '图片在读取期间发生了变化，或存在硬链接。请保存独立副本后重试。')
    return JSON.stringify([file.realPath, info.dev, info.ino, info.ctimeMs, info.size, info.mtimeMs])
  }

  function imageBytes(opened, signal) {
    return withDocSource(opened.file, {tmpDir, maxBytes:imageLimit, signal, timeoutMs:config.process.timeoutSeconds*1000}, async snapshot => {
      if (await imageVersion(opened.file) !== opened.key) throw new LookError('denied', '图片在读取期间已被替换。')
      return loadImage(snapshot, {...options, tmpDir:snapshot.tmpDir, run:(cmd,args)=>run(cmd,args,{signal})})
    })
  }

  /** 扩展名不认识的文件：ffprobe 读出音频，或读出有时长、不是单张图片的画面，就按音视频看。 */
  async function probedAv(file, signal) {
    signal?.throwIfAborted()
    if (!probe) return false
    let info
    // ffprobe 读不出音视频流（不是音视频，或文件损坏）时按图片继续，读图那一步会报具体原因。
    try { info = await probe(file.realPath, { run, config, signal }) }
    catch { signal?.throwIfAborted(); return false }
    signal?.throwIfAborted()
    return info.hasAudio || (info.hasVideo && !/image2|_pipe$/.test(info.container ?? '') && (info.durationSec ?? 0) > 0)
  }

  /** 按扩展名分类一个已通过路径检查的普通文件；扩展名不认识的先用 ffprobe 看是不是音视频，剩下的按图片处理。 */
  async function classify(file, signal) {
    if (/\.zip$/i.test(file.realPath)) return { kind: 'archive', file, key: JSON.stringify([[file.realPath, file.mtimeMs, file.size].join('|'), file.version]) }
    if (UNFINISHED_ARCHIVES.test(file.realPath)) throw unfinishedArchive(basename(file.realPath))
    const ext = extname(file.realPath).slice(1).toLowerCase()
    const key = [file.realPath, file.mtimeMs, file.size].join('|')
    if (DOCUMENTS.has(ext)) return {kind:'doc',file,key:JSON.stringify([key,file.version])}
    if (MEDIA_EXTENSIONS.includes(ext)) return { kind: 'av', file, key: JSON.stringify([key, file.version]) }
    const raster = RASTER_EXTENSIONS.has(ext)
    if (!raster && await probedAv(file, signal)) return { kind: 'av', file, key: JSON.stringify([key, file.version]) }
    if (file.size > imageLimit) throw raster
      ? new LookError('too_large', `图片大小为 ${size(file.size)}，超过上限 ${config.look.image.maxInputMB} MB（配置项 look.image.maxInputMB）`)
      : new LookError('unsupported', `无法识别 ${basename(file.realPath)} 的类型（${size(file.size)}）：扩展名不是已知的图片、文档或音视频，ffprobe 未检测到音频或视频流`)
    return { kind: 'image', file, key:await imageVersion(file) }
  }

  async function open(target, context) {
    const text = target.trim()
    if (/^https?:\/\//i.test(text)) {
      const url = checkUrl(text, config.web), host = url.hostname
      if (!config.download.allowedHosts.includes(host)) {
        if (!web) throw new LookError('bad_config', '网页服务未配置')
        return { kind: 'web', url: url.href, key: url.href }
      }
      return { kind: 'url', url: text, key: text }
    }
    const spec = parseScreenTarget(text)
    if (spec) {
      if (platform !== 'darwin') throw platformError(platform, 'screen')
      if (!screen) throw new LookError('bad_config', '屏幕和窗口服务未配置')
      return { kind: 'screen', spec, key: JSON.stringify(['screen', text]) }
    }
    // 网址和屏幕指令可去掉输入空白，本地文件名的首尾空格必须保留。
    const paths = context.guard ?? guard
    const file = await paths.resolveEntry(target, entry => folderViews.verifyZipEntry(entry, paths, context.scope?.signal))
    if (file.directory) return { kind: 'folder', file, key: JSON.stringify([file.realPath, file.mtimeMs]) }
    return classify(file, context.scope?.signal)
  }

  /** 文件夹和压缩包的条目过滤用：给一次调用的上下文补上 deniedPaths 检查。 */
  const folderContext = context => { const paths = context.guard ?? guard; return { ...context, guard: paths, denyFilter: previous => paths.denyFilter(previous) } }

  /** 文件夹的第 N 项和解压出的条目走这里：路径已随目录一起通过检查，直接分类并执行 look。 */
  async function dispatchLook(path, args, context, scope) {
    const info = await lstat(path)
    if (!info.isFile()) throw new LookError('not_found', `未找到文件：${path}`)
    const opened = await classify({ path, realPath: path, size: info.size, mtimeMs: info.mtimeMs, version: fileVersion(info) }, scope.signal)
    return runLook(opened, args, context, scope)
  }

  const folderViews = createFolderViews({ config, sharp, loadSharp, run, probe, zipDir, dispatch: dispatchLook, platform })

  async function runLook(opened, args, context, scope) {
    const images = context.images !== false
    const { target, about, dryRun, language, engine, assist } = args
    // 当前模型看不了图时，图片交给文档模块自动做版面解析。
    if (opened.kind === 'doc' || (opened.kind === 'image' && (assist || !images) && !dryRun)) return docs.look(opened.file, { target, about, dryRun, language, images, assist }, scope)
    if (opened.kind === 'web') return web.look(opened.url, { target, about, dryRun, images }, scope)
    if (opened.kind === 'screen') return screen.look(opened.spec, { images, dryRun, signal: scope.signal })
    if (opened.kind === 'folder') return folderViews.lookFolder(opened.file, folderContext(context), scope)
    if (opened.kind === 'archive') return folderViews.lookZip(opened.file, folderContext(context), scope)
    if (opened.kind === 'image') return lookImage(opened, target, { about, dryRun, images }, scope.signal)
    if (opened.kind === 'av') return av.look(opened.file, { target, about, language, engine, dryRun, images }, scope)
    if (dryRun) return av.planDownload(opened.url, { target, images }, scope)
    const fetched = await av.fetch(opened.url, { target, reuse: true, images }, scope)
    const looked = await av.look(fetched.file, { target, about, language, engine, images }, scope)
    return { ...looked, lines: [...fetched.lines, ...looked.lines], material: [...fetched.material, ...looked.material] }
  }

  async function runZoom(opened, anchor, args, context, scope) {
    const images = context.images !== false
    const { target, language, engine, assist } = args
    if (opened.kind === 'doc' || (opened.kind === 'image' && (assist || !images || anchor.kind === 'image'))) return docs.zoom(opened.file, anchor, { target, language, images, assist }, scope)
    if (opened.kind === 'web') return web.zoom(opened.url, anchor, { target, images }, scope)
    if (opened.kind === 'screen') throw new LookError('not_yet', SCREEN_FIRST)
    if (opened.kind === 'folder' || opened.kind === 'archive') {
      if (anchor.kind !== 'item') throw new LookError('bad_anchor', '文件夹和压缩包的位置用 item3（清单中的第 3 项）。')
      return opened.kind === 'folder'
        ? folderViews.zoomFolderItem(opened.file, anchor.index, args, folderContext(context), scope)
        : folderViews.zoomZipItem(opened.file, anchor.index, args, folderContext(context), scope)
    }
    if (opened.kind === 'image') {
      if (!images) throw new LookError('unsupported', '当前会话模型不支持图片输入，无法放大图片；切换到支持图片输入的模型后重试')
      return zoomImage(opened, target, anchor, scope.signal)
    }
    if (opened.kind === 'av') return av.zoom(opened.file, anchor, { target, language, engine, images }, scope)
    if (opened.kind === 'url') return av.zoom(await av.cachedFile(opened.url, scope), anchor, { target, language, engine, images }, scope)
    throw new LookError('not_yet', '该目标暂不支持 look_zoom。')
  }

  async function runFind(opened, args, context, scope) {
    const { target, query, language, engine } = args
    if (opened.kind === 'doc') return docs.find(opened.file,query,{target,language,images:context.images!==false},scope)
    if (opened.kind === 'web') return web.find(opened.url, query, { target }, scope)
    if (opened.kind === 'screen') throw new LookError('not_yet', SCREEN_FIRST)
    if (opened.kind === 'folder') return folderViews.findFolder(opened.file, query, folderContext(context), scope)
    if (opened.kind === 'archive') return folderViews.findZip(opened.file, query, scope)
    if (opened.kind === 'av') return av.find(opened.file, query, { target, language, engine }, scope)
    if (opened.kind === 'image') return docs.imageFind(opened.file,query,{target,language,images:context.images!==false},scope)
    if (opened.kind === 'url') return av.find(await av.cachedFile(opened.url, scope), query, { target, language, engine }, scope)
    throw new LookError('not_yet', '该目标暂不支持 look_find。')
  }

  async function runFetch(opened, args, context, scope) {
    const { target, saveTo, focus } = args
    if (opened.kind === 'doc') return docs.fetch(opened.file,{target,saveTo,guardWrite:context.guardWrite??guardWrite},scope)
    if (opened.kind === 'screen') throw new LookError('not_yet', '屏幕和窗口不支持 look_fetch；look 的结果中已给出截图的缓存路径。')
    if (opened.kind === 'folder' || opened.kind === 'archive') throw new LookError('not_yet', '文件夹和压缩包不支持导出；对其中的文档调用 look_fetch。')
    if (opened.kind === 'web') return web.fetch(opened.url, { target, saveTo, guardWrite: context.guardWrite ?? guardWrite }, scope)
    if (opened.kind !== 'url') throw new LookError('not_yet', 'look_fetch 不支持本机的图片、视频和音频，请直接用 look 查看。')
    scope.progress({ stage: 'download' })
    const { file: _file, ...result } = await av.fetch(opened.url, { target, saveTo, focus, guardWrite: context.guardWrite ?? guardWrite }, scope)
    return result
  }

  async function guarded(target, op, args, context, work) {
    const startedAt = now()
    try {
      const opened = await open(target, context)
      // 「进行中」时还没有结果，按网址判断：会改用微博、小红书读取的任务先给风险声明。
      const social = opened.kind === 'web' && Boolean(planSocial(config, new URL(opened.url))?.take)
      const planned = op === 'fetch' && args.saveTo !== undefined ? { ...args, saveTo: await (context.guardWrite ?? guardWrite)(args.saveTo) } : args
      const agent = context.scope?.agent
      if (agent && !agentKeys.has(agent)) agentKeys.set(agent, ++nextAgentKey)
      const key = createHash('sha256').update(JSON.stringify([opened.key, op, planned, context.images === false ? 'text' : 'images', agent ? agentKeys.get(agent) : null, context.scope?.cwd ?? null])).digest('hex')
      context.watch?.(() => jobs.peek(key))
      // 下载完成后，原链接可能已有其他格式的下载，或文件已被替换、清理。
      const validateResult = opened.kind === 'url' && op === 'fetch' ? async result => {
        const file = result.ui?.files?.find(file => file.cached)
        if (!file || file.role !== (args.focus === 'audio' ? 'audio' : 'video')) return false
        return (await av.findCached(opened.url, context.scope))?.realPath === file.path
      } : undefined
      const outcome = await jobs.run(key, async (report, signal) => {
        if (testDelayMs) await sleep(testDelayMs)
        return work(opened, { ...context.scope, signal, progress: report }, planned)
      }, { waitMs, signal: context.scope?.signal, validateResult, retainResult: opened.kind !== 'av' && opened.kind !== 'web' && opened.kind !== 'doc' && opened.kind !== 'screen' && opened.kind !== 'folder' && opened.kind !== 'archive' && !(opened.kind === 'url' && op !== 'fetch') && !(opened.kind === 'image' && (op === 'find' || args.assist || context.images === false || (op === 'zoom' && args.at.startsWith('img')))) })
      if (outcome.state === 'failed') throw outcome.error
      if (outcome.state === 'pending') return withNotice(pending(target, op, outcome, now() - startedAt), social, context, { settle: false })
      const { socialRisk, ...value } = outcome.value
      return withNotice({ ...value, elapsedMs: now() - startedAt }, socialRisk, context, { settle: true })
    } catch (error) {
      if (context.scope?.signal?.aborted && error === context.scope.signal.reason) {
        return failure(new LookError('cancelled', error?.message ?? '已取消。'), now() - startedAt)
      }
      return withNotice(failure(error, now() - startedAt), error?.socialRisk, context, { settle: true, after: true })
    }
  }

  async function lookImage(opened, target, { about, dryRun, images }, signal) {
    const {file} = opened
    const loaded = await imageBytes(opened, signal)
    const title = header(loaded.meta, file)
    const material = [`文件名：${basename(file.realPath)}`]
    if (!images) return { kind: 'probe', title, lines: ['当前会话模型不支持图片输入，只返回了尺寸和格式；切换到支持图片输入的模型后再调用 look。'], material, images: [], next: [] }
    if (dryRun) return { kind: 'probe', title, lines: ['仅探测，未返回图片。'], material, images: [], next: [`look(target=${JSON.stringify(target)}) 查看图片`] }
    const result = await overview(loaded, { ...options, budget: config.look.budget })
    const lines = [...result.notes]
    if (about) lines.push('查看图片时 about 不适用：直接返回全图；查看细节请用 look_zoom。')
    const rest = result.tiles.slice(result.images.length - 1)
    const next = rest.length
      ? [...rest.slice(0, 6).map(at => `look_zoom(target=${JSON.stringify(target)}, at='${at}')`), ...(rest.length > 6 ? [`……还有 ${rest.length - 6} 段，位置规律同上`] : [])]
      : [`查看细节：look_zoom(target=${JSON.stringify(target)}, at='@0.5,0,0.5,0.5') 放大右上四分之一，坐标为 0 到 1 的 x、y、宽、高`]
    if (rest.length) lines.push(`其余分段：${rest.join('、')}`)
    return { kind: 'image', title, lines, material, images: result.images, next }
  }

  async function zoomImage(opened, target, anchor, signal) {
    const {file} = opened
    if (anchor.kind !== 'whole') throw new LookError('bad_anchor', `图片的位置用 @x,y,w,h；${formatAnchor(anchor)} 用于视频、PDF 等`)
    const loaded = await imageBytes(opened, signal)
    const image = await region(loaded, anchor.region, options)
    return {
      kind: 'image', title: header(loaded.meta, file), detail: 'original',
      lines: [`放大区域为 ${image.anchor}（原图约 ${Math.round(anchor.region.w * loaded.meta.width)}×${Math.round(anchor.region.h * loaded.meta.height)} 像素）`],
      material: [`文件名：${basename(file.realPath)}`], images: [image],
      next: [`改用其他区域调用 look_zoom；查看全图用 look(target=${JSON.stringify(target)})`],
    }
  }

  return {
    look({ target, about, dryRun = false, language, engine, assist }, context = {}) {
      return guarded(target, 'look', { target, about, dryRun, language, engine, assist }, context, (opened, scope, planned) => runLook(opened, planned, context, scope))
    },
    zoom({ target, at, language, engine, assist }, context = {}) {
      let anchor
      try {
        anchor = parseAnchor(at)
      } catch (error) {
        return Promise.resolve(failure(error, 0))
      }
      const planned = { target, at: formatAnchor(anchor), region: anchor.region, language, engine, assist }
      return guarded(target, 'zoom', planned, context, (opened, scope) => runZoom(opened, anchor, planned, context, scope))
    },
    find({ target, query, language, engine }, context = {}) {
      return guarded(target, 'find', { target, query, language, engine }, context, (opened, scope) => runFind(opened, { target, query, language, engine }, context, scope))
    },
    fetch({ target, saveTo, focus }, context = {}) {
      return guarded(target, 'fetch', { target, saveTo, focus }, context, (opened, scope, planned) => runFetch(opened, planned, context, scope))
    },
  }
}

function header(meta, file) {
  return `【图片】${meta.width}×${meta.height}｜${meta.format}${meta.converted ? '（经 sips 转换）' : ''}｜${size(file.size)}`
}

function pending(target, op, outcome, callMs) {
  const tool = op === 'look' ? 'look' : `look_${op}`
  const stage = outcome.progress && STAGES[outcome.progress.stage]?.(outcome.progress)
  return {
    kind: 'pending', title: PENDING_TITLE,
    lines: [`已处理 ${Math.round(outcome.elapsedMs / 1000)} 秒${stage ? `（${stage}）` : ''}，尚未完成，任务在后台继续。`, `稍后用相同参数再次调用 ${tool} 以获取结果。`],
    images: [], next: [publicNoteUrl(target) === target ? `再次调用 ${tool}(target=${JSON.stringify(target)}, …相同参数)` : `请用原链接和相同参数再次调用 ${tool}。`], elapsedMs: callMs,
    ...(outcome.progress ? { ui: { progress: outcome.progress } } : {}),
  }
}

function failure(error, elapsedMs) {
  if (!(error instanceof LookError)) error = new LookError('unsupported', `处理失败：${error.message}`)
  const ui = { ...(error.attempts ? { steps: stepsOf(error.attempts) } : {}), ...(error.screen ? { screen: true } : {}), ...(error.permission ? { permission: error.permission } : {}) }
  return { kind: 'error', code: error.code, title: '【查看失败】', lines: [error.message], images: [], next: [], elapsedMs, ...(Object.keys(ui).length ? { ui } : {}) }
}

function size(bytes) {
  return bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}
