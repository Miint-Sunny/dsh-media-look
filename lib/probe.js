/** ffprobe 媒体流摘要；改写自 NOTICE 指定的 dsh-video-lens。 */
import { inputOptions } from './paths.js'

const finite = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value)
const ratio = value => { const [n, d] = String(value).split('/').map(Number); return Number.isFinite(n / d) ? n / d : null }

/** 探测媒体元信息。
 * @param {string} path 已校验的私有媒体副本。
 * @param {object} deps 子进程执行器、配置、取消信号和可选的已核对文件描述符。
 * @returns {Promise<object>} 规范化摘要。
 */
export async function probeMedia(path, { run, config, signal, fd }) {
  const input = fd === undefined ? inputOptions : ['-protocol_whitelist', 'fd', ...inputOptions.slice(2), '-fd', '3']
  const options = fd === undefined ? { signal } : { signal, extraFds: [fd] }
  const { stdout } = await run(config.ffprobePath, ['-v', 'error', ...input, '-print_format', 'json', '-show_format', '-show_streams', fd === undefined ? path : 'fd:'], options)
  return summarizeProbe(JSON.parse(stdout))
}

/** 将 ffprobe JSON 转为稳定字段。
 * @param {object} probe ffprobe 原始响应。
 * @returns {object} 时长、文件和音轨的起始时间（文件内的时间戳）、音视频和字幕流。
 */
export function summarizeProbe(probe) {
  if (!probe || !Array.isArray(probe.streams)) throw Error('ffprobe 未返回媒体流')
  const streams = probe.streams
  const duration = finite(probe.format?.duration)
  const durationSec = duration != null && duration >= 0 ? duration : null
  const base = s => ({ index: s.index, codec: s.codec_name ?? null, language: s.tags?.language ?? null })
  const videoStreams = streams.filter(s => s.codec_type === 'video' && !s.disposition?.attached_pic).map(s => ({ ...base(s), width: s.width, height: s.height, fps: ratio(s.avg_frame_rate), durationSec: finite(s.duration) }))
  const audioStreams = streams.filter(s => s.codec_type === 'audio').map(s => ({ ...base(s), sampleRate: finite(s.sample_rate), channels: s.channels ?? null, startSec: finite(s.start_time) }))
  const subtitleStreams = streams.filter(s => s.codec_type === 'subtitle').map(base)
  if (!videoStreams.length && !audioStreams.length) throw Error('文件没有音视频流')
  return { durationSec, startSec: finite(probe.format?.start_time), container: probe.format?.format_name ?? null, videoStreams, audioStreams, subtitleStreams, hasAudio: !!audioStreams.length, hasVideo: !!videoStreams.length }
}
