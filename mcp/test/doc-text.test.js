import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { detectEncoding, decodeText, readText, parseSubtitles } from '../../lib/look/doc/text.js'
import { parseAnchor } from '../../lib/look/anchor.js'

test('旧编码文字解码为原始正文', async () => {
  for (const [file, encoding, text] of [
    ['gbk.txt', 'gb18030', '中国的文字，这是一个测试。我们使用简体中文阅读文件。'],
    ['big5.txt', 'big5', '臺灣的文字，這是一個測試。我們使用繁體中文閱讀檔案。'],
    ['sjis.txt', 'shift_jis', '日本語の文章です。これはテストです。学校で本を読みます。'],
  ]) {
    const bytes = await readFile(new URL('./fixtures/doc/' + file, import.meta.url))
    assert.equal(detectEncoding(bytes).encoding, encoding)
    assert.ok(detectEncoding(bytes).score >= 0.6)
    assert.equal(decodeText(bytes).text, text)
  }
})

test('BOM 和严格 UTF-8 优先于旧编码', () => {
  const examples = [
    [Buffer.from('ASCII'), 'utf-8', 'ASCII'],
    [Buffer.from('你好 🦉'), 'utf-8', '你好 🦉'],
    [Buffer.from('\ufeff中文'), 'utf-8', '中文'],
    [Buffer.from([0xff, 0xfe, 0x2d, 0x4e]), 'utf-16le', '中'],
    [Buffer.from([0xfe, 0xff, 0x4e, 0x2d]), 'utf-16be', '中'],
  ]
  for (const [bytes, encoding, text] of examples) {
    assert.equal(detectEncoding(bytes).encoding, encoding)
    assert.equal(readText(bytes, { ext: 'txt' }).parts[0].text, text)
  }
  assert.match(readText(Buffer.from([0x81]), { ext: 'txt' }).warnings.join(), /无法确定编码/)
})

test('Markdown 标题形成可照抄的层级，代码围栏中的 # 留在正文', () => {
  const doc = readText(Buffer.from('# 一\n正文\n### 子\n内容\n\x60\x60\x60\n# code\n\x60\x60\x60\n## 二\n末尾\n# 三'), { ext: 'md' })
  assert.deepEqual(doc.outline.map(x => x.anchor), ['sec1', 'sec1.1', 'sec1.2', 'sec2'])
  assert.match(doc.parts[1].text, /# code/)
  assert.equal(doc.parts[3].label, '三')
})

test('纯文本按行分段并说明范围，单行也受字符预算限制', () => {
  const doc = readText(Buffer.from('第一行\n第二行\n第三行\n第四行'), { ext: 'log', config: { doc: { textChunkChars: 7 } } })
  assert.deepEqual(doc.parts.map(x => x.text), ['第一行\n第二行', '第三行\n第四行'])
  assert.match(doc.parts[1].label, /第 3–4 行/)
  const long = readText(Buffer.from('🦉'.repeat(20)), { ext: 'txt', config: { doc: { textChunkChars: 8 } } })
  assert.equal(long.parts.map(x => x.text).join(''), '🦉'.repeat(20))
  assert.ok(long.parts.every(x => x.text.length <= 8))
})

test('JSON 格式化并明确截断，坏 JSON 仍可读取正文', () => {
  assert.match(readText(Buffer.from('{"a":1}'), { ext: 'json' }).parts[0].text, /\n  "a": 1\n/)
  assert.ok(readText(Buffer.from('{"a":"long value"}'), { ext: 'json', config: { doc: { textChunkChars: 8 } } }).warnings.length)
  assert.equal(readText(Buffer.from('{bad'), { ext: 'json' }).parts[0].text, '{bad')
})

test('SRT VTT ASS 保留毫秒时间和多行正文，样式和元数据不进入字幕', () => {
  const srt = '\ufeff1\r\n00:00:01,250 --> 00:00:03,500\r\n<b>你好</b>\r\n第二行\r\n'
  const vtt = 'WEBVTT\n\nNOTE ignored\nmetadata\n\ncue\n00:01.250 --> 00:03.500 align:start\n<v 张三>你好</v>\n第二行'
  const ass = '[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.25,0:00:03.50,Default,{\\an8}你好\\N第二行'
  const expected = [{ start: 1.25, end: 3.5, text: '你好\n第二行' }]
  for (const [text, ext] of [[srt, 'srt'], [vtt, 'vtt'], [ass, 'ass']]) {
    assert.deepEqual(parseSubtitles(text, ext), expected)
    const doc = readText(Buffer.from(text), { ext })
    const anchor = parseAnchor(doc.parts[0].anchor)
    assert.ok(anchor.start <= 1.25 && anchor.end >= 3.5)
    assert.equal(doc.parts[0].start, 1.25)
  }
  assert.deepEqual(parseSubtitles('1\n00:90:00,000 --> 00:91:00,000\nbad', 'srt'), [])
  assert.deepEqual(parseSubtitles('[Events]\nDialogue: 0,0:00:04.00,0:00:03.00,Default,,0,0,0,,backwards', 'ass'), [])
})

test('长 JSON 的概览预算不丢弃可搜索和导出的全文',()=>{
  const doc=readText(Buffer.from('{"a":"一个很长的值","tail":"末尾标记"}'),{ext:'json',config:{doc:{textChunkChars:8}}})
  assert.match(doc.parts[0].text,/末尾标记/)
})

test('截在 UTF-16 代理对或 GBK 双字节中间时，只解码完整字符',async()=>{
  const utf16=Buffer.from('\ufeff语🦉末','utf16le')
  const gbk=await readFile(new URL('./fixtures/doc/gbk.txt',import.meta.url))
  for(const [bytes,count,expected] of [[utf16,7,'语'],[gbk,11,'中国的文字']]) {
    const doc=readText(bytes,{ext:'txt',config:{doc:{maxUnzippedMB:count/1e6}}})
    assert.equal(doc.parts[0].text,expected)
    assert.match(doc.warnings.join(' '),new RegExp(count+' 字节'))
    assert.doesNotMatch(doc.warnings.join(' '),/编码认不准/)
  }
})
