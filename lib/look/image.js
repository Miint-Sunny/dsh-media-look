/** 图片导出：按 EXIF 转正、铺白底、缩到预算内；长图分段；按区域放大。sharp 和子进程由入口注入。 */
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { formatRegion } from './anchor.js'
import { platformError } from './capabilities.js'
import { LookError } from './errors.js'

const PNG_SOURCES = new Set(['png', 'gif', 'svg'])
const MB = 1024 * 1024

/** 读图片和元数据；sharp 读不了的格式（HEIC、BMP 等）用系统的 sips 转成 PNG 再读。
 * 像素超过 image.maxInputPixels 时只读元数据就报错，不解码。
 * @param {{realPath:string}} file 已通过路径检查的文件。
 * @param {{sharp:Function,run:(command:string,args:string[])=>Promise<object>,tmpDir:string,image:object}} options 注入的 sharp、子进程和临时目录，image 是配置里的 image 段。
 * @returns {Promise<{bytes:Buffer,meta:{format:string,width:number,height:number,pages:number,hasAlpha:boolean,converted?:'sips'}}>} 转正后的宽高。
 */
export async function loadImage(file, { sharp, loadSharp = async () => sharp, run, tmpDir, image, platform = process.platform }) {
  let bytes = await readFile(file.realPath)
  sharp = await loadSharp()
  let meta = await readMeta(sharp, bytes)
  let converted
  if (!meta) {
    if (platform !== 'darwin') throw platformError(platform, /\.hei[cf]$/i.test(file.realPath) ? 'heic' : 'image')
    const out = join(tmpDir, `${randomUUID()}.png`)
    try {
      await run('/usr/bin/sips', ['-s', 'format', 'png', file.realPath, '--out', out])
      bytes = await readFile(out)
    } catch (error) {
      throw new LookError('unsupported', `无法识别图片格式：sharp 无法读取，系统的 sips 也无法转换（${error.message}）`)
    } finally {
      await rm(out, { force: true })
    }
    meta = await readMeta(sharp, bytes)
    if (!meta) throw new LookError('unsupported', '无法识别图片格式：sips 转换后的文件 sharp 仍无法读取')
    converted = 'sips'
  }
  if (meta.width * meta.height > image.maxInputPixels) throw new LookError('too_large', `图片尺寸为 ${meta.width}×${meta.height} 像素，超过上限 ${image.maxInputPixels}（配置项 look.image.maxInputPixels）`)
  const swap = meta.orientation >= 5 && meta.orientation <= 8
  return {
    bytes,
    meta: { format: meta.format, width: swap ? meta.height : meta.width, height: swap ? meta.width : meta.height, pages: meta.pages ?? 1, hasAlpha: Boolean(meta.hasAlpha), ...(converted ? { converted } : {}) },
  }
}

/** look 的概览：普通图给一张缩到预算内的全图；长图给缩略全图加前几段，其余分段只列位置。
 * @param {object} loaded loadImage 的结果。
 * @param {{sharp:Function,image:object,budget:{lookImages:number}}} options 注入的 sharp 和配置。
 * @returns {Promise<{images:object[],tiles:string[],notes:string[]}>} 图片、全部分段的位置写法和说明。
 */
export async function overview(loaded, { sharp, loadSharp, image, budget }) {
  const { meta } = loaded
  const notes = []
  if (meta.pages > 1) notes.push(`这是 ${meta.pages} 帧的动图或多页面图，只返回了第一帧`)
  if (meta.converted) notes.push('sharp 不支持此格式，已用系统的 sips 转换为 PNG')
  const whole = await render(loaded, undefined, { sharp, loadSharp, image, upscale: 1 })
  const long = Math.max(meta.width, meta.height)
  const short = Math.min(meta.width, meta.height)
  if (long / short <= image.tallRatio) {
    if (whole.width < meta.width) notes.push(`原图 ${meta.width}×${meta.height}，已缩小到 ${whole.width}×${whole.height}；查看小字请用 look_zoom 放大`)
    return { images: [{ ...whole, anchor: '@0,0,1,1', label: '全图' }], tiles: [], notes }
  }
  const tiles = segments(meta, image)
  const shown = []
  for (const tile of tiles.slice(0, budget.lookImages - 1)) shown.push({ ...(await region(loaded, tile, { sharp, loadSharp, image })), label: `第 ${shown.length + 1} 段` })
  notes.push(`长图 ${meta.width}×${meta.height}，分为 ${tiles.length} 段；返回了缩略全图和前 ${shown.length} 段`)
  return { images: [{ ...whole, anchor: '@0,0,1,1', label: '缩略全图' }, ...shown], tiles: tiles.map(formatRegion), notes }
}

