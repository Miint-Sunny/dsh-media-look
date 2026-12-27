/** 说话人编号的跨分段对齐。分段有重叠部分（chunk.lead 秒）时，这一段的音频从分段开始前 lead 秒起转写；
 * 结束时间不晚于分段开始的句子是重叠部分，只作对齐依据，不进正文。段内编号是 c<分段编号>:S01，尾部重新转写的是 c<分段编号>:r1:S01。 */

/** 重叠部分的一句和另一段同一时间的一句算作同一句话的最低包含率（字的二元组）。 */
const MIN_SIMILARITY = 0.5
/** 两个编号合并所需的最少依据：同一句话的重叠秒数乘以包含率，累计不少于 1 秒。 */
const MIN_EVIDENCE_SECONDS = 1

/** 同一段音频转写两次，按文字去掉重复部分所需的最短相同字数（去掉标点和空白后连续相同）。 */
const ANCHOR_CHARS = 12
/** 在跨边界那句开头的多少个字里找这串相同的字。 */
const ANCHOR_SEARCH_CHARS = 60
/** 相同的字只在上一段那句估计时间不早于跨边界那句开始前 30 秒的部分里找，免得对上前面重复说过的话。 */
const ANCHOR_SEARCH_SECONDS = 30

/** 相邻分段重叠的秒数：首选引擎标注说话人、而且重叠的两倍短于分段上限时取 overlapSeconds，否则为 0（分段太短时不重叠）。
 * 转写分段和仅探测的预计（lib/plan.js）共用这一条。
 * @param {boolean} speakers 首选引擎是否标注说话人。
 * @param {number} chunkSeconds 分段上限，含备用引擎里最短的。
 * @param {number} overlapSeconds 配置的重叠秒数（audio.speakerOverlapSeconds）。
 * @returns {number} 实际重叠的秒数。
 */
export function speakerOverlap(speakers, chunkSeconds, overlapSeconds) {
  return speakers && overlapSeconds * 2 < chunkSeconds ? overlapSeconds : 0
}

const normalize = text => text.replace(/[\p{P}\p{S}\p{Z}\s]/gu, '').toLowerCase()

/** 原文在第 count 个有效字（normalize 后保留的字）之前和之后的两部分。 */
function splitAtChars(text, count) {
  let seen = 0, offset = 0
  for (const char of text) {
    if (normalize(char)) {
      if (seen === count) return [text.slice(0, offset), text.slice(offset)]
      seen += 1
    }
    offset += char.length
  }
  return [text, '']
}

/** 上一段那句和跨边界那句转写了同一段音频时，上一段那句从重复部分开始的有效字位置；文字对不上时为 undefined。 */
function duplicateStart(previous, crossing) {
  const before = Array.from(normalize(previous.text)), after = Array.from(normalize(crossing.text))
  const joined = before.join('')
  const span = previous.end - previous.start
  const earliest = span > 0 ? Math.floor(before.length * Math.max(0, (crossing.start - ANCHOR_SEARCH_SECONDS - previous.start) / span)) : 0
  for (let skip = 0; skip + ANCHOR_CHARS <= Math.min(after.length, ANCHOR_SEARCH_CHARS); skip++) {
    const found = joined.lastIndexOf(after.slice(skip, skip + ANCHOR_CHARS).join(''))
    if (found < 0) continue
    const at = Array.from(joined.slice(0, found)).length
    if (at >= earliest) return Math.max(0, at - skip)
  }
  return undefined
}

/** 文字的字二元组；不足两个字时取整段文字。 */
function bigrams(text) {
  const chars = Array.from(normalize(text))
  if (chars.length < 2) return new Set(chars.length ? [chars[0]] : [])
  const grams = new Set()
  for (let i = 1; i < chars.length; i++) grams.add(chars[i - 1] + chars[i])
  return grams
}

/** 较短一方的二元组有多少出现在另一方里。 */
function containment(a, b) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  if (!small.size) return 0
  let shared = 0
  for (const gram of small) if (large.has(gram)) shared += 1
  return shared / small.size
}

/** 段内编号的作用域：c3:S01 的是 c3，c3:r1:S01 的是 c3:r1。同一作用域里的不同编号是不同的人。
 * 引擎自己的编号里可以有冒号，例如 Gemini 的 c3:spk:0，作用域仍是 c3。
 * @param {string} label 段内编号。
 * @returns {string} 作用域。
 */
export function speakerScope(label) {
  return /^c\d+(?::r\d+(?=:))?/.exec(label)?.[0] ?? label.slice(0, label.lastIndexOf(':'))
}

/** 把一个分段的句子拆成正文和重叠部分。跨过分段开始的句子是完整的，留在正文，由 stitchBoundaries 去掉上一段截断的半句。
 * @param {object[]} segments 这一段的句子，媒体绝对时间。
 * @param {{start:number,lead?:number}} chunk 分段。
 * @returns {{main:object[],lead:object[]}} 正文和重叠部分。
 */
export function splitLead(segments, chunk) {
  if (!chunk.lead) return { main: segments, lead: [] }
  const main = [], lead = []
  for (const segment of segments) (segment.end <= chunk.start ? lead : main).push(segment)
  return { main, lead }
}

