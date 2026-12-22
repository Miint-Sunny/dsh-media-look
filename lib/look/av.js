/** 视频和音频：经 MediaLens 概览、放大、定位、下载，整理成 media look 的结果。画面一律交给调用方的模型（attach），不另找视觉模型描述。 */
import { createReadStream } from 'node:fs'
import { basename, dirname } from 'node:path'
import { beforeChinese } from '../browser-cookies.js'
import { languageKey } from '../config.js'
import { limitRows } from './render.js'
import { budgetText } from '../timeline.js'
import { missingRanges, pendingRanges } from '../transcript.js'
import { formatAnchor } from './anchor.js'
import { platformError } from './capabilities.js'
import { LookError } from './errors.js'
import { exclusiveFiles } from './export-files.js'
import { routeAsr } from './router.js'

const MB = 1024 * 1024

/** 建音视频这一层。
 * @param {{media:object,config:object,environment:{power:Function,online:Function},speed?:object,sources:{record:Function}}} options MediaLens 服务、完整配置、环境探测器和视频来源清单（每次下载记一行）。
 * @returns {{findCached:Function,cachedFile:Function,look:Function,zoom:Function,find:Function,planDownload:Function,fetch:Function}} 音视频操作返回查看结果，缓存查询返回文件路径与大小。
 */
