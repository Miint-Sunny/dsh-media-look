/** 视频和音频：经 MediaLens 概览、放大、定位、下载，整理成 media look 的结果。画面一律交给调用方的模型（attach），不另找视觉模型描述。 */
import { createReadStream } from 'node:fs'
import { basename, dirname } from 'node:path'
import { beforeChinese } from '../browser-cookies.js'
import { cacheKey } from '../cache.js'
import { asrCacheSpec, languageKey } from '../config.js'
import { locate, parseTimeQuery, timeWindow } from '../locate.js'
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
    // 优先用有画面的下载；放大和查找不会下载，只有音频时用音频。
    const record = await media.downloads?.lookupUrl(url) ?? await media.downloads?.lookupUrl(url, { textOnly: true })
    scope.signal?.throwIfAborted()
    return record ? { realPath: record.path, size: record.sizeBytes } : undefined
  }

  function checkEngine(engine) {
    if (platform !== 'darwin' && (engine === 'moss' || engine === 'parakeet')) throw platformError(platform, 'asr')
  }

  function probe(file, scope, includeManifest = false) {
    return media.probe({ path: file.realPath, includeManifest }, scope)
  }

  // 仅按提示续读时复用重听结果。每份文字只缓存一次，各页的时间和句子序号指向同一份文字。
  const pageKey = (sha, at, { engine, language }) => cacheKey(sha, 'transcript-page',
    { at, engine, language, config: asrCacheSpec(config.asr[engine]) })

  async function resume(info, anchor, engine, language) {
    if (!info.source?.sha256 || !engine || !language || !config.asr[engine]) return
    const key = await media.cache.get(pageKey(info.source.sha256, formatAnchor(anchor), { engine, language }))
    if (!key) return
    const preview = await media.cache.get(key)
    if (!preview) throw new LookError('bad_anchor', '重听结果已过期，请重新查看原时间段。')
    return { ...preview, manifest: info.manifest, preview: { engine, language, key } }
  }

  async function nextPage(target, result, excerpt, window) {
    const more = continuation(target, excerpt, window, budget.textChars, result.preview)
    if (!more || !result.preview) return more
    const { windowTranscript, warnings, preview } = result
    const sha = result.manifest.source.sha256
    const key = preview.key ?? cacheKey(sha, 'transcript-preview', windowTranscript)
    if (!preview.key) await media.cache.put(key, { windowTranscript, warnings, asrRouteNotes: warnings })
    await media.cache.put(pageKey(sha, more.at, preview), key)
    return more
  }

  // 定位使用本次读取的清单，避免另一次调用在两次读取之间更换转写引擎。
  function search(file, query, manifest, scope) {
    return manifest?.source ? locate(manifest, query, config.locate) : media.locate({ path: file.realPath, query }, scope)
  }

  function searchMaterial(file, windows, lines, query) {
    const label = material(file)[0]
    const showName = label.length < budget.textChars / 2
    const hits = limitRows(windows.map(window => `[${windowAnchor(window)}] ${window.text ?? ''}`),
      budget.textChars - (showName ? label.length + 1 : 0), lines, query)
    return { ...hits, material: showName ? material(file, hits.material.join('\n')) : hits.material }
  }

  const withSession = (file, scope, work) => typeof media.withMediaSession === 'function'
    ? media.withMediaSession({ path: file.realPath }, scope, work)
    : work(scope)

  async function route(info, { language, engine }, window = { start: 0, end: info.metadata.durationSec }) {
    if (!info.metadata.hasAudio) return { args: {}, notes: [], transcribe: false }
    try {
      const pendingSeconds = media.pendingAudioSeconds && ((prefer, fallback) =>
        media.pendingAudioSeconds(info, { ...window, language, prefer, fallback }))
      const durationSeconds = window.end == null ? undefined : window.end - window.start
      // 继承的语言只用于选择引擎，不能把已完成的其他语言片段当成本次要求重听的内容。
      const hint = language ?? info.cached.transcriptLanguage
      return { transcribe: true, ...(await routeAsr({ config, environment, language: hint, engine, durationSeconds, pendingSeconds, speed, resolveBaseURL, platform })) }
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
        const info = await probe(file, inScope, !dryRun)
        const title = header(info.metadata, file)
        if (dryRun) {
          const hint = language ?? info.cached.transcriptLanguage
          return { kind: 'probe', title, lines: probeLines(info, config.languageDefaults[languageKey(hint)] ?? config.defaultAsr, hint), material: material(file), images: [], next: [`look(target=${JSON.stringify(target)}) 开始查看`] }
        }
        const routed = await route(info, { language, engine })
        const result = forDisplay(await media.overview({ path: file.realPath, detail: canSee ? config.look.detail : 'text', language, ...routed.args, transcribe: routed.transcribe, partialWhileBusy: canSee && info.metadata.hasVideo }, inScope))
        const located = about && hasEvidence(result.manifest) ? await search(file, about, result.manifest, inScope) : undefined
        const omitted = omittedMatches(located, target, about)
        const excerpt = excerptOf(result.manifest, budget.textChars)
        const window = { start: 0, end: info.metadata.durationSec }
        const more = await nextPage(target, result, excerpt, window)
        const audio = info.metadata.hasAudio && audioReport(result, routed, window)
        const lines = [...routeNotes(result, routed), ...(audio?.lines ?? []), ...speakerNote(result.manifest), ...spending(result), ...remaining(result, excerpt, more, audio)]
        const images = (result.attachments ?? []).map((image, index) => ({ ...imageOf(image), label: `画面宫格 ${index + 1}，每格标注时间`, anchor: gridAnchor(result.grids?.[index]) }))
        if (!canSee && info.metadata.hasVideo) lines.push('当前会话不能向模型提供图片（模型不支持图片输入，或已开启“仅本地处理”），只返回了文字')
        if (located?.windows.length) lines.push(`与「${about}」相关的时间段：${located.windows.map(windowAnchor).join('、')}`)
        else if (about) lines.push(noMatch(about, result.manifest, info.metadata.hasAudio))
        if (omitted) lines.push(omitted.note)
        const next = [...(more ? [more.next] : []), ...(located?.windows.length
          ? located.windows.map(window => `look_zoom(target=${JSON.stringify(target)}, at='${windowAnchor(window)}') 查看该时间段的画面和文字`)
          : suggestions(target, result, info))]
        if (omitted) next.push(omitted.next)
        return { kind: 'media', title, lines, material: material(file, excerpt.text), images, next, ...(audio?.partial || omitted ? { partial: true } : {}),
          ui: { ...readUi(result, info, routed, audio, { canSee, frames: (result.grids ?? []).reduce((n, grid) => n + grid.frames.length, 0), grids: result.grids?.length ?? 0, omitted }), ...costUi(result).ui } }
      })
    },

    async zoom(file, anchor, { target, language, engine, images: canSee = true }, scope) {
      if (anchor.kind !== 'time') throw new LookError('bad_anchor', '视频和音频的位置用时间，例如 12:30 或 12:30-13:10；视频还可以加 @x,y,w,h 裁剪画面')
      checkEngine(engine)
      return withSession(file, scoped(file, scope), async inScope => {
        const info = await probe(file, inScope, true)
        const duration = info.metadata.durationSec
        if (duration != null && anchor.start >= duration) throw new LookError('bad_anchor', `${formatAnchor(anchor)} 超出时长 ${clock(duration)}`)
        const end = anchor.end === undefined ? undefined : Math.min(anchor.end, duration ?? anchor.end)
        const window = { start:anchor.start, end:end ?? Math.min(duration ?? anchor.start+10, anchor.start+10) }
        const resumed = await resume(info, anchor, engine, language)
        const routed = resumed ? { args: {}, notes: [], transcribe: true }
          : await route(info, { language, engine }, window)
        const lines = []
        const images = []
        let text = ''
        const videoEnd = info.metadata.videoStreams?.[0]?.durationSec
        const shortVideo = info.metadata.hasAudio && Number.isFinite(videoEnd) && videoEnd < window.end
        if (shortVideo) lines.push(`画面已在 ${clock(videoEnd)} 结束，之后仅有音频。`)
        if (info.metadata.hasVideo && !canSee) lines.push('当前会话不能向模型提供图片（模型不支持图片输入，或已开启“仅本地处理”），只返回了这一段的文字')
        else if (info.metadata.hasVideo && (!shortVideo || anchor.start < videoEnd)) {
          const region = anchor.region ? { x: anchor.region.x, y: anchor.region.y, width: anchor.region.w, height: anchor.region.h } : undefined
          const frames = end === undefined ? {} : { end: shortVideo ? videoEnd : end, frames: Math.min(budget.zoomImages, config.frames.maxZoomFrames) }
          const zoomed = await media.zoom({ path: file.realPath, start: anchor.start, ...frames, ...(region ? { region } : {}) }, inScope)
          zoomed.attachments.forEach((image, index) => images.push({ ...imageOf(image), label: `第 ${index + 1} 帧`, anchor: formatAnchor({ kind: 'time', start: Math.floor(zoomed.frames[index].time), ...(anchor.region ? { region: anchor.region } : {}) }) }))
        } else if (!info.metadata.hasVideo) lines.push('这是纯音频，没有画面')
        let spent, more, audio
        if (info.metadata.hasAudio) {
          const result = routed.transcribe
            ? forDisplay(resumed ?? await media.transcribe({ path: file.realPath, ...window, language, ...routed.args, partialWhileBusy: images.length > 0 }, inScope))
            : { manifest: info.manifest }
          const excerpt = excerptOf(result.manifest, budget.textChars, window.start, window.end, anchor.row)
          text = excerpt.text
          more = await nextPage(target, result, excerpt, window)
          const cut = truncated(excerpt, more)
          audio = audioReport(result, routed, window)
          lines.push(...audio.lines, ...speakerNote(result.manifest, window.start, window.end), ...spending(result), ...(cut ? [cut] : []))
          spent = result
        } else lines.push('没有音轨，只有画面')
        lines.unshift(...routeNotes(spent, routed))
        // 只建议还会自动补跑的时段；已重新识别过一次的时段再调用也不会补跑。
        const pending = audio?.pending[0]
        const next = more ? [more.next] : []
        if (pending) {
          const options = transcriptOptions({ engine, language })
          next.push(`look_zoom(target=${JSON.stringify(target)}, at='${windowAnchor(pending)}'${options}) 继续转写未读取的音轨`)
        }
        next.push(`改用其他时间段调用 look_zoom；查找内容用 look_find(target=${JSON.stringify(target)}, query='…')`)
        return {
          kind: 'media', title: header(info.metadata, file), lines, material: material(file, text), images, next, detail: 'original',
          ...(audio?.partial ? { partial: true } : {}),
          ui: { ...readUi(spent, info, routed, audio, { canSee, frames: images.length }), ...costUi(spent).ui },
        }
      })
    },

    async find(file, query, { target, language, engine }, scope) {
      if (typeof query !== 'string' || !query.trim()) throw new LookError('bad_anchor', '要查找的内容不能为空')
      const time = parseTimeQuery(query)
      if (!time) checkEngine(engine)
      return withSession(file, scoped(file, scope), async inScope => {
        const info = await probe(file, inScope, !time)
        if (time) {
          const window = timeWindow(time, info.metadata.durationSec)
          const anchor = window && windowAnchor(window)
          const lines = [anchor ? `已定位到 ${anchor}，本次未转写，也未上传音频。` : `「${query}」超出时长 ${clock(info.metadata.durationSec)}，请指定媒体内的时间点。`]
          return {
            kind: 'media', title: header(info.metadata, file), images: [], lines,
            ...searchMaterial(file, window ? [window] : [], lines, query),
            next: anchor ? [`look_zoom(target=${JSON.stringify(target)}, at='${anchor}') 查看该时间段`] : [],
            ui: anchor ? { hits: { query, total: 1, items: [{ anchor, text: '' }] } } : {},
          }
        }
        const routed = await route(info, { language, engine })
        const { transcript, missing = [] } = info.cached
        let spent = info.manifest ? { manifest: info.manifest, reusedTranscript: transcript && !missing.length } : undefined
        if (info.metadata.hasAudio && routed.transcribe && (!transcript || missing.length || engine || language)) {
          spent = await media.transcribe({ path: file.realPath, language, ...routed.args }, inScope)
        }
        const lines = [...routeNotes(spent, routed)]
        const audio = info.metadata.hasAudio && spent && audioReport(spent, routed, { start: 0, end: info.metadata.durationSec })
        if (audio) lines.push(...audio.lines, ...spending(spent))
        const located = await search(file, query, spent?.manifest, inScope)
        const windows = located.windows
        const omitted = omittedMatches(located, target, query)
        const searchable = windows.length || hasEvidence(spent?.manifest)
        if (audio && audio.missing.length && searchable) lines.push('仅搜索已转写的对白，结果不含未转写的时段。')
        if (windows.length) lines.push(omitted ? `${omitted.note}本次列出的时间段为 ${windows.map(windowAnchor).join('、')}。`
          : `找到 ${windows.length} 处与「${query}」相关的内容：${windows.map(windowAnchor).join('、')}`)
        else lines.push(noMatch(query, spent?.manifest, info.metadata.hasAudio))
        lines.push(...located.warnings)
        const hits = searchMaterial(file, windows, lines, query)
        // 卡片按条目数统计匹配总数。未列全文的条目只标时间点，正文和时间段仍受 maxWindows 限制。
        const items = windows.map(window => ({ anchor: windowAnchor(window), text: window.text ?? '' }))
        for (const start of located.otherStarts ?? []) items.push({ anchor: clock(Math.floor(start)), text: '' })
        const next = windows.map(window => `look_zoom(target=${JSON.stringify(target)}, at='${windowAnchor(window)}')`)
        if (omitted) next.push(omitted.next)
        return {
          kind: 'media', title: header(info.metadata, file), lines, images: [],
          ...(audio?.partial || hits.partial || omitted ? { partial: true } : {}),
          material: hits.material,
          next,
          ui: { ...(searchable ? { hits: { query, total: items.length, items } } : {}),
            ...readUi(spent, info, routed, audio, { video: false, omitted }), ...costUi(spent).ui },
        }
      })
    },

    async planDownload(url, { target, focus = 'auto', images = true }, scope) {
      const { plan, cookie } = await media.download({ url, focus, dryRun: true, ...(images ? {} : { textOnly: true }) }, scope)
      return {
        kind: 'probe', title: '【在线视频】', images: [],
        lines: ['仅探测，未下载。', `时长 ${clock(plan.durationSec)}，计划下载${plan.audio ? '音频' : ` ${plan.height}p`}，预计 ${size(plan.estimatedBytes)}`, cookieLine(cookie)],
        material: [`标题：${plan.title ?? ''}`, `链接：${plan.url}`],
        next: [`look(target=${JSON.stringify(target)}) 下载并查看`, `look_fetch(target=${JSON.stringify(target)}, saveTo='…') 仅下载，保存到指定位置`],
      }
    },

    /** 下载视频或音频。images 为 false 时当前模型不能看图，只下载音频。 */
    async fetch(url, { target, focus = 'auto', saveTo, guardWrite, reuse = false, images = true }, scope) {
      const downloaded = await media.download({ url, focus, reuse, ...(images ? {} : { textOnly: true }) }, scope)
      const file = { realPath: downloaded.path, size: downloaded.sizeBytes }
      const material = [
        ...(downloaded.title === undefined ? [] : [`标题：${downloaded.title}`]),
        `链接：${downloaded.url ?? target}`,
      ]
      if (downloaded.reused) return { file, material, lines: [] }
      const lines = [`时长 ${clock(downloaded.durationSec)}，${downloaded.audio ? '仅音频' : `清晰度 ${downloaded.height}p`}，${size(downloaded.sizeBytes)}`, `保存在缓存中：${downloaded.path}。${downloaded.retention}`]
      if (!images && downloaded.audio) lines.push('当前会话模型不支持图片输入，只下载了音频，未下载画面。')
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

function forDisplay(result) {
  return result.windowTranscript ? { ...result, manifest: { ...result.manifest, transcript: result.windowTranscript, warnings: result.warnings } } : result
}

function otherWarnings(result) {
  return [...new Set(result?.manifest?.warnings ?? [])].filter(w => !w.startsWith('宫格内的小字') && !w.startsWith('语音分段')).slice(0, 5)
}

function routeNotes(result, routed) {
  if (result?.transcribing) return [busyNote(result.transcribing)]
  return result?.reusedTranscript ? ['本次复用已有转写。'] : routed.notes
}

/** 另一次调用正在转写同一个文件，这次没有等它完成。其他进程的转写没有进度可报。 */
function busyNote({ done, total }) {
  return `另一次调用正在转写此文件${total ? `（已完成 ${done}/${total} 段）` : ''}，本次先返回画面和已有文字。稍后用相同参数再次调用，可以获取其余文字。`
}

function readUi(result, info, routed, audio, { canSee = true, frames = 0, grids = 0, video = true, omitted }) {
  const read = audio ? [audio.read] : []
  const notes = [...new Set([...routeNotes(result, routed), ...(audio?.notes ?? []), ...otherWarnings(result)])]
  if (omitted) notes.unshift(omitted.note)
  if (info.metadata.hasVideo && video) read.push(canSee ? { stage: 'frames', state: 'ok', frames, grids } : { stage: 'frames', state: 'skipped', reason: 'text_only' })
  return { read, ...(audio?.coverage ? { coverage: audio.coverage } : {}), ...(notes.length ? { notes } : {}) }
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

/** 正文和卡片使用同一时间段的分段、缺口和失败原因。静音计入覆盖，但没有可搜索的对白。 */
function audioReport(result, routed, window) {
  const overlaps = item => item.end > window.start && (window.end == null || item.start < window.end)
  const transcript = result.manifest?.transcript
  const chunks = (transcript?.chunks ?? []).filter(overlaps)
  const done = chunks.filter(c => c.status === 'ok')
  const failed = chunks.filter(c => c.status === 'failed')
  const segments = (transcript?.segments ?? []).filter(s => overlaps(s) && s.text.trim()).length
  const engines = [...new Map(done.map(c => [c.engine, { id: c.engine, cloud: c.destination !== '本机' }])).values()]
  const used = [...new Set(done.map(c => `${c.engine}（${c.destination}）`))]
  const lines = segments && used.length ? [`文字由 ${used.join('、')} 转写`] : []
  const notes = [...(result.asrRouteNotes ?? [])]
  const missing = missingAudio(result, window)
  const pending = routed.transcribe && missing.length ? pendingRanges(transcript, window.start, window.end) : []
  const missingSeconds = missing.reduce((sum, range) => sum + (range.end - range.start), 0)
  if (missing.length) {
    const seconds = value => Number(value.toFixed(3))
    const times = missing.map(r => `${seconds(r.start)}–${seconds(r.end)} 秒`).join('、')
    notes.push(`未转写的音轨：${times}，共 ${seconds(missingSeconds)} 秒。`)
    if (failed.length) {
      const reason = [...new Set(failed.map(c => c.error || '原因未记录'))].slice(0, 3).join('；')
      notes.push(`有 ${failed.length} 段转写失败（${reason}）`)
      if (/(?:未安装|未找到) speech|speech[^\n]*?(?:ENOENT|No such file)/i.test(reason) && !reason.includes('brew install speech')) notes.push('需经用户批准后运行 brew install speech，再用相同参数重试。')
      else if (pending.length && !reason.includes('再用相同参数调用')) notes.push('请检查转写引擎后重试。')
    }
    const gaps = (transcript?.gaps ?? []).filter(overlaps)
    const details = [...new Set(gaps.filter(g => !failed.some(c => c.start < g.end && g.start < c.end)).map(g => g.reason).filter(Boolean))]
    if (details.length) notes.push(details.join('；'))
    if (gaps.some(g => g.retried) && !pending.length && !failed.length) notes.push('这些时段已重新识别一次，仍没有识别出文字，之后的调用不再自动重新识别。请核对原音轨。')
    else if (!failed.length && routed.transcribe && !result.transcribing) notes.push(pending.length ? '再次调用可继续转写未读取的音轨。' : '未转写的时段过短，请核对原音轨。')
  } else if (!segments && chunks.length && chunks.every(c => c.status === 'silent')) {
    notes.push('该时段为静音，没有对白')
  }
  if (segments && result.manifest?.retryRanges?.some(range => range.borrowed && overlaps(range))) notes.push('文字来自此视频之前的下载，音轨与当前文件不同，时间可能有偏差。')
  const partial = Boolean(missing.length || failed.length || result.processingComplete === false)
  const read = !routed.transcribe && !chunks.length ? { stage: 'transcript', state: 'skipped', reason: 'paused' }
    : { stage: 'transcript', state: partial ? 'partial' : 'ok', engines, segments, failed: failed.length, ...(result.uploadedAudioMinutes > 0 ? { minutes: result.uploadedAudioMinutes } : {}) }
  const total = window.end - window.start
  const covered = total - missingSeconds
  const coverage = Number.isFinite(total) && total > 0 ? { unit: 'second', done: Math.min(total, Math.max(0, covered)), total } : undefined
  return { lines: [...lines, ...notes], notes, read, coverage, missing, pending, partial }
}

function spending(result) {
  if (result.uploadedAudioMinutes > 0) return [`本次向 ${result.asrUploadDestinations.join('、')} 上传 ${result.uploadedAudioMinutes.toFixed(2)} 分钟音频，转写估算 ${result.estimatedAsrCostYuan.toFixed(4)} 元。`]
  return result.estimatedCostYuan > 0 ? [`云端费用约 ${result.estimatedCostYuan.toFixed(4)} 元（${(result.destinations ?? []).join('、')}）`] : []
}

function remaining(result, excerpt, more, audio) {
  const lines = []
  const line = truncated(excerpt, more)
  if (line) lines.push(line)
  if (result.files?.markdown) lines.push(`${result.files.transcript ? `转写稿底稿：${result.files.transcript}；` : ''}时间轴：${result.files.markdown}；字幕文件：${result.files.srt}`)
  if (result.processingComplete === false && !result.transcribing && !audio?.missing?.length && !result.asrRouteNotes?.length) lines.push('还有未处理完的部分，再次调用 look 会继续处理')
  return [...lines, ...otherWarnings(result)]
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
 * @returns {{text:string,omittedChars:number,totalChars:number,resume?:number,row?:number,lastSecond?:number}} 截取的文字、未返回的字数和续读位置。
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
  return { ...excerpt, resume, lastSecond: Math.floor(items.at(-1).segment.start), ...(nextRow > 1 ? { row: nextRow } : {}) }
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

function transcriptOptions({ engine, language } = {}) {
  return (engine ? `, engine=${JSON.stringify(engine)}` : '') + (language ? `, language=${JSON.stringify(language)}` : '')
}

/** 续读只移动起点，保留原请求的终点。位置只能写整秒，最后不足一秒仍有新句时向上取整，zoom 会按实际时长截取。
 * @returns {{at:string,line:string,next:string}|undefined} 没有截断或不知道从哪里接着读时为 undefined。
 */
function continuation(target, excerpt, window, limit, preview) {
  if (excerpt.resume === undefined) return undefined
  const from = Math.floor(excerpt.resume)
  const end = Number.isFinite(window.end) ? Math.floor(window.end) : excerpt.lastSecond + 1
  const at = formatAnchor({ kind: 'time', start: from, row: excerpt.row, ...(end > from ? { end: Math.max(end, excerpt.lastSecond + 1) } : {}) })
  return {
    at, line: excerpt.row ? `转写文字超过 ${limit} 字，请从 ${clock(from)} 的第 ${excerpt.row} 句继续读取，还有 ${excerpt.omittedChars} 字未返回`
      : `转写文字超过 ${limit} 字，已返回 ${clock(window.start)} 到 ${clock(from)} 的部分，还有 ${excerpt.omittedChars} 字未返回`,
    next: `look_zoom(target=${JSON.stringify(target)}, at='${at}'${transcriptOptions(preview)}) 继续读取 ${clock(from)} 之后的转写`,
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
  return Boolean(manifest?.transcript?.segments?.some(s => s.text.trim()) || manifest?.visual?.some(s => s.text.trim()))
}

function noMatch(query, manifest, hasAudio) {
  if (hasEvidence(manifest)) return manifest.visual?.length ? `已读取的内容中没有与「${query}」匹配的结果` : `「${query}」在已转写的对白中无匹配结果`
  if (!hasAudio) return '视频没有音轨，无法搜索对白。请按时间查看画面。'
  return '没有可供搜索的文字，无法搜索对白'
}

function omittedMatches(located, target, query) {
  if (!located?.omitted) return
  const at = windowAnchor(located.omitted)
  return {
    note: `共找到 ${located.total} 处与「${query}」相关的内容，按时间段数量上限列出 ${located.windows.length} 处。其余匹配位于 ${at}。`,
    next: `look_zoom(target=${JSON.stringify(target)}, at='${at}') 查看未列出的匹配内容`,
  }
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
