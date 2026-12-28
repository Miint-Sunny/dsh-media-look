/** mediaLens 能力服务。工具和其他插件共用缓存、清单及时间轴。 */
import { cacheKey } from './cache.js'
import { planChunks, offsetTranscript } from './audio.js'
import { budgetText, exportTimeline, overviewExcerpt } from './timeline.js'
import { locate as findWindows } from './locate.js'
import { planMedia } from './plan.js'
import { runAsrChain, speechWarnings } from './asr/index.js'
import { limiter, mapWithin } from './process.js'
import { SharedAudio } from './shared-audio.js'
import { speakerOverlap, splitLead } from './speakers.js'
import { upsertFrames, VisualPipeline } from './vision/pipeline.js'
import { dirname, isAbsolute, resolve } from 'node:path'
import { asrCacheSpec, languageKey } from './config.js'
import { clipRanges, failureWarnings, markRetriedGaps, mergeTranscript, missingRanges, pendingRanges, transcriptComplete, wouldLoseSpeech } from './transcript.js'

/**
 * @typedef {object} MediaScope
 * @property {string} [cwd] 调用会话的工作区，不使用宿主进程 cwd 兜底。
 * @property {AbortSignal} [signal] 取消信号；取消后等待子进程与临时文件清理。
 * @property {object} [agent] DSH Agent，attach 依据其实际模型声明检查能力。
 * @property {object} [session] 不经过 Agent 调用时的可选会话引用。
 * @property {(record: object) => void} [record] 辅助请求记录（asr-dispatch、vision-dispatch），供调用方投影到自己的持久日志。
 * @property {string[]} [allowedRoots] 调用方额外允许的目录；media look 传入已经通过自己路径检查的文件所在目录。
 * @property {(event: {stage:string,done?:number,total?:number}) => void} [progress] 进度回调：转写按段报告 done/total，画面在抽帧和拼宫格时报告。
 */

const total = list => list.reduce((sum, item) => sum + item.estimatedCostYuan, 0)
const pendingSeconds = chunks => chunks.reduce((sum, c) => sum + (c.status === 'pending' ? c.end - c.start + (c.lead ?? 0) : 0), 0)
const SHARED_MEDIA = Symbol('shared-media')
/** 另一次调用正在转写同一份内容、而这次有画面可以先返回时，等待转写的毫秒数。 */
const PARTIAL_WAIT_MS = 3000

const sameLines = (a, b) => { const x = new Set(a), y = new Set(b); return x.size === y.size && [...x].every(line => y.has(line)) }

/** 把一次操作的改动并进最新的清单。操作期间清单可能已被其他调用改过，只写回这次改动的部分：
 * 新取的帧、增减的说明，以及这次写成的转写（同一份内容同时只有一次操作在转写）。 */
function mergeManifest(latest, { manifest, loadedWarnings, newFrames, transcribed }) {
  const removed = new Set(loadedWarnings.filter(line => !manifest.warnings.includes(line)))
  const added = manifest.warnings.filter(line => !loadedWarnings.includes(line))
  const merged = { ...latest, source: manifest.source, frames: upsertFrames([...latest.frames], newFrames),
    warnings: [...new Set([...latest.warnings.filter(line => !removed.has(line)), ...added])] }
  if (!transcribed) return merged
  const { retryRanges: _stale, ...rest } = merged
  return { ...rest, transcript: manifest.transcript, ...(manifest.retryRanges ? { retryRanges: manifest.retryRanges } : {}) }
}

/** 用本次调用实际提交的语音和视觉请求重算费用和目的地；方法自己给的数字以这里为准。 */
function withSpending(result, asr, vision) {
  const asrCost = total(asr), visionCost = total(vision)
  const uploadedAudioMinutes = asr.reduce((sum,e)=>sum+(e.audioMinutes ?? ((e.end-e.start)/60)),0)
  return { ...result, uploadedAudioMinutes, asrUploadDestinations:[...new Set(asr.map(e=>e.destination))], estimatedAsrCostYuan: asrCost, estimatedVisionCostYuan: visionCost, estimatedCostYuan: asrCost + visionCost, destinations: [...new Set([...(result.destinations ?? []), ...asr.map(e => e.destination), ...vision.map(e => e.destination)])] }
}

/** 调用失败时说明已经发出的请求花了多少、去了哪里；没有发出请求时为空字符串。 */
function spendingNote(asr = [], vision = []) {
  const part = (label, list) => list.length ? `本次${label}估算 ${total(list).toFixed(6)} 元，发送到：${[...new Set(list.map(e => e.destination))].join('、')}` : ''
  return [part('语音上传', asr), part('视觉请求', vision)].filter(Boolean).join('；')
}