export function createAv({ media, config, environment, speed, sources, resolveBaseURL, platform = process.platform }) {
  const budget = config.look.budget

  const scoped = (file, scope) => ({ ...scope, allowedRoots: [...(scope.allowedRoots ?? []), dirname(file.realPath)] })
  const material = (file, text = '') => [`文件名：${basename(file.realPath)}`, ...(text ? [text] : [])]

  async function findCached(url, scope = {}) {
    scope.signal?.throwIfAborted()
    const record = await media.downloads?.lookupUrl(url)
    scope.signal?.throwIfAborted()
    return record ? { realPath: record.path, size: record.sizeBytes } : undefined
  }

  function checkEngine(engine) {
    if (platform !== 'darwin' && (engine === 'moss' || engine === 'parakeet')) throw platformError(platform, 'asr')
  }

  function probe(file, scope, engine) {
    checkEngine(engine)
    return media.probe({ path: file.realPath }, scope)
  }

  const withSession = (file, scope, work) => typeof media.withMediaSession === 'function'
    ? media.withMediaSession({ path: file.realPath }, scope, work)
    : work(scope)

  async function route(info, { language, engine }, durationSeconds=info.metadata.durationSec) {
    if (!info.metadata.hasAudio) return { args: {}, notes: [], transcribe: false }
    try {
      return { transcribe: true, ...(await routeAsr({ config, environment, language, engine, hasTranscript: info.cached.transcript, transcriptEngine:info.cached.transcriptEngine, durationSeconds, speed, resolveBaseURL, platform })) }
    } catch (error) {
      if (error.code !== 'no_power_no_network') throw error
      return { args: {}, notes: [error.message], transcribe: false }
    }
  }

  return {
    findCached,
    async cachedFile(url, scope = {}) {
      const file = await findCached(url, scope)
      if (!file) throw new LookError('not_yet', '该链接没有可用的下载缓存。请先用 look 查看这个链接，再用相同链接调用 look_zoom 或 look_find。')
      return file
    },
    async look(file, { target, about, language, engine, dryRun = false, images: canSee = true }, scope) {
      checkEngine(engine)
      return withSession(file, scoped(file, scope), async inScope => {
        const info = await probe(file, inScope, engine)
        const title = header(info.metadata, file)
        if (dryRun) return { kind: 'probe', title, lines: probeLines(info, config.languageDefaults[languageKey(language)] ?? config.defaultAsr, language), material: material(file), images: [], next: [`look(target=${JSON.stringify(target)}) 开始查看`] }
        const routed = await route(info, { language, engine })
        const result = await media.overview({ path: file.realPath, detail: canSee ? config.look.detail : 'text', language, ...routed.args, transcribe: routed.transcribe }, inScope)
        const located = about && hasEvidence(result.manifest) ? await media.locate({ path: file.realPath, query: about }, inScope) : undefined
        const excerpt = excerptOf(result.manifest, budget.textChars)
        const more = continuation(target, excerpt, { start: 0, end: info.metadata.durationSec }, budget.textChars)
        const lines = [...routed.notes, ...(info.metadata.hasAudio ? transcriptLines(result, routed, { start: 0, end: info.metadata.durationSec }) : []), ...speakerNote(result.manifest), ...spending(result), ...remaining(result, excerpt, more)]
        const images = (result.attachments ?? []).map((image, index) => ({ ...imageOf(image), label: `画面宫格 ${index + 1}，每格标注时间`, anchor: gridAnchor(result.grids?.[index]) }))
        if (!canSee && info.metadata.hasVideo) lines.push('当前会话模型不支持图片输入，只返回了文字')
        if (located?.windows.length) lines.push(`与「${about}」相关的时间段：${located.windows.map(windowAnchor).join('、')}`)
        else if (about) lines.push(`未找到与「${about}」直接相关的内容`)
        const next = [...(more ? [more.next] : []), ...(located?.windows.length
          ? located.windows.map(window => `look_zoom(target=${JSON.stringify(target)}, at='${windowAnchor(window)}') 查看该时间段的画面和文字`)
          : suggestions(target, result, info))]
        return { kind: 'media', title, lines, material: material(file, excerpt.text), images, next, ui: { ...readUi(result, info, routed, { canSee, frames: (result.grids ?? []).reduce((n, grid) => n + grid.frames.length, 0), grids: result.grids?.length ?? 0 }), ...costUi(result).ui } }
      })
    },

    async zoom(file, anchor, { target, language, engine, images: canSee = true }, scope) {
      if (anchor.kind !== 'time') throw new LookError('bad_anchor', '视频和音频的位置用时间，例如 12:30 或 12:30-13:10，还可以加 @x,y,w,h 裁剪画面')
      checkEngine(engine)
      return withSession(file, scoped(file, scope), async inScope => {
        const info = await probe(file, inScope, engine)
        const duration = info.metadata.durationSec
        if (duration != null && anchor.start >= duration) throw new LookError('bad_anchor', `${formatAnchor(anchor)} 超出时长 ${clock(duration)}`)
        const end = anchor.end === undefined ? undefined : Math.min(anchor.end, duration ?? anchor.end)
        const window = { start:anchor.start, end:end ?? Math.min(duration ?? anchor.start+10, anchor.start+10) }
        const routed = await route(info, { language, engine }, window.end-window.start)
        const lines = [...routed.notes]
        const images = []
        let text = ''
        const videoEnd = info.metadata.videoStreams?.[0]?.durationSec
        const shortVideo = info.metadata.hasAudio && Number.isFinite(videoEnd) && videoEnd < window.end
        if (shortVideo) lines.push(`画面已在 ${clock(videoEnd)} 结束，之后仅有音频。`)
        if (info.metadata.hasVideo && !canSee) lines.push('当前会话模型不支持图片输入，只返回了这一段的文字')
        else if (info.metadata.hasVideo && (!shortVideo || anchor.start < videoEnd)) {
          const region = anchor.region ? { x: anchor.region.x, y: anchor.region.y, width: anchor.region.w, height: anchor.region.h } : undefined
          const frames = end === undefined ? {} : { end: shortVideo ? videoEnd : end, frames: Math.min(budget.zoomImages, config.frames.maxZoomFrames) }
          const zoomed = await media.zoom({ path: file.realPath, start: anchor.start, ...frames, ...(region ? { region } : {}) }, inScope)
          zoomed.attachments.forEach((image, index) => images.push({ ...imageOf(image), label: `第 ${index + 1} 帧`, anchor: formatAnchor({ kind: 'time', start: Math.floor(zoomed.frames[index].time), ...(anchor.region ? { region: anchor.region } : {}) }) }))
        } else if (!info.metadata.hasVideo) lines.push('这是纯音频，没有画面')
        let spent, more
        if (info.metadata.hasAudio && routed.transcribe) {
          const result = await media.transcribe({ path: file.realPath, ...window, language, ...routed.args }, inScope)
          const excerpt = excerptOf(result.manifest, budget.textChars, window.start, window.end, anchor.row)
          text = excerpt.text
          more = continuation(target, excerpt, window, budget.textChars)
          const cut = truncated(excerpt, more)
          lines.push(...transcriptLines(result, routed, window), ...speakerNote(result.manifest, window.start, window.end), ...spending(result), ...(cut ? [cut] : []))
          spent = result
        } else if (!info.metadata.hasAudio) lines.push('没有音轨，只有画面')
        // 只建议还会自动补跑的时段；已重新识别过一次的时段再调用也不会补跑。
        const missing = spent ? pendingRanges(spent.manifest.transcript, window.start, window.end) : []
        return {
          kind: 'media', title: header(info.metadata, file), lines, material: material(file, text), images, detail: 'original',
          next: [...(more ? [more.next] : []), ...(missing.length ? [`look_zoom(target=${JSON.stringify(target)}, at='${windowAnchor(missing[0])}') 继续转写未读取的音轨`] : []), `改用其他时间段调用 look_zoom；查找内容用 look_find(target=${JSON.stringify(target)}, query='…')`],
          ui: { ...readUi(spent, info, routed, { canSee, frames: images.length, window }), ...costUi(spent).ui },
        }
      })
    },

    async find(file, query, { target, language, engine }, scope) {
      if (typeof query !== 'string' || !query.trim()) throw new LookError('bad_anchor', '要找的内容不能为空')
      checkEngine(engine)
      return withSession(file, scoped(file, scope), async inScope => {
        const info = await probe(file, inScope, engine)
        const routed = await route(info, { language, engine })
        const lines = [...routed.notes]
        let spent
        const { transcript, transcriptEngine, transcriptLanguage, missing = [] } = info.cached
        const changed = (engine && engine !== transcriptEngine) || (language && language !== transcriptLanguage)
        if (info.metadata.hasAudio && routed.transcribe && (!transcript || missing.length || changed)) {
          const result = await media.transcribe({ path: file.realPath, language, ...routed.args }, inScope)
          lines.push(...transcriptLines(result, routed, { start: 0, end: info.metadata.durationSec }), ...spending(result))
          spent = result
        }
        const gaps = !info.metadata.hasAudio ? [] : spent ? missingAudio(spent, { start: 0, end: info.metadata.durationSec }) : missing
        if (gaps.length) lines.push('仅搜索已转写的内容。未搜索的音轨区间包括 ' + gaps[0].start + '–' + gaps[0].end + ' 秒。')
        const located = await media.locate({ path: file.realPath, query }, inScope)
        const windows = located.windows
        if (windows.length) lines.push(`找到 ${windows.length} 处与「${query}」相关的内容：${windows.map(windowAnchor).join('、')}`)
        else lines.push(info.cached.transcript || routed.transcribe ? `未找到与「${query}」相关的内容` : `尚未转写，无法搜索对白；${routed.notes.join('；')}`)
        lines.push(...located.warnings)
        const label = material(file)[0]
        const showName = label.length < budget.textChars / 2
        const hits = limitRows(windows.map(window => `[${windowAnchor(window)}] ${window.text ?? ''}`),
          budget.textChars - (showName ? label.length + 1 : 0), lines, query)
        return {
          kind: 'media', title: header(info.metadata, file), lines, images: [],
          ...(gaps.length || hits.partial ? { partial: true } : {}),
          material: showName ? material(file, hits.material.join('\n')) : hits.material,
          next: windows.map(window => `look_zoom(target=${JSON.stringify(target)}, at='${windowAnchor(window)}')`),
          ui: { hits: { query, items: windows.map(window => ({ anchor: windowAnchor(window), text: window.text ?? '' })) }, ...(spent ? readUi(spent, info, routed, { video: false }) : {}), ...costUi(spent).ui },
        }
      })
    },

    async planDownload(url, { target, focus = 'auto' }, scope) {
      const { plan, cookie } = await media.download({ url, focus, dryRun: true }, scope)
      return {
        kind: 'probe', title: '【在线视频】', images: [],
        lines: ['仅探测，未下载。', `时长 ${clock(plan.durationSec)}，计划下载${plan.audio ? '音频' : ` ${plan.height}p`}，预计 ${size(plan.estimatedBytes)}`, cookieLine(cookie)],
        material: [`标题：${plan.title ?? ''}`, `链接：${plan.url}`],
        next: [`look(target=${JSON.stringify(target)}) 下载并查看`, `look_fetch(target=${JSON.stringify(target)}, saveTo='…') 仅下载，保存到指定位置`],
      }
    },

    async fetch(url, { target, focus = 'auto', saveTo, guardWrite, reuse = false }, scope) {
      const downloaded = await media.download({ url, focus, reuse }, scope)
      const file = { realPath: downloaded.path, size: downloaded.sizeBytes }
      const material = [
        ...(downloaded.title === undefined ? [] : [`标题：${downloaded.title}`]),
        `链接：${downloaded.url ?? target}`,
      ]
      if (downloaded.reused) return { file, material, lines: [] }
      const lines = [`时长 ${clock(downloaded.durationSec)}，${downloaded.audio ? '仅音频' : `清晰度 ${downloaded.height}p`}，${size(downloaded.sizeBytes)}`, `保存在缓存中：${downloaded.path}。${downloaded.retention}`]
      const role = downloaded.audio ? 'audio' : 'video'
      const files = [{ path: downloaded.path, role, cached: true, bytes: downloaded.sizeBytes }]
      if (saveTo) {
        const destination = await guardWrite(saveTo)
        async function* chunks() { yield* createReadStream(downloaded.path, {signal:scope?.signal}) }
        await exclusiveFiles([[destination, chunks()]], guardWrite, scope?.signal)
        lines.push(`已复制到 ${destination}，该副本不会自动清理`)
        files.push({ path: destination, role, cached: false, bytes: downloaded.sizeBytes })
      }
      await sources.record({ url: downloaded.url ?? url, title: downloaded.title, durationSec: downloaded.durationSec, path: downloaded.path, ...(saveTo ? { savedTo: files.at(-1).path } : {}) })
      return {
        kind: 'media', title: '【下载】', lines, images: [], material,
        next: [downloaded.audio ? `look(target=${JSON.stringify(downloaded.reference ?? target)}) 转写已下载的音频（复用缓存）` : `look(target=${JSON.stringify(saveTo ?? downloaded.path)}) 查看这个视频`], file, ui: { files },
      }
    },
  }
}

