import test from 'node:test'
import assert from 'node:assert/strict'
import { FRAME_SIGNATURE, differenceHash, deduplicateFrames, maximumBlindSpot, zoomTimes } from '../lib/frames.js'
import { gridLayout, renderGrid, validateRegion } from '../lib/grids.js'
import { assertAttachAllowed } from '../lib/vision/index.js'

test('dHash 记 9×8 灰度图里相邻像素的明暗关系', () => {
  assert.equal(differenceHash(Uint8Array.from({ length: 72 }, (_, i) => i % 9)), '0000000000000000')
  assert.equal(differenceHash(Uint8Array.from({ length: 72 }, (_, i) => 9 - i % 9)), 'ffffffffffffffff')
})

test('去重只去掉缩略图上看不出变化的帧：小块改动保留，噪点不算，首尾总保留', () => {
  const { width, height } = FRAME_SIGNATURE
  const thumb = change => { const pixels = new Uint8Array(width * height).fill(200); change(pixels); return Buffer.from(pixels).toString('base64') }
  const plain = thumb(() => {})
  const noisy = thumb(pixels => { for (let i = 0; i < pixels.length; i++) pixels[i] += i % 7 - 3 })
  const digit = thumb(pixels => { for (const row of [30, 31, 32]) for (const col of [60, 61]) pixels[row * width + col] = 60 })
  const faint = thumb(pixels => { pixels[100] = 180 })
  const frames = [plain, noisy, digit, faint, plain].map((value, time) => ({ time, thumb: value }))
  const strict = deduplicateFrames(frames, { pixelDelta: 24, maxChangedPixels: 0 })
  assert.deepEqual(strict.frames.map(f => f.time), [0, 2, 4])
  assert.deepEqual(strict.dropped, [{ time: 1, reason: '相似帧去重' }, { time: 3, reason: '相似帧去重' }])
  assert.deepEqual(deduplicateFrames(frames, { pixelDelta: 24, maxChangedPixels: 6 }).frames.map(f => f.time), [0, 4])
  const unknown = [{ time: 0, thumb: plain }, { time: 1 }, { time: 2, thumb: 'AAAA' }, { time: 3, thumb: plain }]
  assert.deepEqual(deduplicateFrames(unknown, { pixelDelta: 24, maxChangedPixels: 0 }).frames.map(f => f.time), [0, 1, 2, 3])
})

test('宫格固定最多 3×3，格号与时间一一对应', () => {
  const cells = gridLayout([{ time: 1.25 }, { time: 63.5 }], 320, 32)
  assert.deepEqual(cells.map(c=>[c.cell,c.x,c.y,c.label]), [[1,0,0,'1  00:00:01.250'],[2,320,0,'2  00:01:03.500']])
  assert.throws(() => gridLayout(Array(10).fill({time:0}),320,32), /9/)
  assert.equal(maximumBlindSpot([{time:0},{time:10},{time:60}],100),50)
  assert.equal(maximumBlindSpot([{time:0}],null),null)
})

