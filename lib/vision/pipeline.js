/** 抽帧、宫格和放大处理，共用媒体缓存与帧清单。 */
import { cacheKey } from '../cache.js'
import { mapSettled } from '../process.js'
import { FRAME_SIGNATURE, planFrames, deduplicateFrames, maximumBlindSpot, zoomTimes } from '../frames.js'
import { validateRegion } from '../grids.js'

/** 一个画面间隔的秒数；探测不到帧率时按 0.1 秒算。 */
const frameStep = stream => stream.fps ? 1 / stream.fps : 0.1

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
    for (const [index, frame] of frames.entries()) {
      const record = { time: frame.time, source: frame.source, path: frame.path, ...(grid == null ? {} : { grid, cell: index + 1 }), ...(frame.region ? { region: frame.region } : {}) }
      const at = state.manifest.frames.findIndex(f => f.time === record.time && JSON.stringify(f.region) === JSON.stringify(record.region))
      if (at < 0) state.manifest.frames.push(record); else state.manifest.frames[at] = record
    }
    state.manifest.frames.sort((a, b) => a.time - b.time)
  }
  async overview(state, plan) {
    await this.host.assertAttach(state.scope, plan.grids)
    // version 2 起结果里带关键帧时间。
    const sceneKey = cacheKey(state.source.sha256, 'scenes', { version: 2, threshold: this.config.frames.sceneThreshold, frames: this.config.frames.sceneFrames, stream: state.metadata.videoStreams[0].index })
    let scenes = await this.cache.get(sceneKey)
    if (scenes === undefined) {
      scenes = await this.io.scenes(state.source.localPath, state.scope.signal, state.metadata.videoStreams[0].index)
      if (!scenes.warnings.length) await this.cache.put(sceneKey, scenes)
    }
    state.manifest.warnings = state.manifest.warnings.filter(w=>!w.startsWith('场景切换检测失败')&&!/^宫格 \d+ 描述失败/.test(w))
    state.manifest.warnings.push(...scenes.warnings)
    const stream = state.metadata.videoStreams[0]
    const duration = stream.durationSec ?? state.metadata.durationSec
    const times = planFrames(duration, scenes.scenes, plan.frames, frameStep(stream), this.config.frames.overviewFrames === 'keyframes' ? scenes.keyframes : [])
    state.scope.progress?.({ stage: 'frames' })
    const picked = await this.frames(state, times, { maxEdge: this.config.frames.gridCell, region: null })
    const { frames, dropped } = deduplicateFrames(picked, { pixelDelta: this.config.frames.dedupePixelDelta, maxChangedPixels: this.config.frames.dedupeMaxChangedPixels })
    if (dropped.length) state.manifest.warnings.push(`已去重 ${dropped.length} 帧；丢弃时间：${dropped.map(f=>f.time).join(', ')} 秒。`)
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
    await this.host.assertAttach(state.scope, times.length)
    const frames = await this.frames(state, times, { maxEdge: this.config.frames.zoomMaxEdge, region: region ?? null })
    this.recordFrames(state, frames)
    const attachments = await this.host.attachImages(frames, state.scope)
    // visual 是空数组：service.zoom 据此取画面节选（此时为空），不取对白节选。
    return { frames: frames.map(({base64:_base64,hash:_hash,thumb:_thumb,...f})=>f), attachments, visual: [], processingComplete: true, estimatedCostYuan: 0, destinations: [], maximumVisualBlindSpotSeconds: maximumBlindSpot(state.manifest.frames, state.metadata.durationSec) }
  }
}