/** 卡片的「读取方式」：转写一行（引擎、本机或在线、段数、上传分钟数、没转出来的段数），抽帧一行（帧数、宫格数），
 * 以及转写覆盖了多少秒；路由和引擎的说明还没有结构化，照原样放进 notes。给模型的文字不变。window 是 look_zoom 的时间段，没有就是整段；video 为 false 时不写抽帧（look_find 不抽帧）。
 * @returns {{read:object[],coverage?:{unit:'second',done:number,total:number}}} 写进 ui 的字段。
 */
function readUi(result, info, routed, { canSee = true, frames = 0, grids = 0, window, video = true }) {
  const { hasAudio, hasVideo, durationSec } = info.metadata
  const read = []
  let coverage
  if (hasAudio) {
    const missing = missingAudio(result, window ?? { start: 0, end: durationSec })
    const chunks = (result?.manifest?.transcript?.chunks ?? []).filter(chunk => !window || (chunk.end > window.start && chunk.start < window.end))
    const done = chunks.filter(chunk => chunk.status === 'ok')
    const failed = chunks.filter(chunk => chunk.status === 'failed').length
    const engines = [...new Map(done.map(chunk => [`${chunk.engine}|${chunk.destination}`, { id: chunk.engine, cloud: chunk.destination !== '本机' }])).values()]
    const segments = (result?.manifest?.transcript?.segments ?? []).filter(segment => !window || (segment.end > window.start && segment.start < window.end)).length
    if (!routed.transcribe && !done.length) read.push({ stage: 'transcript', state: 'skipped', reason: 'paused' })
    else read.push({ stage: 'transcript', state: failed || missing.length || result?.processingComplete === false ? 'partial' : 'ok', engines, segments, failed, ...(result?.uploadedAudioMinutes > 0 ? { minutes: result.uploadedAudioMinutes } : {}) })
    const total = window ? window.end - window.start : durationSec
    const covered = total - missing.reduce((seconds, range) => seconds + range.end - range.start, 0)
    if (Number.isFinite(total) && total > 0) coverage = { unit: 'second', done: Math.min(total, Math.max(0, covered)), total }
  }
  const warnings = [...new Set(result?.manifest?.warnings ?? [])].filter(warning => !warning.startsWith('宫格内的小字')).slice(0, 5)
  const notes = [...routed.notes, ...routeNotes(result, routed), ...warnings]
  if (hasVideo && video) read.push(canSee ? { stage: 'frames', state: 'ok', frames, grids } : { stage: 'frames', state: 'skipped', reason: 'text_only' })
  return { read, ...(coverage ? { coverage } : {}), ...(notes.length ? { notes } : {}) }
}