/** 去掉分段边界上重复的文字：有重叠部分的分段跨过分段开始的句子是完整的。其他分段中点落在这句开始到分段开始之间，且文字相近时才去掉整句；
 * 开始得更早、结尾伸进这句时间里的句子（一大段独白写成一句时），在这句开头找到一串也出现在它后部的相同文字，就从那里截断，找不到不动。
 * @param {object[]} segments 正文句子。
 * @param {object[]} chunks 分段。
 * @returns {{segments:object[],removed:object[]}} 去掉重复后的正文句子，以及去掉的整句和截下的部分（只作对齐依据）。
 */
export function stitchBoundaries(segments, chunks) {
  const replaced = new Map(), removed = []
  for (const chunk of chunks) {
    if (!chunk.lead) continue
    const crossing = segments.filter(segment => segment.chunk === chunk.index && segment.start < chunk.start)
    if (!crossing.length) continue
    const from = Math.min(...crossing.map(segment => segment.start))
    const first = crossing.find(segment => segment.start === from)
    for (const segment of segments) {
      if (segment.chunk === chunk.index || replaced.has(segment)) continue
      const middle = (segment.start + segment.end) / 2
      if (middle >= from && middle < chunk.start) {
        const grams = bigrams(segment.text)
        if (crossing.some(other => {
          if (other.start >= segment.end) return false
          const full = bigrams(other.text)
          return grams.size <= full.size && containment(grams, full) >= MIN_SIMILARITY
        })) {
          replaced.set(segment, null)
          removed.push(segment)
          continue
        }
      }
      if (!(segment.start < from && segment.end > from)) continue
      const cut = duplicateStart(segment, first)
      if (cut === undefined) continue
      const [kept, tail] = splitAtChars(segment.text, cut)
      replaced.set(segment, normalize(kept) ? { ...segment, end: from, text: kept } : null)
      removed.push({ ...segment, start: from, text: tail })
    }
  }
  if (!replaced.size) return { segments, removed }
  return { segments: segments.flatMap(segment => (replaced.has(segment) ? (replaced.get(segment) ? [replaced.get(segment)] : []) : [segment])), removed }
}

/** 按重叠部分的句子把各段的说话人编号合并成全局编号 S1、S2…，并去掉分段边界上重复的文字（stitchBoundaries）。
 * 依据有三种：重叠部分的句子；有重叠部分的分段里跨过分段开始的句子（上一段截断的半句和它是同一句话）；以前合并时去掉的句子和截下的部分。
 * 依据和另一作用域同一时间的一句文字相近时，两个编号得到「重叠秒数 × 包含率」的依据。每两个作用域之间（不分先后）按依据从多到少一对一合并，
 * 依据不足 MIN_EVIDENCE_SECONDS 的不合并，同一作用域的两个编号不会合并。每个分段的正文最多两个段内编号（两人对话）时，相邻两段各两个编号、
 * 已经对上一对的边界按排除法把剩下的两个也合并（boundaries 里记 inferred: 1），有一段出现第三个编号就整份不推断。全局编号按去掉重复后首次出现的时间排序。
 * 这次去掉的句子和截下的部分并进返回的 leads，以后重新合并时仍是依据。没有分段带重叠部分时保留段内编号，leads 原样返回。
 * @param {object[]} segments 正文句子，按时间排序；speaker 是段内编号，已对齐过的句子段内编号在 localSpeaker。
 * @param {object[]} leads 只作依据的句子（重叠部分和以前去掉的半句），speaker 是段内编号。
 * @param {object[]} chunks 分段，按时间排序。
 * @returns {{segments:object[],leads:object[],alignment?:{boundaries:Array<{at:number,lead:boolean,linked:number,inferred?:number}>}}} 去掉半句、改成全局编号的句子，
 *   加上这次去掉的半句的依据，以及每个相邻分段边界有没有重叠部分、两段之间按依据合并了几个编号、按排除法又合并了几个。
 */
