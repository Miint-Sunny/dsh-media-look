import test from 'node:test'
import assert from 'node:assert/strict'
import { FRAME_SIGNATURE, differenceHash, deduplicateFrames, maximumBlindSpot, zoomTimes } from '../lib/frames.js'
import { gridLayout, validateRegion } from '../lib/grids.js'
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

test('相对裁剪坐标和放大窗口拒绝越界及非有限数值', () => {
  assert.deepEqual(validateRegion({x:0.1,y:0.2,width:0.5,height:0.6}),{x:0.1,y:0.2,width:0.5,height:0.6})
  for(const region of [{x:-1,y:0,width:1,height:1},{x:0.8,y:0,width:0.5,height:1},{x:0,y:0,width:NaN,height:1}])assert.throws(()=>validateRegion(region))
  assert.deepEqual(zoomTimes({start:10,end:12,frames:3},20,9).map(f=>f.time),[10,11,12])
  assert.throws(()=>zoomTimes({start:30},20,9),/时间/)
  assert.throws(()=>zoomTimes({start:0,frames:100},20,9),/帧/)
})

test('attach 在纯文本模型、离线模式或超出图片限额时拒绝', () => {
  assert.throws(()=>assertAttachAllowed({inputModalities:['text']},{maxImagesPerMessage:20},1,false),/图片/)
  assert.throws(()=>assertAttachAllowed({inputModalities:['text','image']},{maxImagesPerMessage:20},21,false),/上限/)
  assert.throws(()=>assertAttachAllowed({inputModalities:['image']},{maxImagesPerMessage:20},1,true),/offlineOnly/)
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