/** 卡片底栏的费用：这次转写或云端处理的估算花费，没花钱时不写。 */
function costUi(result) {
  const yuan = result?.uploadedAudioMinutes > 0 ? result.estimatedAsrCostYuan : result?.estimatedCostYuan
  return Number.isFinite(yuan) && yuan > 0 ? { ui: { cost: { yuan } } } : {}
}

function imageOf(image) {
  return image.base64 ? { base64: image.base64, mimeType: image.mediaType ?? 'image/jpeg', width: image.width, height: image.height } : { attachment: image, mimeType: image.mediaType ?? 'image/jpeg', width: image.width, height: image.height }
}

function header(metadata, file) {
  const video = metadata.videoStreams?.[0]
  const sizeText = size(file.size)
  if (!metadata.hasVideo) return `【音频】${clock(metadata.durationSec)}｜${sizeText}`
  return `【视频】${clock(metadata.durationSec)}｜${video.width}×${video.height}｜${metadata.hasAudio ? '有声音' : '没有声音'}｜${sizeText}`
}

/** 仅探测的说明：已有的转写和帧、每个引擎的预计耗时或费用，以及不指定 engine 时按 language 的默认引擎（查 languageDefaults，没有就是 defaultAsr）。
 * 仅探测不看电源和网络，所以不写实际会先用哪个引擎：那由运行位置决定，look 的结果里有路由说明。 */