export function alignSpeakers(segments, leads, chunks) {
  const restored = segments.map(({ localSpeaker, ...segment }) => (localSpeaker ? { ...segment, speaker: localSpeaker } : segment))
  const { segments: kept, removed } = stitchBoundaries(restored, chunks)
  const allLeads = [...leads, ...removed]
  if (!chunks.some(chunk => chunk.lead)) return { segments: kept, leads: allLeads }
  const crossing = chunks.filter(chunk => chunk.lead).flatMap(chunk => restored.filter(segment => segment.chunk === chunk.index && segment.start < chunk.start))
  const evidence = [...leads, ...crossing]
  const parent = new Map(), scopes = new Map()
  const find = label => {
    while (parent.get(label) !== label) { parent.set(label, parent.get(parent.get(label))); label = parent.get(label) }
    return label
  }
  const add = label => { if (!parent.has(label)) { parent.set(label, label); scopes.set(label, new Set([speakerScope(label)])) } }
  const union = (a, b) => {
    const rootA = find(a), rootB = find(b)
    if (rootA === rootB) return false
    const scopesA = scopes.get(rootA), scopesB = scopes.get(rootB)
    for (const scope of scopesB) if (scopesA.has(scope)) return false
    parent.set(rootB, rootA)
    for (const scope of scopesB) scopesA.add(scope)
    return true
  }
  for (const segment of restored) if (segment.speaker) add(segment.speaker)
  for (const lead of leads) if (lead.speaker) add(lead.speaker)

  // 依据和句子都可能在两段中的任何一段，按两段的作用域排好先后再累计，同一对编号不管从哪一边比对都算一处。
  const grams = new Map()
  const gramsOf = segment => { if (!grams.has(segment)) grams.set(segment, bigrams(segment.text)); return grams.get(segment) }
  const votes = new Map()
  for (const item of evidence) {
    if (!item.speaker) continue
    for (const segment of restored) {
      if (!segment.speaker || segment === item || segment.end <= item.start || segment.start >= item.end || speakerScope(segment.speaker) === speakerScope(item.speaker)) continue
      const similarity = containment(gramsOf(item), gramsOf(segment))
      if (similarity < MIN_SIMILARITY) continue
      const [a, b] = speakerScope(item.speaker) < speakerScope(segment.speaker) ? [item.speaker, segment.speaker] : [segment.speaker, item.speaker]
      const key = `${a}\n${b}`
      const vote = votes.get(key) ?? { a, b, weight: 0 }
      vote.weight += (Math.min(item.end, segment.end) - Math.max(item.start, segment.start)) * similarity
      votes.set(key, vote)
    }
  }
  const pairs = new Map()
  for (const vote of votes.values()) {
    const key = `${speakerScope(vote.a)}\n${speakerScope(vote.b)}`
    pairs.set(key, [...(pairs.get(key) ?? []), vote])
  }
  const linked = new Map()
  for (const [key, list] of pairs) {
    const usedA = new Set(), usedB = new Set()
    for (const vote of list.sort((x, y) => y.weight - x.weight)) {
      if (vote.weight < MIN_EVIDENCE_SECONDS || usedA.has(vote.a) || usedB.has(vote.b)) continue
      usedA.add(vote.a); usedB.add(vote.b)
      if (union(vote.a, vote.b)) linked.set(key, (linked.get(key) ?? 0) + 1)
    }
  }

  // 两人对话（每个分段的正文最多两个段内编号）：相邻两段各两个编号、已经由依据对上一对时，剩下的两个也是同一个人（常见于主持人在重叠部分没有开口）。
  // 有一段出现第三个编号就整份不推断；一对都没对上的边界也不推断。
  const pairKey = (x, y) => { const [a, b] = [`c${x}`, `c${y}`].sort(); return `${a}\n${b}` }
  const inferred = new Map()
  const own = new Map()
  for (const segment of kept) {
    if (!segment.speaker || speakerScope(segment.speaker) !== `c${segment.chunk}`) continue
    if (!own.has(segment.chunk)) own.set(segment.chunk, new Set())
    own.get(segment.chunk).add(segment.speaker)
  }
  if (own.size > 1 && [...own.values()].every(labels => labels.size <= 2)) {
    for (let i = 1; i < chunks.length; i++) {
      const previous = chunks[i - 1], chunk = chunks[i]
      if (Math.abs(previous.end - chunk.start) > 1e-6) continue
      const a = [...(own.get(previous.index) ?? [])], b = [...(own.get(chunk.index) ?? [])]
      if (a.length !== 2 || b.length !== 2) continue
      const matched = a.flatMap(x => b.filter(y => find(x) === find(y)).map(y => [x, y]))
      if (matched.length !== 1) continue
      const [x, y] = matched[0]
      if (union(a.find(label => label !== x), b.find(label => label !== y))) inferred.set(pairKey(previous.index, chunk.index), 1)
    }
  }

  const first = new Map()
  for (const segment of kept) {
    if (!segment.speaker) continue
    const root = find(segment.speaker)
    if (!first.has(root) || segment.start < first.get(root)) first.set(root, segment.start)
  }
  const names = new Map([...first.entries()].sort((x, y) => x[1] - y[1]).map(([root], index) => [root, `S${index + 1}`]))
  const aligned = kept.map(segment => (segment.speaker ? { ...segment, speaker: names.get(find(segment.speaker)), localSpeaker: segment.speaker } : segment))

  const labelled = new Set(kept.filter(segment => segment.speaker).map(segment => segment.chunk))
  const boundaries = []
  for (let i = 1; i < chunks.length; i++) {
    const previous = chunks[i - 1], chunk = chunks[i]
    if (Math.abs(previous.end - chunk.start) > 1e-6 || !labelled.has(previous.index) || !labelled.has(chunk.index)) continue
    const key = pairKey(previous.index, chunk.index)
    boundaries.push({ at: chunk.start, lead: Boolean(chunk.lead), linked: linked.get(key) ?? 0, ...(inferred.has(key) ? { inferred: inferred.get(key) } : {}) })
  }
  return { segments: aligned, leads: allLeads, alignment: { boundaries } }
}
