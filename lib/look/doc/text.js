/** 本地文本和字幕的解码、章节与时间位置。 */
import { open } from 'node:fs/promises'
import { LookError } from '../errors.js'
import { simplified, traditional, japanese } from './common-chars.js'
import { formatAnchor } from '../anchor.js'

/** 文本和字幕不需要供外部程序读取的文件副本。 */
export const textExtensions = ['md','txt','log','json']
export const subtitleExtensions = ['vtt','srt','ass']
export const textByteLimit = config=>Math.floor((config?.doc?.maxUnzippedMB ?? 512)*1e6)

const candidates = [['gb18030', simplified], ['big5', traditional], ['shift_jis', japanese]]

function checkBytes(size, config) {
  if (size > textByteLimit(config))
    throw new LookError('too_large','文本超过 doc.maxUnzippedMB 的解析字节上限。')
}

/** 文件描述符上的实际大小通过校验后才分配读取缓冲区。 */
export async function readTextBytes(path,config,{signal}={}) {
  signal?.throwIfAborted()
  const handle=await open(path,'r')
  try {
    checkBytes((await handle.stat()).size,config)
    return await handle.readFile({signal})
  } finally { await handle.close() }
}

/** BOM 和严格 UTF-8 优先，其余候选按非 ASCII 正文中的常用字比例排序。 */
export function detectEncoding(bytes, {truncated=false} = {}) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { encoding: 'utf-8', score: 1, bom: true }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: 'utf-16le', score: 1, bom: true }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: 'utf-16be', score: 1, bom: true }
  let best = { encoding: 'utf-8', score: 0 }
  for (const [encoding, chars] of [['utf-8'], ...candidates]) {
    let text
    try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes, {stream:truncated}) } catch { continue }
    if (encoding === 'utf-8') return { encoding, score: 1 }
    let matched = 0, total = 0
    for (const char of text) {
      if (char <= '~' || /[\p{P}\p{Z}]/u.test(char)) continue
      total++
      if (chars.has(char)) matched++
      else if (encoding === 'shift_jis' && /[ｦ-ﾟ]/u.test(char)) matched += 0.35
    }
    const score = matched / (total || 1)
    if (score > best.score) best = { encoding, score }
  }
  return best
}

/** 低于门槛的输入使用 UTF-8 替代字符，并保留给读者的提示。 */
export function decodeText(bytes, { config, truncated=false } = {}) {
  checkBytes(bytes.byteLength,config)
  const detected = detectEncoding(bytes,{truncated})
  const uncertain = detected.score < (config?.doc?.encodingMinScore ?? 0.6)
  const encoding = uncertain ? 'utf-8' : detected.encoding
  return { text: new TextDecoder(encoding).decode(bytes,{stream:truncated}), encoding, score: detected.score,
    warnings: uncertain ? ['无法确定编码，可能存在乱码。'] : [] }
}

function chunkLines(lines, size) {
  const parts = []
  let group = [], count = 0, first = 0
  function flush(last) {
    if (!group.length) return
    const anchor = 'sec' + (parts.length + 1)
    parts.push({ anchor, label: '第 ' + (parts.length + 1) + ' 段（第 ' + (first + 1) + '–' + (last + 1) + ' 行）', text: group.join('\n') })
    group = []; count = 0
  }
  for (const [i, line] of lines.entries()) {
    if (group.length && count + line.length + 1 > size) flush(i - 1)
    let offset = 0
    while (line.length - offset > size) {
      let end = offset + size
      if (/[\uD800-\uDBFF]/.test(line[end - 1])) end = end - offset === 1 ? end + 1 : end - 1
      first = i; group.push(line.slice(offset, end)); flush(i); parts.at(-1).continues = true; offset = end
    }
    if (!group.length) first = i
    count += (group.length ? 1 : 0) + line.length - offset
    group.push(line.slice(offset))
  }
  flush(lines.length - 1)
  return parts
}