function probeLines(info, preferred, language) {
  const lines = ['仅探测，未转写，也未抽帧。', `已有：转写${info.cached.transcript ? '有' : '没有'}，帧 ${info.cached.frames} 张`]
  if (!info.metadata.hasAudio) return lines
  const estimates = info.plans.map(plan => plan.transcript).map(plan => plan.location === 'local'
    ? `${plan.engine} 本机${plan.estimatedSeconds == null ? '耗时未知' : `约 ${Math.ceil(plan.estimatedSeconds)} 秒`}`
    : `${plan.engine} 云端${plan.yuan == null ? '报价未配置' : `约 ${plan.yuan.toFixed(4)} 元`}`)
  return [...lines, `转写预计：${estimates.join('；')}`, `未指定 engine 时默认使用 ${preferred}${language ? `（language=${language}）` : ''}，按运行位置、电源和网络可能改用其他引擎，look 的结果会写明实际使用的引擎；parakeet 仅支持英语和其他欧洲语言，不支持中文`]
}

/** 展示按实际缺失时长计数，不采用补跑计划的最短区间阈值。 */
function missingAudio(result, window) {
  if (!Number.isFinite(window.end) || window.end <= window.start) return []
  return missingRanges(result?.manifest?.transcript, window.start, window.end, 0)
}

function transcriptLines(result, routed, window) {
  const overlaps = item => item.end > window.start && item.start < window.end
  const chunks = (result.manifest?.transcript?.chunks ?? []).filter(overlaps)
  const used = [...new Set(chunks.filter(chunk => chunk.status === 'ok').map(chunk => `${chunk.engine}（${chunk.destination}）`))]
  const hasText = result.manifest?.transcript?.segments.some(overlaps)
  const lines = hasText && used.length ? [`文字由 ${used.join('、')} 转写`] : []
  lines.push(...routeNotes(result, routed))
  const failed = chunks.filter(chunk => chunk.status === 'failed').length
  if (failed) lines.push(`有 ${failed} 段转写失败，再次调用会重试这几段`)
  const missing = missingAudio(result, window)
  if (missing.length) {
    const first = missing[0], seconds = value => Number(value.toFixed(3))
    const total = missing.reduce((sum, range) => sum + range.end - range.start, 0)
    lines.push(`未转写的音轨：${seconds(first.start)}–${seconds(first.end)} 秒${missing.length > 1 ? `等 ${missing.length} 个区间` : ''}，共 ${seconds(total)} 秒。`)
    if (!pendingRanges(result.manifest?.transcript, window.start, window.end, 0).length) lines.push('这些时段已重新识别一次，仍没有识别出文字，之后的调用不再自动重新识别。')
  }
  return lines
}

