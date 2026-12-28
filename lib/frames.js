/** 场景切换与均匀取帧计划；场景解析改写自 NOTICE 指定上游。 */
import { inputOptions } from './paths.js'

/** 场景检测记下的关键帧里，相隔不到这么多秒的只留第一个。全帧内编码（ProRes、MJPEG）每帧都是关键帧，这样限住输出的行数；概览帧之间的间隔远大于这个值。 */
const KEYFRAME_GAP_SECONDS = 0.5

/** 检测场景切换并记下关键帧时间，失败时明确报告退回均匀抽帧。
 * @param {string} path 已校验媒体副本。
 * @param {object} deps 执行器、配置和信号。
 * @returns {Promise<object>} scenes 切点（keyframe 为 true 的在关键帧上）、keyframes 升序的关键帧时间和 warnings；超过时限时 timedOut 为 true。
 */
export async function detectScenes(path, { run, config, signal, videoStream = 0 }) {
  try {
    // 只解码关键帧时比较的是相邻关键帧，切点按关键帧时间给出；逐帧解码要把整段视频解一遍，是查看视频时最耗时、最耗电的一步。
    const keyOnly = config.frames.sceneFrames !== 'all'
    const decode = keyOnly ? ['-skip_frame', 'nokey'] : []
    // scdet 给每一帧都写分数，所以两路都先筛再打印，长视频的输出才不会超过子进程上限：切点一路只打印切点帧的分数，关键帧一路只打印关键帧的时间。
    const graph = `[0:${videoStream}]scdet=threshold=${config.frames.sceneThreshold},split[cuts][keys];`
      + `[keys]select='key*(isnan(prev_selected_t)+gte(t-prev_selected_t,${KEYFRAME_GAP_SECONDS}))',metadata=print:key=lavfi.scd.mafd,nullsink;`
      + '[cuts]metadata=select:key=lavfi.scd.time,metadata=print:key=lavfi.scd.score[out]'
    const { stderr } = await run(config.ffmpegPath, ['-nostdin', '-nostats', '-hide_banner', '-v', 'info', ...inputOptions, ...decode, '-i', path, '-filter_complex', graph, '-map', '[out]', '-an', '-f', 'null', '-'], { signal, timeoutMs: config.frames.sceneTimeoutSeconds * 1000, timeoutSetting: 'frames.sceneTimeoutSeconds' })
    // metadata=print 先打一行帧头（带 pts_time），紧接着打筛选的那个键；没有时间戳的帧（NOPTS）不计。
    const cuts = [], keyframes = []; let at = NaN
    for (const line of stderr.split('\n')) {
      const head = line.match(/ pts_time:(\S+)/)
      if (head) { at = Number(head[1]); continue }
      if (!(at >= 0)) continue
      if (line.includes('lavfi.scd.mafd=')) keyframes.push(at)
      const score = line.match(/lavfi\.scd\.score=([\d.]+)/)
      if (score) cuts.push({ time: at, score: Number(score[1]) })
    }
    const known = new Set(keyframes)
    const scenes = cuts.map(cut => ({ ...cut, keyframe: keyOnly || known.has(cut.time) }))
    return { scenes: scenes.sort((a, b) => a.time - b.time), keyframes: [...known].sort((a, b) => a - b), warnings: [] }
  } catch (error) {
    signal?.throwIfAborted()
    const timedOut = error.interruption === 'timeout'
    const reason = timedOut ? `超过 ${config.frames.sceneTimeoutSeconds} 秒未完成，此文件不再重试。需要重新检测时，请调大 frames.sceneTimeoutSeconds。` : error.message
    return { scenes: [], keyframes: [], warnings: [`场景切换检测失败，改用均匀抽帧：${reason}`], ...(timedOut ? { timedOut } : {}) }
  }
}

/** 查每个时间点之前最近的关键帧。只读封装里的数据包标记，不解码，用于没有做场景检测时把均匀帧挪到关键帧上。
 * @param {string} path 已校验媒体副本。
 * @param {number[]} times 计划的取帧时间。
 * @param {object} deps 执行器、配置、信号、画面流编号，以及文件的起始时间 startSec：ffprobe 按文件里的时间戳定位，计划时间从开头算起。
 * @returns {Promise<number[]>} 升序的关键帧时间；查不出时为空，取帧仍按计划时间进行。
 */