test('宫格渲染直接向 sharp.composite 传递原始像素，不编码中间 PNG，并保留标签越界校验', async () => {
  const frames = [
    { base64: Buffer.from('f1').toString('base64'), width: 640, height: 360, time: 1.25 },
    { base64: Buffer.from('f2').toString('base64'), width: 640, height: 360, time: 63.5 },
  ]
  const config = { gridCell: 320, labelHeight: 32, labelFontSize: 18, fontFamily: 'Arial', gridQuality: 85 }
  function spySharp({ labelWidth = 140, labelHeight = 20 } = {}) {
    const calls = { png: 0, raw: 0, texts: [], composites: null, jpeg: null, canvas: null }
    let frameIndex = 0
    const sharp = input => {
      if (Buffer.isBuffer(input)) {
        const channels = frameIndex++ === 0 ? 3 : 4
        let size
        const pipe = {
          resize(w, h) { size = { width: w, height: h }; return pipe },
          png() { calls.png++; return pipe },
          raw() { calls.raw++; return pipe },
          async toBuffer(opts) {
            assert.equal(opts?.resolveWithObject, true)
            return { data: Buffer.from([channels]), info: { width: size.width, height: size.height, channels } }
          },
        }
        return pipe
      }
      if (input?.text) {
        calls.texts.push(input.text)
        const pipe = {
          png() { calls.png++; return pipe },
          raw() { calls.raw++; return pipe },
          async toBuffer(opts) {
            assert.equal(opts?.resolveWithObject, true)
            return { data: Buffer.from([4, 255]), info: { width: labelWidth, height: labelHeight, channels: 4 } }
          },
        }
        return pipe
      }
      calls.canvas = input?.create
      const pipe = {
        composite(layers) { calls.composites = layers; return pipe },
        jpeg(opts) { calls.jpeg = opts; return pipe },
        async toBuffer() { return Buffer.from('jpeg-out') },
      }
      return pipe
    }
    return { sharp, calls }
  }

  const ok = spySharp()
  const out = await renderGrid(frames, config, ok.sharp)
  assert.deepEqual(out, Buffer.from('jpeg-out'))
  assert.equal(ok.calls.png, 0)
  assert.equal(ok.calls.raw, 4)
  assert.deepEqual(ok.calls.jpeg, { quality: 85 })
  assert.deepEqual(ok.calls.canvas, { width: 960, height: (180 + 32) * 3, channels: 3, background: '#101214' })
  assert.equal(ok.calls.texts.length, 2)
  for (const text of ok.calls.texts) {
    assert.equal(text.rgba, true)
    assert.equal(text.font, 'Arial 18')
    assert.equal(Object.hasOwn(text, 'fontfile'), false)
  }
  assert.deepEqual(ok.calls.composites.map(({ raw, left, top }) => ({ raw, left, top })), [
    { raw: { width: 320, height: 180, channels: 3 }, left: 0, top: 0 },
    { raw: { width: 140, height: 20, channels: 4 }, left: 8, top: 186 },
    { raw: { width: 320, height: 180, channels: 4 }, left: 320, top: 0 },
    { raw: { width: 140, height: 20, channels: 4 }, left: 328, top: 186 },
  ])

  const wide = spySharp({ labelWidth: 305, labelHeight: 20 })
  await assert.rejects(renderGrid(frames, config, wide.sharp), /时间码超出标签区域/)
  const tall = spySharp({ labelWidth: 140, labelHeight: 33 })
  await assert.rejects(renderGrid(frames, config, tall.sharp), /时间码超出标签区域/)
})

test('相对裁剪坐标和放大窗口拒绝越界及非有限数值', () => {
  assert.deepEqual(validateRegion({x:0.1,y:0.2,width:0.5,height:0.6}),{x:0.1,y:0.2,width:0.5,height:0.6})
  for(const region of [{x:-1,y:0,width:1,height:1},{x:0.8,y:0,width:0.5,height:1},{x:0,y:0,width:NaN,height:1}])assert.throws(()=>validateRegion(region))
  assert.deepEqual(zoomTimes({start:10,end:12,frames:3},20,9).map(f=>f.time),[10,11,12])
  assert.throws(()=>zoomTimes({start:30},20,9),/时间/)
  assert.throws(()=>zoomTimes({start:0,frames:100},20,9),/帧/)
})

test('附图检查模型能力和图片上限，开启仅本地处理后仍可附图', () => {
  assert.throws(()=>assertAttachAllowed({inputModalities:['text']},{maxImagesPerMessage:20},1,false),/图片/)
  assert.throws(()=>assertAttachAllowed({inputModalities:['text','image']},{maxImagesPerMessage:20},21,false),/上限/)
  assert.doesNotThrow(()=>assertAttachAllowed({inputModalities:['image']},{maxImagesPerMessage:20},1,true))
  assert.doesNotThrow(()=>assertAttachAllowed({inputModalities:['image']},{maxImagesPerMessage:20},4,false))
})

test('DSH 保存附件期间取消时不交付成功结果', async () => {
  const { createDshHost } = await import('../lib/dsh-host.js')
  const controller = new AbortController()
  const services = {
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
    attachments: {
      imageLimits: { maxImagesPerMessage: 10 },
      async saveImages(images) {
        controller.abort()
        return images.map((_, index) => ({ id: String(index) }))
      },
    },
  }
  const host = createDshHost({ get: name => services[name] }, { offlineOnly: false })
  const scope = { signal: controller.signal, agent: { session: { requestHeader: () => ({ config: { provider: 'fake', model: 'image' } }) } } }
  await assert.rejects(host.attachImages(Array(6).fill({ base64: 'eA==' }), scope), { name: 'AbortError' })
})
