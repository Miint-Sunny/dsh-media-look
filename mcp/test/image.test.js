import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { loadImage, overview, region } from '../../lib/look/image.js'

const { image: imageConfig, budget } = createConfig(Schema).resolveConfig({}).look
const noRun = async () => { throw Error('sips should not run') }

async function fixture(bytes, name = 'x.png') {
  const dir = await tempDir('media-look-image-')
  const realPath = join(dir, name)
  await writeFile(realPath, bytes)
  return { file: { realPath, size: bytes.length }, tmpDir: dir }
}

const solid = (width, height, background, channels = 3) => sharp({ create: { width, height, channels, background } })

async function pixel(data, x, y) {
  const { data: raw, info } = await sharp(data).raw().toBuffer({ resolveWithObject: true })
  const offset = (Math.floor(y) * info.width + Math.floor(x)) * info.channels
  return [...raw.subarray(offset, offset + 3)]
}

async function load(bytes, name, options = {}) {
  const { file, tmpDir } = await fixture(bytes, name)
  return loadImage(file, { sharp, run: options.run ?? noRun, tmpDir, image: { ...imageConfig, ...options.image } })
}

test('透明底的图铺成白底', async () => {
  const square = await solid(40, 40, '#000000').png().toBuffer()
  const bytes = await solid(100, 100, { r: 0, g: 0, b: 0, alpha: 0 }, 4).composite([{ input: square, left: 30, top: 30 }]).png().toBuffer()
  const result = await overview(await load(bytes, 'alpha.png'), { sharp, image: imageConfig, budget })
  assert.deepEqual(await pixel(result.images[0].data, 1, 1), [255, 255, 255])
  assert.deepEqual(await pixel(result.images[0].data, 50, 50), [0, 0, 0])
})

test('按 EXIF 方向转正', async () => {
  const bytes = await solid(400, 200, '#ff0000').jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const loaded = await load(bytes, 'rotated.jpg')
  assert.equal(loaded.meta.width, 200)
  assert.equal(loaded.meta.height, 400)
  const result = await overview(loaded, { sharp, image: imageConfig, budget })
  assert.equal(result.images[0].width, 200)
  assert.equal(result.images[0].height, 400)
})

test('大图缩到长边 1568 和 160 万像素以内', async () => {
  const bytes = await solid(4000, 3000, '#336699').jpeg().toBuffer()
  const result = await overview(await load(bytes, 'big.jpg'), { sharp, image: imageConfig, budget })
  const [image] = result.images
  assert.ok(image.width * image.height <= 1600000)
  assert.ok(Math.max(image.width, image.height) <= 1568)
  assert.equal(image.mimeType, 'image/jpeg')
  assert.ok(result.notes.some(note => note.includes('4000×3000')))
})

test('PNG 截图仍输出 PNG', async () => {
  const bytes = await solid(800, 600, '#eeeeee').png().toBuffer()
  const result = await overview(await load(bytes, 'shot.png'), { sharp, image: imageConfig, budget })
  assert.equal(result.images[0].mimeType, 'image/png')
  assert.equal(result.images[0].anchor, '@0,0,1,1')
})

test('长截图给缩略全图加分段', async () => {
  const bytes = await solid(1080, 8000, '#ffffff').png().toBuffer()
  const result = await overview(await load(bytes, 'long.png'), { sharp, image: imageConfig, budget })
  assert.ok(result.images.length <= budget.lookImages)
  assert.equal(result.images[0].anchor, '@0,0,1,1')
  for (const image of result.images.slice(1)) assert.match(image.anchor, /^@0,[\d.]+,1,[\d.]+$/)
  assert.ok(result.tiles.length > result.images.length - 1)
  const spans = result.tiles.map(anchor => anchor.slice(1).split(',').map(Number)).map(([, y, , h]) => [y, y + h])
  assert.equal(spans[0][0], 0)
  assert.ok(spans.at(-1)[1] >= 0.999)
  for (let index = 1; index < spans.length; index++) assert.ok(spans[index][0] <= spans[index - 1][1])
})

