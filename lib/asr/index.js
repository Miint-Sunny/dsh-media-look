/** 语音引擎的覆盖检查和幻觉提示，不静默删除素材。 */

/** 识别一次，原生时间覆盖不足时重切尾部并重跑一次。
 * @param {object} engine ASR 引擎。
 * @param {object} request 音轨路径、分段、信号和引擎参数。
 * @param {object} options 音频 I/O、绝对静音区间、允许尾差及可选的本机速度记录。
 * @returns {Promise<object>} 段内时间结果与未覆盖区间。
 */
export async function transcribeWithCoverage(engine, request, { io, silence = [], toleranceSeconds, speed }) {
  async function transcribe(segment) {
    const started = performance.now()
    const result = await engine.transcribe(segment)
    if (speed && engine.location === 'local') {
      segment.signal?.throwIfAborted()
      const units = (segment.chunk.end - segment.chunk.start) / 60
      try { await speed.record({ engine:engine.id, model:segment.config.model, ms:performance.now()-started, units }, segment.signal) }
      catch {
        segment.signal?.throwIfAborted()
        result.warnings ??= []
        result.warnings.push('本次本机转写速度未能保存。')
      }
    }
    return result
  }
  const result = await transcribe(request)
  result.warnings ??= []; result.gaps ??= []
  if (result.timing !== 'model') return result
  const duration = request.chunk.end - request.chunk.start
  let voicedEnd = request.chunk.end
  for (const span of [...silence].sort((a, b) => b.start - a.start)) if (span.end >= voicedEnd && span.start < voicedEnd) voicedEnd = Math.max(request.chunk.start, span.start)
  voicedEnd -= request.chunk.start
  // 开始时间不早于分段末尾的句子随后会丢弃（见 offsetTranscript），不算覆盖。
  const kept = () => result.segments.filter(s => s.start < duration)
  const before = kept()
  let covered = Math.max(0, ...before.map(s => s.end))
  // 一句都没识别出来时，从头重跑的是同一段音频，不重跑；缺失区间由 runAsrChain 记录。
  if (before.length && (voicedEnd - covered > toleranceSeconds || result.truncated && covered < voicedEnd)) {
    const restart = covered
    try {
      const retry = await io.withAudio(request.audioPath, { start: restart, end: duration, audioStream: 0 }, audioPath => transcribe({ ...request, audioPath, chunk: { ...request.chunk, start: request.chunk.start + restart } }), request.signal)
      result.segments.push(...retry.segments.map(s => ({ ...s, start: s.start + restart, end: s.end + restart, ...(s.speaker ? { speaker: 'r1:' + s.speaker } : {}) })))
      result.warnings.push('结尾部分没有全部识别，已重新切分并重新转写一次；重新转写部分的说话人单独编号，可能与之前某个编号是同一人。', ...(retry.warnings ?? []))
      if (retry.cost) result.cost = sumCost(result.cost, retry.cost)
      covered = Math.max(covered, ...kept().map(s => s.end))
    } catch (error) {
      request.signal?.throwIfAborted()
      result.warnings.push('尾部重新转写失败，保留原有识别结果。')
      if (error.estimatedCost) result.cost = sumCost(result.cost, error.estimatedCost)
    }
    if (voicedEnd - covered > toleranceSeconds) result.gaps.push({ start: covered, end: voicedEnd, reason: '模型提前结束，重新转写后仍未覆盖' })
  }
  return result
}

const normalize = text => text.replace(/[\p{P}\p{S}\p{Z}\s]/gu, '').toLowerCase()
const seconds = value => `${Math.round(value * 10) / 10} 秒`

/** 按句给出可核查的幻觉提示：长而稀疏的句子标「疑似音乐」，相邻分段里重复的同一句标「疑似重复」。
 * 只看本次识别的分段；只有整段文字的引擎，一段就是一句。
 * @param {object[]} segments 媒体绝对时间的句子，带 chunk 编号。
 * @param {object} options 疑似音乐的最短句长、文字密度阈值和疑似重复的最短字数。
 * @returns {string[]} 警告，不改变识别文字。
 */