export async function keyframesBefore(path, times, { run, config, signal, videoStream = 0, startSec = 0 }) {
  try {
    const { stdout } = await run(config.ffprobePath, ['-v', 'error', ...inputOptions, '-select_streams', String(videoStream), '-show_entries', 'format=start_time:packet=pts_time,flags', '-of', 'json',
      '-read_intervals', times.map(time => `${(time + startSec).toFixed(3)}%+#1`).join(','), path], { signal })
    const { packets = [], format } = JSON.parse(stdout)
    // ffprobe 给出文件里的原始时间，取帧的 -ss 从文件的起始时间算起。
    const origin = Number(format?.start_time) || 0
    const found = packets.filter(packet => packet.flags?.startsWith('K')).map(packet => Number(packet.pts_time) - origin).filter(time => time >= 0)
    return [...new Set(found)].sort((a, b) => a - b)
  } catch {
    signal?.throwIfAborted()
    return []
  }
}

/** sorted 里第一个不小于 value 的下标。 */
function lowerBound(sorted, value) {
  let low = 0, high = sorted.length
  while (low < high) { const mid = (low + high) >> 1; if (sorted[mid] < value) low = mid + 1; else high = mid }
  return low
}

/** 把均匀帧挪到它和相邻两帧中点之间、离它最近的关键帧上；首尾和场景切点不挪，时间正好是关键帧的也标上 keyframe。
 * 每帧只在自己和相邻两帧的中点之间找，所以帧的先后不变，两帧不会挪到同一个关键帧上。
 * @param {object[]} frames 按时间排列的帧计划。
 * @param {number[]} keyframes 升序的关键帧时间。
 * @returns {object[]} 帧计划，在关键帧上的带 keyframe。
 */
function snapToKeyframes(frames, keyframes) {
  return frames.map((frame, i) => {
    const at = lowerBound(keyframes, frame.time), around = [keyframes[at - 1], keyframes[at]]
    if (around.some(time => Math.abs(time - frame.time) < 1e-6)) return { ...frame, keyframe: true }
    if (frame.source !== 'uniform' || i === 0 || i === frames.length - 1) return frame
    const low = (frames[i - 1].time + frame.time) / 2, high = (frame.time + frames[i + 1].time) / 2
    const near = around.filter(time => time > low && time < high)
    if (!near.length) return frame
    return { ...frame, time: near.reduce((a, b) => Math.abs(b - frame.time) < Math.abs(a - frame.time) ? b : a), keyframe: true }
  })
}

/** 关键帧时间向上取整到毫秒：取帧的 -ss 早于关键帧哪怕不到一毫秒，ffmpeg 也会从前一个关键帧解码起。先换成整数微秒，避开浮点误差进位。 */
const keyframeMillis = time => Math.ceil(Math.round(time * 1e6) / 1000) / 1000
/** 末帧时间向下取整到毫秒：末帧按时长减一个画面间隔算，向上进位就落在最后一帧之后，ffmpeg 解码到文件末尾才报错，要换时间再抽一次。 */
const endMillis = time => Math.floor(Math.round(time * 1e6) / 1000) / 1000

/** 首尾必留，至少三分之二名额按时间均匀分布；场景切点按分数从高到低最多占其余名额，切点不够时剩下的名额也并进均匀分布。给了关键帧时，均匀帧挪到附近的关键帧上。
 * 抽一帧要从前一个关键帧解码到取帧时间，取在关键帧上只解码这一帧。
 * @param {number|null} duration 时长。
 * @param {object[]} scenes 场景切点；keyframe 为 true 的在关键帧上。
 * @param {number} count 帧数预算。
 * @param {number} endPadding 末帧距结尾的秒数。
 * @param {number[]} keyframes 升序的关键帧时间；空数组表示不挪。
 * @returns {object[]} 按时间排列的帧计划；keyframe 为 true 的帧在关键帧上，时间向上取整到毫秒；末帧向下取整，其余四舍五入。
 */
export function planFrames(duration, scenes, count, endPadding = 0.001, keyframes = []) {
  if (!Number.isInteger(count) || count < 1) throw Error('帧数必须是正整数')
  if (duration == null || !Number.isFinite(duration) || duration <= 0) return [{ time: 0, source: 'uniform' }]
  const last = Math.max(0, duration - endPadding)
  const n = Math.min(count, Math.max(1, Math.floor(duration * 1000)))
  const minUniform = Math.min(n, Math.max(2, Math.ceil(n * 2 / 3)))
  const cuts = []
  for (const shot of [...scenes].sort((a, b) => b.score - a.score)) {
    if (cuts.length >= n - minUniform) break
    if (shot.time > 0 && shot.time < last && !cuts.some(cut => Math.abs(cut.time - shot.time) < 0.001)) cuts.push(shot)
  }
  const uniform = n - cuts.length
  const frames = Array.from({ length: uniform }, (_, i) => ({ time: uniform === 1 ? 0 : i * last / (uniform - 1), source: 'uniform' }))
  // 和均匀帧相差不到 1 毫秒的切点不再单独占一帧。
  for (const shot of cuts) if (!frames.some(f => Math.abs(f.time - shot.time) < 0.001)) frames.push({ time: shot.time, source: 'scene', ...(shot.keyframe ? { keyframe: true } : {}) })
  frames.sort((a, b) => a.time - b.time)
  const planned = keyframes.length ? snapToKeyframes(frames, keyframes) : frames
  const millis = (f, i) => f.keyframe ? keyframeMillis(f.time) : i === planned.length - 1 ? endMillis(f.time) : Math.round(f.time * 1000) / 1000
  return planned.map((f, i) => ({ ...f, time: millis(f, i) }))
}