function sections(lines, size) {
  const parts = [], parents = []
  let fence, current, preface = []
  for (const line of lines) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (mark && !fence) fence = mark[1]
    else if (mark && mark[1][0] === fence?.[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined
    const heading = !fence && /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
    if (!heading) {
      ;(current?.lines ?? preface).push(line)
      continue
    }
    if (!parts.length && preface.some(line => line.trim())) parts.push({ anchor: 'sec1', level: 1, label: '前言', lines: preface })
    while (parents.length && parents.at(-1).level >= heading[1].length) parents.pop()
    const parent = parents.at(-1)
    const anchor = parent ? parent.anchor + '.' + ++parent.children : 'sec' + (Number(parts.at(-1)?.anchor.split('.')[0].slice(3) ?? 0) + 1)
    current = { anchor, level: heading[1].length, label: heading[2], lines: [], children: 0 }
    parts.push(current); parents.push(current)
  }
  if (!parts.length) return chunkLines(lines, size)
  return parts.map(({ anchor, level, label, lines }) => ({ anchor, level, label, text: lines.join('\n').trimEnd() }))
}

function clockValue(stamp) {
  const fields = stamp.replace(',', '.').split(':').map(Number)
  return fields.reduce((n, field) => n * 60 + field, 0)
}

/** 字幕时间单位为秒，可含小数。ASS 正文字段允许逗号。 */
export function parseSubtitles(text, ext) {
  const cues = []
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  function cue(from, to, body) {
    const start = clockValue(from), end = clockValue(to)
    if (end > start && body.trim()) cues.push({ start, end, text: body.trim() })
  }
  if (ext.replace(/^\./, '').toLowerCase() === 'ass') {
    let events = false
    let fields = ['layer','start','end','style','name','marginl','marginr','marginv','effect','text']
    for (const line of text.split('\n')) {
      if (/^\[.*\]/.test(line)) { events = /^\[Events\]/i.test(line); continue }
      if (!events) continue
      if (/^Format:/i.test(line)) { fields = line.slice(7).toLowerCase().split(',').map(s => s.trim()); continue }
      if (!/^Dialogue:/i.test(line) || fields.at(-1) !== 'text') continue
      const values = line.slice(9).trimStart().split(',')
      const from = values[fields.indexOf('start')], to = values[fields.indexOf('end')]
      if (![from,to].every(s => /^\d+:[0-5]\d:[0-5]\d\.\d{2}$/.test(s))) continue
      const body = values.slice(fields.length - 1).join(',').replace(/\{[^}]*\}/g,'').replace(/\\[Nn]/g,'\n').replace(/\\h/g,' ')
      cue(from,to,body)
    }
  } else {
    for (const block of text.split(/\n[ \t]*\n/)) {
      const lines = block.trim().split('\n')
      if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(lines[0])) continue
      const i = lines[0].includes('-->') ? 0 : 1
      const match = /^((?:\d+:[0-5]\d|\d+):[0-5]\d[.,]\d{3})\s+-->\s+((?:\d+:[0-5]\d|\d+):[0-5]\d[.,]\d{3})(?:\s|$)/.exec(lines[i] ?? '')
      if (match) cue(match[1], match[2], lines.slice(i + 1).join('\n').replace(/<\/?(?:b|i|u|v|c|lang|ruby|rt)(?:[ .][^<>]*)?>|<\d[\d:.]+>/gi, ''))
    }
  }
  return cues.sort((a,b)=>a.start-b.start)
}

/** 读取 UTF 或东亚旧编码文件。节位置与时间位置可直接传给 look_zoom。 */
export function readText(bytes, { ext = 'txt', config, sourceBytes=bytes.byteLength } = {}) {
  ext = ext.replace(/^\./,'').toLowerCase()
  bytes=bytes.subarray(0,textByteLimit(config))
  const truncated=sourceBytes>bytes.byteLength
  const { text, encoding, score, warnings } = decodeText(bytes, { config, truncated })
  if(truncated) warnings.push('超过 doc.maxUnzippedMB，只读取前 '+bytes.byteLength+' 字节，还有 '+(sourceBytes-bytes.byteLength)+' 字节未读取；末尾只保留完整字符。')
  const size = config?.doc?.textChunkChars ?? 3000
  let parts
  if (subtitleExtensions.includes(ext)) {
    parts = parseSubtitles(text, ext).map(cue => {
      const anchor = formatAnchor({kind:'time', start:Math.floor(cue.start), end:Math.ceil(cue.end)})
      return { anchor, label: anchor, ...cue }
    })
    if(!parts.length) warnings.push('没有解析到有效字幕，请检查时间码和字幕格式。')
  } else if (ext === 'json') {
    let formatted = text
    try {
      const value = JSON.parse(text)
      // 只在回写不会改变任何词法单元时美化。字符串内的空白、重复键和数字写法都要保留。
      const compact = text.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token.startsWith('"') ? token : '')
      if (compact === JSON.stringify(value)) formatted = JSON.stringify(value, null, 2)
    } catch { warnings.push('JSON 格式不完整，保留原文。') }
    if (formatted.length > size) warnings.push('JSON 较长，概览仅显示节选。')
    parts = [{ anchor:'sec1', label:'JSON', text:formatted }]
  } else parts = sections(text.replace(/\r\n?/g, '\n').split('\n'), size)
  return { kind: subtitleExtensions.includes(ext) ? 'subtitle' : 'text', title: parts[0]?.label ?? '', meta:{ encoding, score, truncated },
    outline:parts.map(({ anchor, label, level }) => ({ anchor, label, level:level ?? 1 })), parts, warnings }
}