/** 转写路由的说明：引擎自己报的路由说明，以及首选引擎没成功、退回了别的引擎。卡片的「说明」也用这几句。 */
function routeNotes(result, routed) {
  const chunks = result?.manifest?.transcript?.chunks ?? []
  const used = [...new Set(chunks.filter(chunk => chunk.status === 'ok').map(chunk => `${chunk.engine}（${chunk.destination}）`))]
  const preferred = routed.args.prefer ?? routed.args.engine
  const fallback = preferred && used.length && !chunks.some(chunk => chunk.status === 'ok' && chunk.engine === preferred)
  return [...(result?.asrRouteNotes ?? []), ...(fallback ? [`${preferred} 未成功，已改用 ${used.join('、')}${chunks.some(chunk => chunk.destination === '本机') ? '（本机转写耗电较多）' : ''}`] : [])]
}

function spending(result) {
  if (result.uploadedAudioMinutes > 0) return [`本次向 ${result.asrUploadDestinations.join('、')} 上传 ${result.uploadedAudioMinutes.toFixed(2)} 分钟音频，转写估算 ${result.estimatedAsrCostYuan.toFixed(4)} 元。`]
  return result.estimatedCostYuan > 0 ? [`云端费用约 ${result.estimatedCostYuan.toFixed(4)} 元（${(result.destinations ?? []).join('、')}）`] : []
}

function remaining(result, excerpt, more) {
  const lines = []
  const line = truncated(excerpt, more)
  if (line) lines.push(line)
  if (result.files?.markdown) lines.push(`${result.files.transcript ? `转写稿底稿：${result.files.transcript}；` : ''}完整的时间轴：${result.files.markdown}；字幕文件：${result.files.srt}`)
  if (result.processingComplete === false) lines.push('还有未处理完的部分，再次调用 look 会继续处理')
  // 宫格小字的提示是写给时间轴文件的；look 的结果另有能照抄的 look_zoom 下一步。
  const warnings = [...new Set(result.manifest?.warnings ?? [])].filter(warning => !warning.startsWith('宫格内的小字'))
  return [...lines, ...warnings.slice(0, 5)]
}

/** 转写分段写成一行一段「[0:00-0:16] 文字」，时间可以照抄去调 look_zoom；有多个说话人时带上编号。 */
function rowItems(manifest, start = 0, end = Infinity) {
  const segments = (manifest?.transcript?.segments ?? []).filter(segment => segment.end > start && segment.start < end)
  const speakers = new Set(segments.map(segment => segment.speaker).filter(Boolean))
  return segments.map(segment => ({ segment, line: `[${windowAnchor(segment)}]${speakers.size > 1 && segment.speaker ? ` ${segment.speaker}：` : ' '}${segment.text}` }))
}

/** 按字数上限截取 start 到 end 的转写，照旧按字截断。被截断时 resume 是第一行没有完整返回的分段的开始秒数（不早于 start），继续读取从这里开始。
 * 跨进窗口的上一句挤掉了新的一行时不再带上一句：继续读取时它已经返回过，带着的话窗口从哪里开始新的一行都放不下。
 * 窗口里新读的第一行自己就超过上限时没有继续读取的位置（从它的开始读也读不完），只有 omittedChars。
 * @returns {{text:string,omittedChars:number,totalChars:number,resume?:number,row?:number}} 截取的文字和没返回的字数。
 */
