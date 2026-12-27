/** 同一个视频可能先后下载成几份文件：纯文字模型只下载音频，换成支持图片的模型后再下载画面。各份的内容哈希不同，这里按链接登记它们的音轨，让它们共用转写。 */
import { cacheKey } from './cache.js'
import { clipRanges, mergeRanges, missingRanges } from './transcript.js'

/** 音轨相对文件开头的开始时间相差不超过这么多秒，才能直接沿用转写里的时间。 */
const MAX_OFFSET_SECONDS = 0.1
/** 每个链接登记的文件数上限，超过时去掉最早的。 */
const MAX_FILES = 10
/** 画面和失败分段的说明，不随转写带到另一份文件。 */
const NOT_SHARED = /^(?:场景切换检测失败|宫格|已去重 |语音分段|语音识别未完成)/

const listKey = url => cacheKey('', 'shared-audio', { url })
const sameTrack = (a, b) => Boolean(a?.hash) && a.hash === b?.hash && Math.abs(a.offset - b.offset) <= MAX_OFFSET_SECONDS
const hasText = transcript => Boolean(transcript?.segments.some(segment => segment.text.trim()))
const unread = (transcript, end) => missingRanges(transcript, 0, end, 0).reduce((sum, range) => sum + range.end - range.start, 0)

/** 把一份转写放到另一份文件上，时间不变。超出时长的部分截掉；两份文件的时长相差零点几秒很常见，原来已经转写到结尾的，多出来的部分记为静音。 */
function fitTranscript(transcript, from, to) {
  const chunks = clipRanges(transcript.chunks, to, Infinity), end = Math.max(0, ...chunks.map(chunk => chunk.end))
  if (end < to && end >= from) chunks.push({ index: Math.max(...chunks.map(chunk => chunk.index)) + 1, start: end, end: to, status: 'silent' })
  return { ...transcript, chunks, segments: clipRanges(transcript.segments, to, Infinity), gaps: clipRanges(transcript.gaps ?? [], to, Infinity) }
}

/** 下载文件之间的转写共用。只读写缓存，不改下载登记；下载的文件到期删除后，登记和转写仍可使用。 */
export class SharedAudio {
  constructor({ cache, io }) { Object.assign(this, { cache, io }) }
  /** 这份文件的音轨：压缩数据的哈希与封装格式无关，相同时就是同一条音轨。算不出来时按不同的音轨处理。 */
  async track({ source, metadata, scope }) {
    const [stream] = metadata.audioStreams
    try {
      const hash = await this.cache.remember(cacheKey(source.sha256, 'audio-track', { stream: stream.index }), () => this.io.audioTrack(source.localPath, stream.index, scope.signal))
      return { hash, offset: (stream.startSec ?? 0) - (metadata.startSec ?? 0) }
    } catch {
      scope.signal?.throwIfAborted()
      return {}
    }
  }
  async list(url) { return (await this.cache.get(listKey(url)))?.files ?? [] }
  /** 登记这份文件的音轨；已经登记过的，更新登记的保留时间。
   * @param {object} state 正在处理的下载文件。
   * @returns {Promise<string>} 音轨相同的几份文件里最早登记的一份的哈希，它们转写时共用这一把锁。
   */
  async register(state) {
    const { source: { sha256 }, owned: { url }, scope } = state, track = await this.track(state)
    const files = await this.io.withLock('shared-audio', scope.signal, async () => {
      const known = (await this.list(url)).filter(file => file.sha256 !== sha256 || sameTrack(file, track))
      const next = known.some(file => file.sha256 === sha256) ? known : [...known, { sha256, ...track }].slice(-MAX_FILES)
      await this.cache.put(listKey(url), { files: next })
      return next
    })
    return files.find(file => sameTrack(file, track))?.sha256 ?? sha256
  }
  /** 在同一个视频的其他文件里，找一份比 current 更完整的转写。音轨相同的优先；没有相同的，而且 current 还没有文字时，才用音轨不同的。
   * @param {object} state 正在处理的下载文件。
   * @param {object|undefined} current 这份文件自己的转写。
   * @returns {Promise<{transcript:object,retryRanges?:object[],warnings:string[]}|undefined>} 可以写进清单的转写。音轨不同时整段标为 borrowed，仍要重新转写。
   */
  async find(state, current) {
    const { source, metadata: { durationSec: end }, owned } = state
    const files = (await this.list(owned.url)).filter(file => file.sha256 !== source.sha256)
    if (!files.length) return
    const track = await this.track(state)
    let best
    for (const file of files) {
      const other = await this.cache.get(cacheKey(file.sha256, 'manifest', { version: 1 })), same = sameTrack(file, track)
      if (!other?.transcript || other.retryRanges?.some(range => range.borrowed) || !same && hasText(current)) continue
      const transcript = fitTranscript(other.transcript, other.source.durationSec, end), missing = unread(transcript, end)
      if (missing >= unread(current, end) || best && (best.same && !same || best.same === same && best.missing <= missing)) continue
      const retryRanges = same ? mergeRanges(0, end, other.retryRanges ?? []) : [{ start: 0, end, borrowed: true }]
      best = { same, missing, transcript, ...(retryRanges.length ? { retryRanges } : {}), warnings: other.warnings.filter(line => !NOT_SHARED.test(line)) }
    }
    return best
  }
}