/** look_zoom 的区域放大，最多放大 image.maxUpscale 倍，也不超过长边和像素预算。
 * @param {object} loaded loadImage 的结果。
 * @param {{x:number,y:number,w:number,h:number}} area 转正后的相对坐标。
 * @param {{sharp:Function,image:object}} options 注入的 sharp 和配置。
 * @returns {Promise<{data:Buffer,mimeType:string,width:number,height:number,anchor:string,label:string}>} 放大后的图。
 */
export async function region(loaded, area, { sharp, loadSharp, image }) {
  const result = await render(loaded, area, { sharp, loadSharp, image, upscale: image.maxUpscale })
  return { ...result, anchor: formatRegion(area), label: '放大' }
}

function segments(meta, image) {
  const vertical = meta.height >= meta.width
  const long = Math.max(meta.width, meta.height)
  const short = Math.min(meta.width, meta.height)
  const size = Math.max(1, Math.floor((Math.min(long, short * 1.25) / long) * 1000))
  const step = size * (1 - image.tileOverlap)
  const count = Math.max(1, Math.ceil((1000 - size) / step) + 1)
  return Array.from({ length: count }, (_, index) => {
    const start = Math.min(Math.round(index * step), 1000 - size) / 1000
    return vertical ? { x: 0, y: start, w: 1, h: size / 1000 } : { x: start, y: 0, w: size / 1000, h: 1 }
  })
}

async function render(loaded, area, { sharp, loadSharp = async () => sharp, image, upscale }) {
  sharp = await loadSharp()
  const { meta } = loaded
  let pipeline = sharp(loaded.bytes, { limitInputPixels: image.maxInputPixels }).rotate()
  let width = meta.width
  let height = meta.height
  if (area) {
    const left = Math.min(meta.width - 1, Math.round(area.x * meta.width))
    const top = Math.min(meta.height - 1, Math.round(area.y * meta.height))
    width = Math.max(1, Math.min(meta.width - left, Math.round(area.w * meta.width)))
    height = Math.max(1, Math.min(meta.height - top, Math.round(area.h * meta.height)))
    pipeline = pipeline.extract({ left, top, width, height })
  }
  const scale = Math.min(upscale, image.maxEdge / Math.max(width, height), Math.sqrt(image.maxPixels / (width * height)))
  const target = { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
  if (target.width !== width || target.height !== height) pipeline = pipeline.resize({ ...target, fit: 'fill' })
  pipeline = pipeline.flatten({ background: '#ffffff' })
  if (PNG_SOURCES.has(meta.format) && !meta.converted) {
    const png = await pipeline.clone().png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true })
    if (png.data.length <= image.pngMaxMB * MB) return encoded(png, 'image/png')
  }
  return encoded(await pipeline.jpeg({ quality: image.jpegQuality }).toBuffer({ resolveWithObject: true }), 'image/jpeg')
}

function encoded({ data, info }, mimeType) {
  return { data, mimeType, width: info.width, height: info.height }
}

async function readMeta(sharp, bytes) {
  let meta
  try {
    meta = await sharp(bytes, { limitInputPixels: false }).metadata()
  } catch {
    // sharp 不认识的格式在这里抛错；调用方据此改用 sips，其他错误也走同一条路，最后由 sips 的结果决定报什么。
    return undefined
  }
  // 预编译的 sharp 没有 HEVC 解码器：iPhone 的 HEIC 能读出元数据，解码时才失败，所以直接交给 sips。
  if (meta.format === 'heif' && meta.compression === 'hevc') return undefined
  return meta.width && meta.height ? meta : undefined
}
