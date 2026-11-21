import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAnchor, formatAnchor, formatRegion } from '../../lib/look/anchor.js'

test('位置写法能解析也能原样写回', () => {
  assert.deepEqual(parseAnchor('12:30-13:10'), { kind: 'time', start: 750, end: 790 })
  assert.deepEqual(parseAnchor('1:02:03'), { kind: 'time', start: 3723 })
  assert.deepEqual(parseAnchor('p3-5'), { kind: 'page', start: 3, end: 5 })
  assert.deepEqual(parseAnchor('s5'), { kind: 'slide', index: 5 })
  assert.deepEqual(parseAnchor('sec2.3'), { kind: 'section', path: [2, 3] })
  assert.deepEqual(parseAnchor('img4'), { kind: 'image', index: 4 })
  assert.deepEqual(parseAnchor('Sheet1!A1:F20'), { kind: 'cells', sheet: 'Sheet1', range: 'A1:F20' })
  assert.deepEqual(parseAnchor('p3@0.5,0,0.5,0.4'), { kind: 'page', start: 3, region: { x: 0.5, y: 0, w: 0.5, h: 0.4 } })
  assert.deepEqual(parseAnchor('@0.25,0.25,0.5,0.5'), { kind: 'whole', region: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } })
  for (const text of ['12:30-13:10', 'p3-5', 's5', 'sec2.3', 'img4', 'Sheet1!A1:F20', 'p3@0.5,0,0.5,0.4', '@0.25,0.25,0.5,0.5']) assert.equal(formatAnchor(parseAnchor(text)), text)
})

test('坏的位置写法报 bad_anchor', () => {
  for (const bad of ['', 'p0', '12:70', '13:10-12:30', '@1.2,0,0.5,0.5', '@0.6,0,0.5,0.5', '@0,0,0,0.5', 'x3', 'p3-2', '@0.1,0.2,0.3']) {
    assert.throws(() => parseAnchor(bad), { code: 'bad_anchor' }, bad)
  }
})

test('全角符号和多余空格先规整再解析', () => {
  assert.deepEqual(parseAnchor('＠0.5，0，0.5，0.5'), { kind: 'whole', region: { x: 0.5, y: 0, w: 0.5, h: 0.5 } })
  assert.deepEqual(parseAnchor(' １２：３０－１３：１０ '), { kind: 'time', start: 750, end: 790 })
  assert.deepEqual(parseAnchor('@ 0.5, 0.25, 0.5, 0.5'), { kind: 'whole', region: { x: 0.5, y: 0.25, w: 0.5, h: 0.5 } })
})

test('区域写法最多保留三位小数并去掉尾随的零', () => {
  assert.equal(formatRegion({ x: 0, y: 0.123456, w: 1, h: 0.25 }), '@0,0.123,1,0.25')
})

test('OCR行框在图像边沿的三位小数位置可直接传回 zoom', () => {
  for (const [x,w] of [[0.0625,0.9375],[0.99975,0.00025],[0,0.0002]]) {
    const value=formatAnchor({kind:'page',start:3,region:{x,y:0,w,h:1}})
    const parsed=parseAnchor(value)
    assert.equal(parsed.start,3)
    assert.ok(parsed.region.x<=x && parsed.region.x+parsed.region.w >= x+w-1e-9)
  }
})

test('Numbers 和 Excel 的工作表名在范围和区域位置中原样保留', () => {
  for (const sheet of ['MediaLook - Verification', '报价 — ２０２６', 'a @ b!', '成本 . 统计']) {
    const position = sheet + '!A1:B7'
    assert.equal(formatAnchor(parseAnchor(position)), position)
    assert.equal(parseAnchor(position + '@0,0,1,1').sheet, sheet)
  }
})

test('长节的续段写成 sec2.3#2，#1 和缺节号的写法报错', () => {
  assert.deepEqual(parseAnchor('sec2.3#2'), { kind: 'section', path: [2, 3], chunk: 2 })
  assert.equal(formatAnchor(parseAnchor('SEC1 # 10')), 'sec1#10')
  for (const text of ['sec2#1', 'sec2#0', 'sec#2', 'sec2#']) assert.throws(() => parseAnchor(text), { code: 'bad_anchor' }, text)
})