function excerptOf(manifest, limit, start = 0, end = Infinity, row = 1) {
  const rows = rowItems(manifest, start, end)
  // 时间只能写到整秒。#N 指这一秒开始的第 N 句，不计上一秒跨进来的句子。
  let items = rows
  if (row > 1) {
    const sameSecond = rows.filter(item => Math.floor(item.segment.start) === start)
    if (row > sameSecond.length) throw new LookError('bad_anchor', '该秒的转写句数已变化，请重新查看此时间段。')
    items = rows.slice(rows.indexOf(sameSecond[row - 1]))
  }
  let excerpt = budgetText(linesOf(items), limit)
  if (!excerpt.omittedChars) return excerpt
  let cut = firstCut(items, limit)
  const fresh = items.findIndex(item => item.segment.start >= start)
  if (fresh > 0 && cut <= fresh) { items = items.slice(fresh); excerpt = budgetText(linesOf(items), limit); cut = firstCut(items, limit) }
  if (cut <= 0 || items[cut].segment.start < start) return excerpt
  const resume = items[cut].segment.start
  const sameSecond = rows.filter(item => Math.floor(item.segment.start) === Math.floor(resume))
  const nextRow = sameSecond.indexOf(items[cut]) + 1
  if (Math.floor(resume) === start && nextRow <= row) return excerpt
  return { ...excerpt, resume, ...(nextRow > 1 ? { row: nextRow } : {}) }
}

const linesOf = items => items.map(item => item.line).join('\n')

/** 每行占它的字数加一个换行；累计超过 limit + 1 的那一行没有完整返回，都完整返回时为 -1。 */
function firstCut(items, limit) {
  let used = 0
  for (const [index, { line }] of items.entries()) {
    used += Array.from(line).length + 1
    if (used > limit + 1) return index
  }
  return -1
}

/** 转写没有全部返回时的说明：知道从哪里继续读取时写明返回到的时间；一行就超过上限、没有继续读取的位置时只写还有多少字未返回。 */
function truncated(excerpt, more) {
  if (more) return more.line
  return excerpt.omittedChars ? `文字过长，只返回了前面部分，还有 ${excerpt.omittedChars} 字未返回` : undefined
}

/** 转写没有全部返回时的一行说明和继续读取的 look_zoom。下一段和已经返回的部分一样长（至少 1 分钟），不超过 window.end。
 * @returns {{line:string,next:string}|undefined} 没有截断或不知道从哪里接着读时为 undefined。
 */
function continuation(target, excerpt, window, limit) {
  if (excerpt.resume === undefined) return undefined
  const from = Math.floor(excerpt.resume), span = Math.max(60, from - window.start)
  const to = Number.isFinite(window.end) ? Math.min(window.end, from + span) : from + span
  const end = Math.floor(to)
  const at = formatAnchor({ kind: 'time', start: from, row: excerpt.row, ...(end > from ? { end } : {}) })
  return {
    line: excerpt.row ? `转写文字超过 ${limit} 字，请从 ${clock(from)} 的第 ${excerpt.row} 句继续读取，还有 ${excerpt.omittedChars} 字未返回`
      : `转写文字超过 ${limit} 字，已返回 ${clock(window.start)} 到 ${clock(from)} 的部分，还有 ${excerpt.omittedChars} 字未返回`,
    next: `look_zoom(target=${JSON.stringify(target)}, at='${at}') 继续读取 ${clock(from)} 之后的转写`,
  }
}

/** start 到 end 里有两个以上说话人、而且跨了几个转写分段时的一句说明。按重叠部分统一过编号（speakerAlignment）时写明统一的方式，
 * 并列出没有可对齐句子的分段边界；没有统一时写明编号只在各自的分段内有效。 */