/** 每个注册项由调用者持有的撤销函数管理。 */
export class MediaLens {
  asr = new Map()
  active = new Set()
  activeMedia = new Map()
  /** 正在转写的内容和进度；其他调用据此报告进度。 */
  transcribing = new Map()
  controller = new AbortController()
  /** 已登记的引擎是否标注说话人（引擎上的 speakers(config)）；执行计划据此算上分段之间重叠多转写的部分。 */
  speakerLabels = engine => Boolean(this.asr.get(engine)?.speakers?.(this.config.asr[engine]))
  constructor({ config, cache, io, host, downloads, speed, uploadBlock }) {
    Object.assign(this, { config, cache, io, downloads, speed, uploadBlock })
    this.visual = new VisualPipeline({ config, cache, io, host })
    this.shared = new SharedAudio({ cache, io })
  }
  /** @param {object} engine ASR 提供方。 @returns {Function} 撤销此登记；调用方通过 ctx.effect 持有。 */
  registerAsr(engine) { return this.register(this.asr, engine) }
  register(map, engine) {
    const id = engine.id
    if (map.has(id)) throw Error(`引擎重复注册：${id}`)
    map.set(id, engine)
    return () => { if (map.get(id) === engine) map.delete(id) }
  }
  /** 核对路径，做成私有快照，登记为活动媒体后交给 work；下载的视频在使用期间不会被到期清理。 */
  async openMedia(path, scope, work) {
    const absolute = isAbsolute(path) ? resolve(path) : scope.cwd ? resolve(scope.cwd, path) : path
    const owned = await this.downloads?.lookup(absolute)
    const roots = [...this.config.allowedRoots, ...(scope.allowedRoots ?? []), ...(owned ? [dirname(owned.path)] : [])]
    const run = () => this.io.withSource(path, { ...scope, allowedRoots: roots }, async source => {
      this.activeMedia.set(source.sha256, (this.activeMedia.get(source.sha256) ?? 0) + 1)
      try { return await work(source, owned) }
      finally {
        const remaining = this.activeMedia.get(source.sha256) - 1
        if (remaining) this.activeMedia.set(source.sha256, remaining); else this.activeMedia.delete(source.sha256)
      }
    })
    return owned ? this.downloads.use(owned, scope.signal, run) : run()
  }
  /** 登记为活动任务，dispose 会取消并等待它。 */
  async track(task) {
    this.active.add(task)
    try { return await task } finally { this.active.delete(task) }
  }
  scoped(args, scope) {
    if (!args || typeof args.path !== 'string') throw Error('必须提供媒体 path')
    const signal = scope.signal ? AbortSignal.any([scope.signal, this.controller.signal]) : this.controller.signal
    signal.throwIfAborted()
    return { ...scope, signal }
  }
  /** 在单次工具调用内复用同一个私有快照，避免 probe/overview/zoom/transcribe/locate 反复复制源文件。 */
  async withMediaSession(args, scope, work) {
    const base = this.scoped(args, scope)
    return this.track(this.openMedia(args.path, base, (source, owned) => work({ ...base, [SHARED_MEDIA]: { path: args.path, source, owned } })))
  }
  async withMedia(args, scope, action) {
    const metered = this.meter(this.scoped(args, scope)), shared = scope[SHARED_MEDIA]
    const run = (source, owned) => {
      metered.mediaHash = source.sha256
      return this.runAction(source, owned, metered, action)
    }
    try {
      return await (shared?.path === args.path ? run(shared.source, shared.owned) : this.track(this.openMedia(args.path, metered, run)))
    } catch (error) {
      const note = spendingNote(metered.asrExpenses, metered.visionExpenses)
      if (!note) throw error
      const failure = new Error(`${error.message}；${note}`, { cause: error })
      failure.name = error.name
      if (error.code !== undefined) failure.code = error.code
      throw failure
    }
  }
  /** 给一次调用记账：每个已提交的语音、视觉请求记一笔，并通过 record 投影给调用方。 */
  meter(scope) {
    const asrExpenses = [], visionExpenses = []
    return {
      ...scope, traceFiles: [], asrRouteNotes:[], asrExpenses, visionExpenses,
      accountAsr: entry => { asrExpenses.push(entry); scope.record?.({ type: 'asr-dispatch', data: entry }); scope.accountAsr?.(entry) },
      accountVision: entry => { visionExpenses.push(entry); scope.record?.({ type: 'vision-dispatch', data: entry }); scope.accountVision?.(entry) },
    }
  }
  /** 清单只在读改写的时候加锁（见 save），转写另用一把锁（见 withTranscriptLock），探测、抽帧和查找都不排队。 */
  async runAction(source, owned, scope, action) {
    scope.signal?.throwIfAborted()
    // version 2 起结果里带起始时间。
    const metadata = await this.cache.remember(cacheKey(source.sha256, 'probe', { version: 2 }), () => this.io.probe(source.localPath, scope.signal))
    const origin = { path: source.path, sha256: source.sha256, durationSec: metadata.durationSec, audioStream: metadata.audioStreams[0]?.index ?? null, ...(owned?.title ? { title: owned.title } : {}), ...(owned ? { url: owned.url } : {}) }
    // audioKey 是转写锁、静音记录和分段结果用的标识，默认是文件的哈希；音轨相同的几份下载在转写前换成同一个（见 lib/shared-audio.js）。
    const state = { source, metadata, origin, owned, audioKey: source.sha256, rejected: new Map(), key: cacheKey(source.sha256, 'manifest', { version: 1 }), scope }
    await this.loadManifest(state)
    await this.reuseTranscript(state)
    const value = await action(state)
    const result = scope.spending ? withSpending({...value,asrRouteNotes:scope.asrRouteNotes}, scope.asrExpenses, scope.visionExpenses) : value
    if (owned && scope.markViewed && result.processingComplete === true) {
      await this.downloads.markViewed(owned.path)
      if (metadata.hasAudio) await this.shared.register(state)
    }
    return scope.traceFiles.length ? { ...result, traceFiles: scope.traceFiles } : result
  }
  /** @returns {Promise<void>} 取消并等待本服务拥有的全部活动任务停稳。 */
  async dispose() { this.controller.abort(new Error('media look 插件已停止')); await Promise.allSettled([...this.active]) }
  /** @param {{url:string,focus?:'auto'|'speech'|'visual',dryRun?:boolean,reuse?:boolean}} args 下载请求。 @param {MediaScope} scope 调用上下文。 @returns {Promise<object>} 下载计划或插件拥有的文件与来源链接。 */
  async download(args, scope = {}) {
    if (!this.downloads) throw Error('下载能力尚未配置')
    const signal = scope.signal ? AbortSignal.any([scope.signal, this.controller.signal]) : this.controller.signal
    signal.throwIfAborted()
    const task = this.downloads.download(args, { ...scope, signal })
    this.active.add(task)
    try { return await task } finally { this.active.delete(task) }
  }
  /** 读出最新的清单，来源信息按这次的文件写。 */
  async loadManifest(state) {
    const manifest = await this.cache.get(state.key) ?? { version: 1, source: {}, frames: [], visual: [], warnings: [] }
    Object.assign(state, { manifest: { ...manifest, source: state.origin }, loadedWarnings: [...manifest.warnings], newFrames: [], transcribed: false })
  }
  /** 下载的文件还没有完整的转写时，沿用同一个视频另一份下载的转写（见 lib/shared-audio.js），写进这份文件的清单。 */
  async reuseTranscript(state) {
    const { source, metadata, owned, scope } = state, end = metadata.durationSec
    const complete = manifest => !missingRanges(manifest?.transcript, 0, end, 0).length
    if (!owned || !metadata.hasAudio || end == null || complete(state.manifest)) return
    const found = await this.shared.find(state, state.manifest.transcript)
    if (!found) return
    await this.io.withLock(source.sha256, scope.signal, async () => {
      const latest = await this.cache.get(state.key)
      // 等锁期间另一次调用可能已经写入完整的转写。
      if (complete(latest)) return
      const { retryRanges: _stale, ...rest } = latest ?? state.manifest
      await this.cache.put(state.key, { ...rest, source: state.origin, transcript: found.transcript, ...(found.retryRanges ? { retryRanges: found.retryRanges } : {}), warnings: [...new Set([...rest.warnings, ...found.warnings])] })
    })
    await this.loadManifest(state)
  }
  /** 把这次的改动写回清单并导出，返回导出文件的路径；上次写回之后没有新改动时不再写。
   * 这次的结果仍用自己读到或写成的转写，不换成别的调用刚写回的另一份。 */
  async save(state) {
    const { manifest, loadedWarnings, newFrames, transcribed } = state
    if (state.files && !newFrames.length && !transcribed && sameLines(manifest.warnings, loadedWarnings)) return state.files
    return state.files = await this.io.withLock(state.source.sha256, state.scope.signal, async () => {
      const latest = await this.cache.get(state.key)
      const stored = latest ? mergeManifest(latest, state) : state.manifest
      await this.cache.put(state.key, stored)
      state.manifest = { ...stored, ...(state.manifest.transcript ? { transcript: state.manifest.transcript } : {}) }
      Object.assign(state, { loadedWarnings: [...stored.warnings], newFrames: [], transcribed: false })
      return this.io.export(state.source.sha256, exportTimeline(stored))
    })
  }
  /** 结果正文：概览分别给画面和对白留预算；转写只节选请求窗口；放大只给本次的画面描述。费用由 withSpending 补上。 */
  report(state, files, options = {}) {
    const { manifest } = state, limit = this.config.maxTextChars
    // 另一个版本只供查看和按提示续读。导出和搜索始终使用已保存的清单。
    const alternate = state.alternatives?.[0]
    const windowTranscript = state.alternatives?.reduce((current, run) => mergeTranscript(current, run, manifest.source.durationSec, true), manifest.transcript)
    const transcript = windowTranscript ?? manifest.transcript
    const warnings = state.alternatives?.flatMap(run => [run.note, ...run.warnings]) ?? manifest.warnings
    let excerpt
    if (options.visual) excerpt = overviewExcerpt({ visual: options.visual }, limit)
    else if (options.overview) excerpt = overviewExcerpt({ ...manifest, transcript }, limit)
    else {
      const { window } = options
      const scoped = window && transcript ? { ...transcript, segments: transcript.segments.filter(s => s.end > window.start && s.start < window.end) } : transcript
      excerpt = budgetText(exportTimeline({ ...manifest, transcript: scoped, warnings, visual: [] }).markdown, limit)
    }
    return { source: manifest.source, manifest, ...(state.reusedTranscript ? { reusedTranscript: true } : {}), ...(state.transcribing ? { transcribing: state.transcribing } : {}), ...(alternate ? { windowTranscript, preview: { engine: alternate.engine, language: alternate.language } } : {}), excerpt, files, warnings: [...warnings, ...(state.replacementWarnings ?? [])], destinations: options.local ? ['本机'] : [] }
  }
  /** @param {{path:string,includeManifest?:boolean}} args 本地媒体路径，可附上计算转写覆盖时使用的清单。 @param {MediaScope} scope 授权工作区。 @returns {Promise<object>} 元信息、缓存状态与执行估计；不启动识别。 */
  async probe(args, scope = {}) {
    return this.withMedia(args, scope, async state => ({ metadata: state.metadata, source: state.manifest.source, ...(args.includeManifest ? { manifest: state.manifest } : {}), cached: { transcript: !!state.manifest.transcript, transcriptEngine:state.manifest.transcript?.engine,
      transcriptLanguage: state.manifest.transcript?.language,
      missing: state.metadata.durationSec == null ? [] : missingRanges(state.manifest.transcript, 0, state.metadata.durationSec, 0),
      frames: state.manifest.frames.length, visual: state.manifest.visual.length }, plans: Object.keys(this.config.asr).map(engine => planMedia(state.metadata, this.config, { detail: 'text', engine, speakersOf: this.speakerLabels })) }))
  }
  cloudAsrBlocked(id) {
    if (this.config.router.runLocation !== 'local') return false
    const engine = this.asr.get(id)
    return engine ? engine.location !== 'local' : Boolean(this.config.asr[id]?.baseURL)
  }
  resolveAsr(args) {
    const name = args.engine ?? this.config.languageDefaults[languageKey(args.language)] ?? this.config.defaultAsr
    const engine = this.asr.get(name)
    if (!engine) throw Error(`语音引擎尚未注册：${name}`)
    if (this.cloudAsrBlocked(name)) throw Error('语音转写已设置为只用本机，不能使用云端引擎。')
    if (this.config.offlineOnly && engine.location !== 'local') throw Error('已开启“仅本地处理”，不能使用云端语音引擎')
    return engine
  }
  /** 决定这次识别哪些时间段、用哪个引擎。
   * 默认沿用已有转写，只补缺失的部分。指定引擎或语言时逐段核对，强制转写时重做整个请求窗口。
   * prefer 按本次设置决定待转写区间的引擎，不影响已完成区间的复用。
   */
  planTranscript(state, args) {
    const { metadata, manifest } = state
    const start = args.start ?? 0, end = args.end ?? metadata.durationSec
    if (metadata.durationSec != null && end > metadata.durationSec) throw Error('结束时间超过媒体时长')
    if (![start, end].every(Number.isFinite) || start < 0 || end <= start) throw Error('分段时间无效；语音识别需要时长已知且大于 0 的媒体')
    const existing = manifest.transcript
    const requested = args.engine ?? (args.language ? this.config.languageDefaults[languageKey(args.language)] ?? this.config.defaultAsr : undefined)
    const reuse = !args.force && !!existing && (args.prefer || this.asr.has(existing.engine)) && (requested === undefined || requested === existing.engine || (!args.engine && args.language === existing.language))
    let choice = args.engine ?? args.prefer ?? (reuse ? existing.engine : undefined)
    if (!args.engine && this.cloudAsrBlocked(choice ?? requested ?? this.config.defaultAsr)) choice = 'moss'
    const language = args.language ?? existing?.language ?? 'auto'
    const engine = this.resolveAsr({ engine: choice, language })
    const window = { start, end }
    if (!existing || args.force) return { engine, language, window, ranges: [window] }
    // 旧清单按整份稿件记录语言。局部改用其他语言后，新分段单独记录语言。
    const checkEngine = args.engine || (args.language && !reuse)
    const chunks = existing.chunks.filter(c => c.status !== 'ok' || c.start >= end || c.end <= start ||
      ((!checkEngine || (c.engine ?? existing.engine) === engine.id) && (!args.language || (c.language ?? existing.language) === language)))
    const changed = chunks.length !== existing.chunks.length
    // 借用的转写等整段重新转写时再替换，只查看其中一段时直接使用。
    const retry = (manifest.retryRanges ?? []).filter(range => !range.borrowed || start <= range.start && end >= range.end)
    const gaps = [...(existing.gaps ?? []), ...(reuse ? retry : [])]
    const ranges = pendingRanges({ chunks, gaps }, start, end, changed ? 0 : undefined)
    return { engine, language, window, ranges }
  }
  planAsr(state, args) {
    // 自动选择只在本次允许的顺序内查找已注册的引擎。备用引擎缺失时，首选引擎仍可使用。
    if (args.prefer && !args.engine) {
      const [prefer,...fallback] = [args.prefer,...(args.fallback ?? this.config.fallback)].filter(id => this.asr.has(id))
      if (prefer) args = { ...args, prefer, fallback }
    }
    const plan = this.planTranscript(state, args)
    const engines = [plan.engine, ...(args.fallback ?? this.config.fallback).filter(id => id !== plan.engine.id && !this.cloudAsrBlocked(id)).map(id => {
      const fallback = this.asr.get(id)
      if (!fallback) throw Error(`备用引擎尚未注册：${id}`)
      return fallback
    })]
    return { plan, engines }
  }
  /** 估时和实际识别使用相同的切点、分段上限和说话人重叠规则。 */
  audioChunks(manifest, range, plan, engines, silence) {
    const { speakerOverlapSeconds, cutSearchSeconds } = this.config.audio
    const chunkSeconds = Math.min(...engines.map(e => this.config.asr[e.id].chunkSeconds))
    // 首选引擎标注说话人时，每段开头和上一段重叠 overlap 秒（见 lib/speakers.js）；分段按 chunkSeconds - overlap 切，送给引擎的音频不超过 chunkSeconds。
    const overlap = speakerOverlap(Boolean(plan.engine.speakers?.(this.config.asr[plan.engine.id])), chunkSeconds, speakerOverlapSeconds)
    // 起止时间和旧分段完全相同的沿用旧编号，其余接在所有旧编号之后，说话人编号 c<编号>:S01 在整份转写里不重名。
    const previous = manifest.transcript?.chunks ?? []
    const reused = new Map(previous.map(c => [`${c.start}-${c.end}`, c.index]))
    const base = previous.length ? Math.max(...previous.map(c => c.index)) + 1 : 0
    const planned = planChunks({ start: range.start, end: range.end, chunkSeconds: chunkSeconds - overlap, silence, searchSeconds: cutSearchSeconds }).map(c => ({ ...c, index: reused.get(`${c.start}-${c.end}`) ?? base + c.index }))
    const labelled = new Set((manifest.transcript?.segments ?? []).filter(s => s.speaker).map(s => s.chunk))
    // 重听已有对白时不把前一段音频一并发送。补齐失败分段仍可在请求范围内使用重叠音频。
    const replacing = previous.some(c => c.status === 'ok' && c.start < range.end && c.end > range.start)
    return planned.map((c, i) => {
      if (!overlap || c.status === 'silent' || (!i && replacing)) return c
      // 上一段是本次的有声分段，或是已有转写里紧挨着、带说话人编号的分段时才重叠。
      const before = i > 0 ? planned[i - 1] : previous.find(p => p.status === 'ok' && labelled.has(p.index) && Math.abs(p.end - c.start) < 1e-6)
      const lead = before && before.status !== 'silent' ? Math.min(overlap, c.start - Math.max(before.start, plan.window.start)) : 0
      return lead > 0 ? { ...c, lead } : c
    })
  }
  /** 按本机优先的方案估算待处理时长。只用已有的静音记录，不为估时另做检测。 */
  async pendingAudioSeconds(info, args) {
    if (!this.asr.has(args.prefer)) return
    const { plan, engines } = this.planAsr(info, args)
    if (!plan.ranges.length) return 0
    const { timestampToleranceSeconds, speakerOverlapSeconds, ...audioConfig } = this.config.audio
    const silence = await this.cache.get(cacheKey(info.source.sha256, 'silence', audioConfig))
    const chunks = plan.ranges.flatMap(range => this.audioChunks(info.manifest, range, plan, engines, silence))
    return pendingSeconds(chunks)
  }
  /** 同一份内容同时只转写一次：清单里的转写只由持有这把锁的调用修改，写回之后才放开。音轨相同的几份下载同时只转写一份。
   * 另一次调用正在转写时等它完成，期间转报它的进度；args.partialWhileBusy 为真时只等 PARTIAL_WAIT_MS，仍未完成就不转写，返回 undefined 并在 state.transcribing 里写明进度。 */
  async withTranscriptLock(state, args, work) {
    const { source: { sha256 }, audioKey, scope } = state, running = () => this.transcribing.get(audioKey)
    const waitMs = args.partialWhileBusy ? PARTIAL_WAIT_MS : this.config.cache.lockSeconds * 1000
    const locked = ([hash, ...rest], signal, run) => this.io.withLock(hash + '-transcript', signal, inner => rest.length ? locked(rest, inner ?? signal, run) : run(inner), { waitMs })
    let entered = false
    const relay = setInterval(() => { if (!entered && running()) scope.progress?.({ stage: 'transcribe', ...running() }) }, 1000)
    relay.unref?.()
    try {
      // 两把锁总是按同一个顺序取，几次调用不会互相等待。
      return await locked([...new Set([audioKey, sha256])].sort(), scope.signal, async signal => {
        entered = true
        state.scope = { ...scope, signal: signal ?? scope.signal }
        const progress = { done: 0, total: 0 }
        this.transcribing.set(audioKey, progress)
        try { return await work(progress) }
        finally { this.transcribing.delete(audioKey); state.scope = scope }
      })
    } catch (error) {
      if (entered || error.code !== 'MEDIA_LOCK_BUSY' || !args.partialWhileBusy) throw error
      state.transcribing = { ...running() }
    } finally { clearInterval(relay) }
  }
  /** 识别计划里的每个时间段并合并进清单。 @returns {Promise<{local:boolean,window?:object}>} 本机引擎是否实际运行过，以及请求窗口。 */
  async transcribeState(state, args = {}) {
    if (!state.metadata.hasAudio) { state.manifest.warnings.push('媒体没有音轨，未进行语音转写。'); return { local: false } }
    let { plan, engines } = this.planAsr(state, args), local = false
    if (plan.ranges.length && state.owned) state.audioKey = await this.shared.register(state)
    if (plan.ranges.length) await this.withTranscriptLock(state, args, async progress => {
      // 等锁期间另一次调用可能已经补齐，按最新的清单重新计划。
      await this.loadManifest(state)
      await this.reuseTranscript(state)
      ;({ plan, engines } = this.planAsr(state, args))
      for (const range of plan.ranges) if (await this.transcribeRange(state, range, plan, engines, args, progress)) local = true
      state.transcribed = plan.ranges.length > 0
      this.refreshFailures(state.manifest)
      if (state.transcribed) await this.save(state)
    })
    state.reusedTranscript = plan.ranges.length === 0
    this.refreshFailures(state.manifest)
    return { local, window: plan.window }
  }
  /** 失败分段的说明按清单里的转写重写。 */
  refreshFailures(manifest) {
    manifest.warnings = [...new Set([...manifest.warnings.filter(w => !w.startsWith('语音分段')), ...(manifest.transcript ? failureWarnings(manifest.transcript) : [])])]
  }
  async transcribeRange(state, range, plan, engines, args, progress) {
    const { source, metadata, manifest, scope } = state
    const { timestampToleranceSeconds: tolerance, speakerOverlapSeconds, ...audioConfig } = this.config.audio
    const { musicMinSeconds: _musicMin, musicCharsPerSecond: _musicDensity, ...audioSpec } = audioConfig
    const silence = await this.cache.remember(cacheKey(state.audioKey, 'silence', audioConfig), () => this.io.silence(source.localPath, metadata, scope.signal))
    const chunks = this.audioChunks(manifest, range, plan, engines, silence)
    const run = { engine: plan.engine.id, model: plan.engine.model ?? this.config.asr[plan.engine.id].model, language: plan.language, window: range, chunks, segments: [], leads: [], gaps: [], warnings: [] }
    // 每个引擎按自己的并发数排队：本机引擎一次一段，云端按 asr.<引擎>.concurrency。
    // 同时处理的段数跟着当前首选的引擎走；云端先提交一段，成功以后才同时提交几段，密钥或服务有问题时不多传音频。
    const working = new Set()
    const turns = new Map(engines.map(e => {
      const turn = limiter(e.location === 'local' ? 1 : this.config.asr[e.id].concurrency)
      return [e.id, work => turn(async () => { const value = await work(); working.add(e.id); return value })]
    }))
    const width = engine => engine?.location === 'cloud' && working.has(engine.id) ? this.config.asr[engine.id].concurrency : 1
    // 首选本机、可改用云端时，后段使用首个实际有声段的测量结果。
    const adaptive = this.speed && !args.engine && !this.config.offlineOnly && engines.find(e=>e.id===args.adaptiveCloud && e.location==='cloud')
    let calibrate = adaptive && plan.engine.location==='local', nextEngines = engines
    let local = false
    progress.total += chunks.length
    scope.progress?.({ stage: 'transcribe', ...progress })
    await mapWithin(chunks, () => width(nextEngines[0]), async chunk => {
      try {
        const current = nextEngines
        const ranLocal = await this.transcribeChunk(chunk, { state, plan, engines:current, args, run, tolerance, audioConfig, audioSpec, silence, turns })
        if (ranLocal) local=true
        if (!adaptive || chunk.status==='silent') return
        // 并发的几段可能同时未完成，只换一次。
        if (current[0]===adaptive && chunk.engine!==adaptive.id && nextEngines[0]===adaptive) {
          nextEngines=current.filter(e=>e!==adaptive)
          scope.asrRouteNotes.push('云端转写未完成，剩余音频优先使用本机备用引擎。')
        } else if (calibrate && chunk.engine===adaptive.id) {
          calibrate=false
          nextEngines=[adaptive,...engines.filter(e=>e!==adaptive)]
          scope.asrRouteNotes.push('本机未能转写有声段，剩余音频优先使用云端 '+adaptive.id+'。')
        } else if (calibrate && ranLocal) {
          calibrate=false
          const remaining=pendingSeconds(chunks)
          if (!remaining) return
          const estimate=await this.speed.estimate(chunk.engine,this.config.asr[chunk.engine].model,remaining/60)
          scope.asrRouteNotes.push(...estimate.notes)
          if (estimate.seconds>this.config.router.slowSeconds) {
            nextEngines=[adaptive,...engines.filter(e=>e!==adaptive)]
            scope.asrRouteNotes.push(`本机完成首个有声段后，剩余音频预计需 ${Math.ceil(estimate.seconds)} 秒，超过本机慢任务阈值，优先使用云端 ${adaptive.id}。`)
          }
        }
      }
      finally { progress.done += 1; scope.progress?.({ stage: 'transcribe', ...progress }) }
    })
    const blocked = this.uploadBlock?.()
    if (blocked) {
      if (!scope.asrRouteNotes.includes(blocked)) scope.asrRouteNotes.push(blocked)
      // 明确指定的云端引擎可能没有本机备用。未获许可时按本机引擎的分段长度重新规划。
      if (engines.every(e => e.location === 'cloud') && chunks.some(c => c.status === 'failed') && !chunks.some(c => c.status === 'ok')) {
        const preferred = this.asr.get(this.config.languageDefaults[languageKey(plan.language)] ?? this.config.defaultAsr)
        const fallback = preferred?.location === 'local' ? preferred : this.asr.get('moss')
        if (fallback?.location === 'local') return this.transcribeRange(state, range, {...plan,engine:fallback}, [fallback], args, progress)
      }
    }
    run.gaps = markRetriedGaps(run.gaps, manifest.transcript?.gaps ?? [])
    // 重识别未覆盖原有发言时不发布这一段，避免把已有底稿和字幕换成失败结果。
    const retry = clipRanges(manifest.retryRanges ?? [], range.start, range.end)
    // 借用的转写在有分段失败时保留，下次继续；各段都转写过后就换成自己的。
    const borrowed = (manifest.retryRanges ?? []).some(item => item.borrowed && item.start < range.end && item.end > range.start)
    const preserve = wouldLoseSpeech(manifest.transcript, run) && (!borrowed || run.chunks.some(c => c.status === 'failed'))
    if (preserve && borrowed) retry.push({ ...range, borrowed })
    else if (preserve && args.force && run.engine === manifest.transcript.engine) retry.push(range)
    if (retry.length) manifest.retryRanges = retry
    else delete manifest.retryRanges
    const merged = mergeTranscript(manifest.transcript, run, metadata.durationSec)
    if (merged === manifest.transcript && (!preserve || run.segments.some(s => s.text.trim()))) {
      state.alternatives ??= []
      run.note = `${range.start}–${range.end} 秒有两个版本。原句超出重听范围，底稿、字幕和搜索保留原稿。本次仅显示重新转写的文字。`
      state.alternatives.push(run)
      scope.asrRouteNotes.push(run.note, ...run.warnings)
      return local
    }
    if (preserve) {
      const ranges = run.gaps.map(g => `${g.start}–${g.end} 秒`).join('、')
      const reason = run.chunks.find(c => c.error)?.error ?? run.gaps[0].reason
      const note = `${run.engine} 重新转写未完成（${ranges}），已保留原稿。请检查引擎后重试。${reason ?? ''}`
      // 本次尝试的提示随结果返回，不写进已发布的稿件。
      state.replacementWarnings ??= []
      state.replacementWarnings.push(note)
      scope.asrRouteNotes.push(note)
      return local
    }
    manifest.transcript = merged
    manifest.warnings.push(...run.warnings, ...speechWarnings(run.segments, audioConfig))
    return local
  }
  /** 识别一个分段并把结果并进 run；返回本机引擎是否实际运行过。 */
  async transcribeChunk(chunk, { state, plan, engines, args, run, tolerance, audioConfig, audioSpec, silence, turns }) {
    const { source, manifest, scope } = state
    let local = false
    scope.signal?.throwIfAborted()
    if (chunk.status === 'silent') return false
    // 有重叠部分时转写的音频从 span.start 开始；引擎的时间、费用和缓存都按 span 算。
    const span = chunk.lead ? { ...chunk, start: chunk.start - chunk.lead } : chunk
    const params = { engines: engines.map(e => ({ id: e.id, model: e.model ?? null, config: asrCacheSpec(this.config.asr[e.id]) })), audio: audioSpec, language: plan.language, speakers: args.speakers ?? null, start: chunk.start, end: chunk.end, ...(chunk.lead ? { lead: chunk.lead } : {}) }
    const spent = []
    const account = entry => { spent.push(entry); scope.accountAsr?.(entry) }
    let produced = false
    try {
      const keys = [cacheKey(source.sha256, 'transcript-chunk', params)]
      // 下载的文件先用几份下载共用的分段结果，再用以前按文件存的。几份文件的时长可能相差零点几秒，共用的不记末段的结束时间。
      if (state.owned) keys.unshift(cacheKey(state.audioKey, 'transcript-chunk', { ...params, shared: true, end: chunk.end < state.metadata.durationSec ? chunk.end : null }))
      let raw
      if (!args.force) for (const key of keys) raw ??= await this.cache.get(key)
      if (raw === undefined || raw.gaps?.length || (args.engine && raw.engine !== args.engine)) {
        produced = true
        const recognize = audioPath => runAsrChain(engines, { audioPath, chunk: span, language: plan.language, speakers: args.speakers, signal: scope.signal, account }, { io: this.io, silence, config: this.config, speed: this.speed, turns, rejected: state.rejected })
        // 各引擎都拒绝了密钥时，不必取出这一段的音频。
        raw = engines.every(engine => state.rejected.has(engine.id)) ? await recognize() : await this.io.withAudio(source.localPath, { ...span, audioStream: manifest.source.audioStream }, recognize, scope.signal)
      }
      // 自带引擎在提交时记账；只报告 cost 的外部引擎在这里补记。
      if (produced && !spent.length && raw.cost?.estimatedYuan > 0) account({ engine: raw.engine, destination: raw.destination ?? raw.engine, estimatedCostYuan: raw.cost.estimatedYuan, audioMinutes: raw.cost.audioMinutes, start: span.start, end: chunk.end })
      const result = offsetTranscript(raw, span, tolerance)
      const { main, lead } = splitLead(result.segments, chunk)
      // 有声段只返回空白、上一段的重叠文字或被全部丢弃时，旧缓存也按空结果处理。
      if (!main.some(segment => segment.text.trim())) {
        result.gaps = [{ start: chunk.lead ?? 0, end: span.end - span.start, reason: '有声分段未返回识别文字' }]
      }
      if (result.gaps?.length) for (const key of keys) await this.cache.remove(key)
      else if (produced) await this.cache.put(keys[0], raw)
      run.segments.push(...main)
      run.leads.push(...lead)
      Object.assign(chunk, { status: 'ok', engine: result.engine, destination: result.destination ?? (result.location === 'local' ? '本机' : result.engine) })
      if (produced && result.location === 'local') local = true
      if (produced && result.engine !== engines[0].id) {
        const note = `${engines[0].id} 未成功，已改用 ${result.engine}（${chunk.destination}）${local ? '（本机转写耗电较多）' : ''}`
        if (!scope.asrRouteNotes.includes(note)) scope.asrRouteNotes.push(note)
      }
      if (result.warnings) run.warnings.push(...result.warnings)
      // 重叠部分里的缺失区间属于上一段，不记。
      if (result.gaps) run.gaps.push(...result.gaps.map(g => ({ ...g, start: Math.max(chunk.start, span.start + g.start), end: span.start + g.end })).filter(g => g.end > g.start))
    } catch (error) {
      if (!spent.length && error.estimatedCost?.estimatedYuan > 0) account({ engine: plan.engine.id, destination: error.destination ?? error.destinations?.[0] ?? plan.engine.id, estimatedCostYuan: error.estimatedCost.estimatedYuan, audioMinutes: error.estimatedCost.audioMinutes, start: span.start, end: chunk.end })
      scope.signal?.throwIfAborted()
      Object.assign(chunk, { status: 'failed', error: error.message })
      run.gaps.push({ start: chunk.start, end: chunk.end, reason: '识别失败，可重试此段' })
    }
    return local
  }
  /** @param {{path:string,engine?:string,language?:string,speakers?:number,start?:number,end?:number,force?:boolean,partialWhileBusy?:boolean}} args 识别请求；partialWhileBusy 见 withTranscriptLock。 @param {MediaScope} scope 调用上下文。 @returns {Promise<object>} 请求窗口的节选、唯一清单、导出路径、缺失区间和估价。 */
  async transcribe(args, scope = {}) {
    if (args?.engine) this.resolveAsr(args)
    return this.withMedia(args, { ...scope, markViewed: true, spending: true }, async state => {
      const asr = await this.transcribeState(state, args)
      const result = this.report(state, state.transcribing ? undefined : await this.save(state), { window: asr.window, local: asr.local })
      const complete = !state.metadata.hasAudio || transcriptComplete(result.windowTranscript ?? state.manifest.transcript, asr.window.start, asr.window.end)
      return { ...result, processingComplete: complete && !state.replacementWarnings && !state.transcribing }
    })
  }
  /** @param {{path:string,detail?:'text'|'brief'|'standard'|'dense',engine?:string,language?:string,prefer?:string,fallback?:string[],transcribe?:boolean,dryRun?:boolean,partialWhileBusy?:boolean}} args 概览请求；partialWhileBusy 见 withTranscriptLock。 @param {MediaScope} scope 调用上下文。 @returns {Promise<object>} 有界宫格和对白，或只读计划。 */
  async overview(args, scope = {}) {
    return this.withMedia(args, { ...scope, markViewed: !args.dryRun, spending: !args.dryRun }, async state => {
      const plan = planMedia(state.metadata, this.config, { ...args, speakersOf: this.speakerLabels })
      if (args.dryRun) return { source: state.manifest.source, plan }
      if (plan.frames) await this.visual.host.assertAttach(state.scope, plan.grids, 'overview')
      let asr = { local: false }
      // transcribe: false 由调用方决定这次不转写（例如用电池又没网），只做画面。
      if (args.transcribe !== false) {
        try { asr = await this.transcribeState(state, { engine: args.engine, language: args.language, prefer: args.prefer, fallback: args.fallback, adaptiveCloud:args.adaptiveCloud, partialWhileBusy: args.partialWhileBusy }) }
        catch (error) { state.scope.signal?.throwIfAborted(); state.manifest.warnings.push(`语音转写未完成，继续使用画面：${error.message}`) }
      }
      const visual = plan.frames ? await this.visual.overview(state, plan) : { destinations: [], processingComplete: true }
      const result = this.report(state, await this.save(state), { overview: true, local: asr.local })
      const audioDone = !state.metadata.hasAudio || transcriptComplete(result.windowTranscript ?? state.manifest.transcript, 0, state.metadata.durationSec)
      return { ...result, ...visual, plan, processingComplete: !state.replacementWarnings && !state.transcribing && audioDone && visual.processingComplete, destinations: [...new Set([...result.destinations, ...visual.destinations])] }
    })
  }
  /** @param {{path:string,query:string}} args 时间或内容查询。 @param {MediaScope} scope 调用上下文。 @returns {Promise<object>} 已缓存证据的时间窗口；不调用模型。 */
  async locate(args, scope = {}) {
    return this.withMedia(args, scope, async state => findWindows(state.manifest, args.query, this.config.locate))
  }
  /** @param {{path:string,start:number,end?:number,frames?:number,region?:object}} args 放大请求。 @param {MediaScope} scope 调用上下文。 @returns {Promise<object>} 高清帧、裁剪和图片附件。 */
  async zoom(args, scope = {}) {
    return this.withMedia(args, { ...scope, markViewed: true, spending: true }, async state => {
      const { visual, ...result } = await this.visual.zoom(state, args)
      return { ...this.report(state, await this.save(state), { visual }), ...result }
    })
  }
}
