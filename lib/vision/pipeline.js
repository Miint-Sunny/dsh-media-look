/** 抽帧、宫格和放大处理，共用媒体缓存与帧清单。 */
import { cacheKey } from '../cache.js'
import { mapSettled } from '../process.js'
import { FRAME_SIGNATURE, planFrames, deduplicateFrames, maximumBlindSpot, zoomTimes } from '../frames.js'
import { validateRegion } from '../grids.js'

/** 一个画面间隔的秒数；探测不到帧率时按 0.1 秒算。 */
const frameStep = stream => stream.fps ? 1 / stream.fps : 0.1

/** 把取帧记录并进清单的帧列表，同一时间、同一区域的替换旧记录，按时间排列。
 * @param {object[]} list 清单里的帧，就地修改。
 * @param {object[]} records 新的取帧记录。
 * @returns {object[]} list。
 */
export function upsertFrames(list, records) {
  for (const record of records) {
    const at = list.findIndex(f => f.time === record.time && JSON.stringify(f.region) === JSON.stringify(record.region))
    if (at < 0) list.push(record); else list[at] = record
  }
  return list.sort((a, b) => a.time - b.time)
}

/** 有界的视觉处理流水线：抽帧、拼宫格和放大，图片作为附件交给调用方的模型，不另外调用视觉模型（所以结果里的费用恒为 0、目的地恒为空）。 */
export class VisualPipeline {
  constructor({ config, cache, io, host }) { Object.assign(this, { config, cache, io, host }) }
  async frames(state, times, options) {
    const stream = state.metadata.videoStreams[0]
    options = { ...options, videoStream: stream.index }
    // 画面间隔由文件本身决定，不进缓存键。
    const seek = { ...options, frameStepSeconds: frameStep(stream) }
    return mapSettled(times, this.config.frames.concurrency, async frame => {
      state.scope.signal?.throwIfAborted()
      const key = cacheKey(state.source.sha256, 'frame', { time: frame.time, quality: this.config.frames.quality, signature: FRAME_SIGNATURE, ...options })
      const image = await this.cache.remember(key, () => this.io.frame(state.source.localPath, frame.time, { ...seek, keyframe: frame.keyframe === true }, state.scope.signal))
      return { ...frame, ...image, path: await this.io.saveImage(state.source.sha256, key, image), ...(options.region ? { region: options.region } : {}) }
    })
  }
  recordFrames(state, frames, grid = null) {
    const records = frames.map((frame, index) => ({ time: frame.time, source: frame.source, path: frame.path, ...(grid == null ? {} : { grid, cell: index + 1 }), ...(frame.region ? { region: frame.region } : {}) }))
    upsertFrames(state.manifest.frames, records)
    state.newFrames?.push(...records)
  }
  /** 场景切点。超过 frames.sceneMaxMinutes 的视频不检测：要解码全部关键帧，而切点最多只占三分之一的帧。
   * 超时的结果按当时的时限记下，时限没有调大就不再重试。 */
  async scenes(state, duration) {
    const { sceneThreshold, sceneFrames, sceneMaxMinutes, sceneTimeoutSeconds } = this.config.frames
    const { sha256, localPath } = state.source, stream = state.metadata.videoStreams[0].index
    // version 2 起结果里带关键帧时间。
    const params = { version: 2, threshold: sceneThreshold, frames: sceneFrames, stream }
    const sceneKey = cacheKey(sha256, 'scenes', params), timeoutKey = cacheKey(sha256, 'scenes-timeout', params)
    const known = await this.cache.get(sceneKey)
    if (known) return known
    if (duration > sceneMaxMinutes * 60) return { scenes: [], keyframes: [], warnings: [] }
    const stopped = await this.cache.get(timeoutKey)
    if (stopped?.seconds >= sceneTimeoutSeconds) return { scenes: [], keyframes: [], warnings: stopped.warnings }
    const { timedOut, ...found } = await this.io.scenes(localPath, state.scope.signal, stream)
    if (timedOut) await this.cache.put(timeoutKey, { seconds: sceneTimeoutSeconds, warnings: found.warnings })
    else if (!found.warnings.length) await this.cache.put(sceneKey, found)
    return found
  }
  /** 概览的取帧计划。没有场景检测给出的关键帧时，只查计划时间附近的关键帧。 */
  async planOverview(state, count) {
    const stream = state.metadata.videoStreams[0], duration = stream.durationSec ?? state.metadata.durationSec
    const { scenes, keyframes, warnings } = await this.scenes(state, duration)
    const plan = snap => planFrames(duration, scenes, count, frameStep(stream), snap)
    if (this.config.frames.overviewFrames !== 'keyframes') return { times: plan([]), warnings }
    if (keyframes?.length) return { times: plan(keyframes), warnings }
    const times = plan([]).map(frame => frame.time)
    const key = cacheKey(state.source.sha256, 'overview-keyframes', { times, stream: stream.index })
    let nearby = await this.cache.get(key)
    if (!nearby) {
      nearby = await this.io.keyframes(state.source.localPath, times, state.scope.signal, stream.index, state.metadata.startSec ?? 0)
      // 没有查到时可能是一时失败，下次再查。
      if (nearby.length) await this.cache.put(key, nearby)
    }
    return { times: plan(nearby), warnings }
  }
  async overview(state, plan) {
    const { times, warnings } = await this.planOverview(state, plan.frames)
    state.manifest.warnings = state.manifest.warnings.filter(w=>!w.startsWith('场景切换检测失败')&&!/^宫格 \d+ 描述失败/.test(w))
    state.manifest.warnings.push(...warnings)
    state.scope.progress?.({ stage: 'frames' })
    const picked = await this.frames(state, times, { maxEdge: this.config.frames.gridCell, region: null })
    const { frames, dropped } = deduplicateFrames(picked, { pixelDelta: this.config.frames.dedupePixelDelta, maxChangedPixels: this.config.frames.dedupeMaxChangedPixels })
    if (dropped.length) state.manifest.warnings.push(`已去除 ${dropped.length} 帧重复画面；对应时间：${dropped.map(f=>f.time).join(', ')} 秒。`)
    const grids = []
    const gridTotal = Math.ceil(frames.length / 9)
    for (let start = 0; start < frames.length; start += 9) {
      state.scope.progress?.({ stage: 'grids', done: start / 9, total: gridTotal })
      const group = frames.slice(start, start + 9)
      const key = cacheKey(state.source.sha256, 'grid', { layoutVersion: 2, frames: group.map(f=>({time:f.time,hash:f.hash})), config: this.config.frames })
      const image = await this.cache.remember(key, () => this.io.grid(group))
      const path = await this.io.saveImage(state.source.sha256, key, image)
      grids.push({ ...image, path, frames: group.map((f,i)=>({cell:i+1,time:f.time})) })
      this.recordFrames(state, group, grids.length - 1)
    }
    state.manifest.warnings.push('宫格内的小字不能作为可靠读字结果；需要时用 look_zoom 放大对应时间段。')
    const attachments = await this.host.attachImages(grids, state.scope)
    return { grids: grids.map(({base64:_base64,...grid})=>grid), attachments, processingComplete: true, estimatedCostYuan: 0, destinations: [], maximumVisualBlindSpotSeconds: maximumBlindSpot(frames, state.metadata.durationSec), droppedFrames: dropped }
  }
  async zoom(state, args) {
    if (!state.metadata.hasVideo) throw Error('该媒体没有视频画面')
    const region = validateRegion(args.region)
    const stream = state.metadata.videoStreams[0]
    const duration = stream.durationSec ?? state.metadata.durationSec
    const times = zoomTimes(args, duration, this.config.frames.maxZoomFrames)
    const last = duration == null ? Infinity : Math.max(0, duration - frameStep(stream))
    for (const frame of times) frame.time = Math.min(frame.time, last)
    await this.host.assertAttach(state.scope, times.length, 'zoom')
    const frames = await this.frames(state, times, { maxEdge: this.config.frames.zoomMaxEdge, region: region ?? null })
    this.recordFrames(state, frames)
    const attachments = await this.host.attachImages(frames, state.scope)
    // visual 是空数组：service.zoom 据此取画面节选（此时为空），不取对白节选。
    return { frames: frames.map(({base64:_base64,hash:_hash,thumb:_thumb,...f})=>f), attachments, visual: [], processingComplete: true, estimatedCostYuan: 0, destinations: [], maximumVisualBlindSpotSeconds: maximumBlindSpot(state.manifest.frames, state.metadata.durationSec) }
  }
}