/** 取帧的候选 -ss 时间，按尝试顺序排列：原值在前；时间取整上舍或音轨比画面长会落在最后一帧之后，先回退取整的毫秒，再回退一个画面间隔；不小于 0，重复的去掉。
 * @param {number} time 计划的取帧时间。
 * @param {number} frameStepSeconds 一个画面间隔的秒数。
 * @returns {number[]} 候选时间。
 */
export function frameSeekTimes(time, frameStepSeconds) {
  if (!Number.isFinite(time) || time <= 0) return [Math.max(0, time)]
  return [...new Set([time, Math.max(0, time - 0.002), Math.max(0, time - frameStepSeconds)])]
}

/** 计算 9×8 灰度像素的 64 位 dHash。
 * @param {Uint8Array} pixels 按行排列的 72 个像素。
 * @returns {string} 十六进制哈希。
 */
export function differenceHash(pixels) {
  let bits = 0n
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) bits = (bits << 1n) | BigInt(pixels[row * 9 + col] > pixels[row * 9 + col + 1])
  return bits.toString(16).padStart(16, '0')
}

/** 去重用的灰度缩略图尺寸。缩小时每个像素是一小块原图的平均，压缩噪点被抹平，换了一个数字这样的局部改动还留得下来。 */
export const FRAME_SIGNATURE = { width: 128, height: 72 }

/** 数两张缩略图里灰度差超过 pixelDelta 的像素。
 * @param {string|undefined} a base64 的灰度像素。
 * @param {string|undefined} b base64 的灰度像素。
 * @param {number} pixelDelta 灰度差超过多少算这个像素变了。
 * @returns {number} 变了的像素个数；缺缩略图或两张大小不同时返回 Infinity，当作不同的帧。
 */
export function changedPixels(a, b, pixelDelta) {
  const x = Buffer.from(a ?? '', 'base64'), y = Buffer.from(b ?? '', 'base64')
  if (!x.length || x.length !== y.length) return Infinity
  let count = 0
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - y[i]) > pixelDelta) count++
  return count
}

/** 去掉中间和已保留的某一帧看不出区别的帧，首尾即使相同也保留。
 * @param {object[]} frames 已按时间排序的帧，带 thumb（FRAME_SIGNATURE 大小的灰度缩略图）。
 * @param {{pixelDelta:number,maxChangedPixels:number}} limits 变了的像素不超过 maxChangedPixels 个就算重复。
 * @returns {object} 保留与丢弃的帧。
 */
export function deduplicateFrames(frames, { pixelDelta, maxChangedPixels }) {
  const kept = [], dropped = []
  for (const [index, frame] of frames.entries()) {
    if (index !== 0 && index !== frames.length - 1 && kept.some(f => changedPixels(f.thumb, frame.thumb, pixelDelta) <= maxChangedPixels)) dropped.push({ time: frame.time, reason: '相似帧去重' })
    else kept.push(frame)
  }
  return { frames: kept, dropped }
}

/** 计算帧间及首尾未观察区间的最大长度。
 * @param {object[]} frames 帧时间点。
 * @param {number|null} duration 媒体时长。
 * @returns {number|null} 最大盲区秒数，未知时长返回 null。
 */
export function maximumBlindSpot(frames, duration) {
  if (duration == null) return null
  const times = [0, ...frames.map(f => f.time).filter(t => t >= 0 && t <= duration), duration].sort((a, b) => a - b)
  return Math.max(0, ...times.slice(1).map((t, i) => t - times[i]))
}

/** 校验并生成放大窗口中的取帧时间。
 * @param {object} args 开始、结束和帧数。
 * @param {number|null} duration 时长。
 * @param {number} maximum 配置的帧数上限。
 * @returns {object[]} 帧时间点。
 */
export function zoomTimes(args, duration, maximum) {
  const { start } = args, end = args.end ?? start
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || duration != null && (start >= duration || end > duration)) throw Error('放大时间窗口无效')
  const count = args.frames ?? (end === start ? 1 : Math.min(maximum, Math.ceil(end - start) + 1))
  if (!Number.isInteger(count) || count < 1 || count > maximum) throw Error(`放大帧数必须为 1–${maximum}`)
  return Array.from({ length: end === start ? 1 : count }, (_, i) => ({ time: count === 1 ? start : start + (end - start) * i / (count - 1), source: 'zoom' }))
}