function speakerNote(manifest, start = 0, end = Infinity) {
  const transcript = manifest?.transcript
  const segments = (transcript?.segments ?? []).filter(segment => segment.speaker && segment.end > start && segment.start < end)
  if (new Set(segments.map(segment => segment.speaker)).size < 2) return []
  const chunks = (transcript.chunks ?? []).filter(chunk => segments.some(segment => segment.start >= chunk.start && segment.start < chunk.end))
  if (chunks.length < 2) return []
  const boundaries = transcript.speakerAlignment?.boundaries.filter(boundary => boundary.at > start && boundary.at < end)
  if (boundaries) {
    const times = list => { const shown = list.map(boundary => clock(boundary.at)); return shown.length > 3 ? `${shown.slice(0, 3).join('、')} 等` : shown.join('、') }
    const loose = boundaries.filter(boundary => !boundary.lead || !boundary.linked)
    // 两人对话里只有一人可对齐的边界按排除法补齐了另一人（lib/speakers.js），写明是推断的。
    const guessed = boundaries.filter(boundary => boundary.inferred)
    const unify = guessed.length
      ? `说话人编号已按相邻转写分段重叠部分的句子统一；全程每段最多两人，${guessed.length} 处分段边界（${times(guessed)}）只有一人在重叠部分有可对齐的句子，另一人按排除法视为同一说话人`
      : '说话人编号已按相邻转写分段重叠部分的句子统一，在重叠部分未发言的说话人在下一分段可能使用新编号'
    return [`${unify}${loose.length ? `；${loose.length} 处分段边界（${times(loose)}）没有可对齐的句子，边界之后的新编号可能是已出现过的说话人` : ''}`]
  }
  const seconds = Math.max(...chunks.map(chunk => chunk.end - chunk.start))
  return [`说话人编号只在各自的转写分段内有效（每段约 ${seconds >= 90 ? `${Math.round(seconds / 60)} 分钟` : `${Math.round(seconds)} 秒`}），跨分段的相同编号不表示同一说话人`]
}

function hasEvidence(manifest) {
  return Boolean(manifest?.transcript?.segments?.length || manifest?.visual?.length)
}

function suggestions(target, result, info) {
  const times = (result.grids ?? []).flatMap(grid => grid.frames.map(frame => frame.time)).sort((a, b) => a - b)
  const last = Math.max(1, Math.floor(info.metadata.durationSec ?? 30))
  const steps = []
  if (times.length > 1) {
    const start = Math.min(Math.floor(times[0]), last - 1)
    steps.push(`查看某一时间段的画面和文字：look_zoom(target=${JSON.stringify(target)}, at='${formatAnchor({ kind: 'time', start, end: Math.min(last, Math.max(start + 1, Math.ceil(times[1]))) })}')`)
  } else if (info.metadata.durationSec) steps.push(`查看某一时间段：look_zoom(target=${JSON.stringify(target)}, at='${formatAnchor({ kind: 'time', start: 0, end: Math.min(30, last) })}')`)
  if (info.metadata.hasAudio) steps.push(`查找某句话或某个词的位置：look_find(target=${JSON.stringify(target)}, query='…')`)
  return steps
}

function gridAnchor(grid) {
  const times = grid?.frames?.map(frame => frame.time) ?? []
  if (!times.length) return '全片'
  const start = Math.floor(Math.min(...times)), end = Math.ceil(Math.max(...times))
  return formatAnchor(end > start ? { kind: 'time', start, end } : { kind: 'time', start })
}

function windowAnchor(window) {
  const start = Math.floor(window.start), end = Math.max(start + 1, Math.ceil(window.end))
  return formatAnchor({ kind: 'time', start, end })
}

function clock(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '时长未知'
  return formatAnchor({ kind: 'time', start: Math.round(seconds) })
}

function size(bytes) {
  if (!Number.isFinite(bytes)) return '大小未知'
  return bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** 仅探测的结果里说明下载时带哪里的 Cookie（DownloadIo.cookieSource 的结果）。
 * @param {{kind:string,chosen?:string,checked?:string[],value?:string}} cookie 下载会用的 Cookie 来源。
 * @returns {string} 一行说明。
 */
function cookieLine(cookie) {
  switch (cookie.kind) {
    case 'browser': return cookie.chosen ? `下载时使用 ${beforeChinese(cookie.chosen)}的 Cookie` : `未在 ${beforeChinese(cookie.checked.join('、'))}中找到该网站的登录 Cookie，下载时不带 Cookie，需要登录才能查看的内容可能无法获取`
    case 'yt-dlp': return `下载时由 yt-dlp 读取浏览器 Cookie（${cookie.value}）`
    case 'file': return '已为该网站登记 Cookie 副本'
    case 'none': return '未设置下载用的 Cookie，需要登录才能查看的内容可能无法获取'
    default: throw Error(`未知的 Cookie 来源：${cookie.kind}`)
  }
}