export function speechWarnings(segments, { musicMinSeconds, musicCharsPerSecond, repeatMinChars = 4 }) {
  const warnings = []
  for (const s of segments) {
    const duration = s.end - s.start
    if (duration > musicMinSeconds && Array.from(normalize(s.text)).length / duration < musicCharsPerSecond) warnings.push(`疑似音乐：${seconds(s.start)}–${seconds(s.end)} 识别文字密度较低，请核对原音轨。`)
  }
  const firstStart = new Map()
  for (const s of segments) if (!firstStart.has(s.chunk) || s.start < firstStart.get(s.chunk)) firstStart.set(s.chunk, s.start)
  const chunks = [...firstStart.keys()].sort((a, b) => firstStart.get(a) - firstStart.get(b))
  for (let i = 1; i < chunks.length; i++) {
    const previous = new Map(segments.filter(s => s.chunk === chunks[i - 1]).map(s => [normalize(s.text), s]))
    for (const s of segments.filter(s => s.chunk === chunks[i])) {
      const key = normalize(s.text), earlier = previous.get(key)
      if (earlier && Array.from(key).length >= repeatMinChars) warnings.push(`疑似重复：「${Array.from(s.text.trim()).slice(0, 20).join('')}」在 ${seconds(earlier.start)} 和 ${seconds(s.start)} 的相邻分段里重复出现，已保留供核对。`)
    }
  }
  return warnings
}

/** 按明确配置的顺序尝试引擎；取消和 offlineOnly 均不允许绕行。
 * @param {object[]} engines 主引擎和显式 fallback。
 * @param {object} request 当前音轨分段请求。
 * @param {object} deps 配置、静音区间、I/O。可选的 turns 是按引擎 id 排队的限额，排队时间不计入本机速度；可选的 rejected 记下本次转写中拒绝了密钥的引擎和原因，其余分段不再向它们提交。
 * @returns {Promise<object>} 实际引擎及其结果。
 */
export async function runAsrChain(engines, request, { config, io, silence, speed, turns, rejected }) {
  const failures = [], failedDestinations = new Set()
  let failedCost
  for (const engine of engines) {
    request.signal?.throwIfAborted()
    if (config.offlineOnly && engine.location !== 'local') throw Error('已开启“仅本地处理”，不能改用云端引擎')
    if (config.router?.runLocation === 'local' && engine.location !== 'local') throw Error('语音转写的运行位置设置为“只用本机”，不能改用云端引擎。')
    try {
      const turn = turns?.get(engine.id) ?? (work => work())
      const result = await turn(async () => {
        request.signal?.throwIfAborted()
        if (rejected?.has(engine.id)) throw Error(rejected.get(engine.id))
        return transcribeWithCoverage(engine, { ...request, config: config.asr[engine.id] }, { io, silence, toleranceSeconds:config.audio.coverageToleranceSeconds, speed })
      })
      // 开始时间不早于分段末尾的句子随后由 offsetTranscript 丢弃：只有这种句子时，这一段同样没有文字，也记缺失区间。
      const duration = request.chunk.end - request.chunk.start
      if (!result.segments.some(s => s.start < duration) && !result.gaps?.length) {
        const late = result.segments.length > 0
        result.gaps = [{ start: 0, end: duration, reason: late ? '识别文字都在分段音频结束之后' : '有声分段未返回识别文字' }]
        result.warnings.push(late ? '有声分段识别出的句子时间都超出该段末尾，已记录缺失区间。' : '有声分段未返回文字，已记录缺失区间。')
      }
      if (failures.length) result.warnings.push(`已改用备用引擎：${failures.join('；')} → ${engine.id}`)
      return { ...result, ...(failedCost ? { cost: sumCost(result.cost, failedCost) } : {}), ...(failedDestinations.size ? { failedDestinations: [...failedDestinations] } : {}), engine: engine.id, model: engine.model ?? config.asr[engine.id].model, location: engine.location }
    } catch (error) {
      request.signal?.throwIfAborted()
      if (error.keyRejected) rejected?.set(engine.id, error.message)
      failures.push(`${engine.id}（${error.message}）`)
      if (error.estimatedCost) failedCost = sumCost(failedCost, error.estimatedCost)
      if (error.destination) failedDestinations.add(error.destination)
    }
  }
  const error = Error(failures.join('；'))
  if (failedCost) error.estimatedCost = failedCost
  if (failedDestinations.size) error.destinations = [...failedDestinations]
  throw error
}

function sumCost(a, b) { return { estimatedYuan: (a?.estimatedYuan ?? 0) + b.estimatedYuan, audioMinutes: (a?.audioMinutes ?? 0) + b.audioMinutes, basis: 'configured-rate' } }