test('区域放大取到对应的那一块', async () => {
  const square = color => solid(100, 100, color).png().toBuffer()
  const bytes = await solid(200, 200, '#000000').composite([
    { input: await square('#ff0000'), left: 0, top: 0 },
    { input: await square('#00ff00'), left: 100, top: 0 },
    { input: await square('#0000ff'), left: 0, top: 100 },
    { input: await square('#ffffff'), left: 100, top: 100 },
  ]).png().toBuffer()
  const loaded = await load(bytes, 'quad.png')
  const bottomRight = await region(loaded, { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, { sharp, image: imageConfig })
  assert.deepEqual(await pixel(bottomRight.data, bottomRight.width / 2, bottomRight.height / 2), [255, 255, 255])
  assert.equal(bottomRight.anchor, '@0.5,0.5,0.5,0.5')
  assert.ok(bottomRight.width <= 100 * imageConfig.maxUpscale)
  const topLeft = await region(loaded, { x: 0, y: 0, w: 0.5, h: 0.5 }, { sharp, image: imageConfig })
  assert.deepEqual(await pixel(topLeft.data, topLeft.width / 2, topLeft.height / 2), [255, 0, 0])
})

test('转过向的图按转正后的坐标放大', async () => {
  const half = color => solid(100, 100, color).png().toBuffer()
  const stored = await solid(200, 100, '#000000').composite([
    { input: await half('#ff0000'), left: 0, top: 0 },
    { input: await half('#0000ff'), left: 100, top: 0 },
  ]).jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const loaded = await load(stored, 'turned.jpg')
  const top = await region(loaded, { x: 0, y: 0, w: 1, h: 0.5 }, { sharp, image: imageConfig })
  const [r, , b] = await pixel(top.data, top.width / 2, top.height / 2)
  assert.ok(r > 200 && b < 60, `转正后上半是存储时的左半（红色），实际 ${[r, b]}`)
})

test('真的 HEIC 走系统 sips 转换', { skip: process.platform !== 'darwin' }, async () => {
  const { runProcess } = await import('../../lib/process.js')
  const run = (command, args) => runProcess(command, args, { timeoutMs: 30000, maxBytes: 1024 * 1024, killGraceMs: 1000 })
  const dir = await tempDir('media-look-heic-')
  const png = join(dir, 'in.png')
  await writeFile(png, await solid(64, 48, '#ff8800').png().toBuffer())
  await run('/usr/bin/sips', ['-s', 'format', 'heic', png, '--out', join(dir, 'photo.heic')])
  const loaded = await loadImage({ realPath: join(dir, 'photo.heic') }, { sharp, run, tmpDir: dir, image: imageConfig })
  assert.equal(loaded.meta.converted, 'sips')
  assert.equal(loaded.meta.width, 64)
})

test('像素超过上限报 too_large 而且不解码', async () => {
  const bytes = await solid(200, 200, '#000000').png().toBuffer()
  await assert.rejects(load(bytes, 'px.png', { image: { maxInputPixels: 10000 } }), { code: 'too_large' })
})

test('动图只给第一帧并写进 notes', async () => {
  const frames = [await solid(60, 40, '#ff0000').png().toBuffer(), await solid(60, 40, '#0000ff').png().toBuffer()]
  const bytes = await sharp(frames, { join: { animated: true } }).gif().toBuffer()
  const loaded = await load(bytes, 'anim.gif')
  assert.equal(loaded.meta.pages, 2)
  const result = await overview(loaded, { sharp, image: imageConfig, budget })
  assert.ok(result.notes.some(note => note.includes('第一帧')))
  assert.equal(result.images[0].height, 40)
})

test('sharp 读不了时用 sips 转', async () => {
  const png = await solid(30, 20, '#00ff00').png().toBuffer()
  const calls = []
  const run = async (command, args) => {
    calls.push([command, ...args])
    await writeFile(args[args.indexOf('--out') + 1], png)
    return { stdout: '', stderr: '' }
  }
  const loaded = await load(Buffer.from('not an image at all'), 'photo.heic', { run })
  assert.equal(loaded.meta.converted, 'sips')
  assert.equal(loaded.meta.width, 30)
  assert.equal(calls[0][0], '/usr/bin/sips')
})

test('sips 也转不了时报 unsupported', async () => {
  const run = async () => { throw Error('sips failed') }
  await assert.rejects(load(Buffer.from('garbage'), 'bad.heic', { run }), { code: 'unsupported' })
})

test('压缩后仍在 PNG 预算内的斜纹图保持无损，超限才转 JPEG', async () => {
  const width = 600, height = 300
  const data = Buffer.alloc(width * height * 3)
  for (let i = 0; i < width * height; i++) data.fill((i % width + Math.floor(i / width)) % 16 * 4, i * 3, i * 3 + 3)
  const bytes = await sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer()
  for (const [pngMaxMB, format] of [[0.003, 'png'], [0.001, 'jpeg']]) {
    const { images: [image] } = await overview({ bytes, meta: { width, height, format: 'png' } },
      { sharp, budget, image: { ...imageConfig, pngMaxMB } })
    assert.deepEqual([image.width, image.height, image.mimeType], [width, height, 'image/' + format])
    assert.equal((await sharp(image.data).metadata()).format, format)
  }
})
