/** 3×3 宫格排布与 Sharp 渲染；只处理已生成的帧字节。 */
import { timecode } from './timeline.js'

/** 相对坐标裁剪只接受图像内的非空区域。
 * @param {object|undefined} region x、y、width、height，范围 0–1。
 * @returns {object|undefined} 已验证区域。
 */
export function validateRegion(region) {
  if (region === undefined) return undefined
  const { x, y, width, height } = region
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 || y + height > 1) throw Error('裁剪区域必须位于 0–1 相对坐标范围内')
  return { x, y, width, height }
}

/** 按阅读顺序生成格号和时间标签。
 * @param {object[]} frames 最多九帧。
 * @param {number} cell 单格边长。
 * @param {number} labelHeight 标签区域高度。
 * @returns {object[]} 宫格单元。
 */
export function gridLayout(frames, cell, labelHeight, imageHeight = cell - labelHeight) {
  if (frames.length < 1 || frames.length > 9) throw Error('每张宫格必须包含 1–9 帧')
  if (!Number.isInteger(cell) || !Number.isInteger(labelHeight) || labelHeight <= 0 || labelHeight >= cell) throw Error('宫格尺寸无效')
  return frames.map((frame, index) => ({ cell: index + 1, x: index % 3 * cell, y: Math.floor(index / 3) * (imageHeight + labelHeight), width: cell, imageHeight, label: `${index + 1}  ${timecode(frame.time).replace(',', '.')}` }))
}

/** 渲染保留宽高比、带时间码和格号的 JPEG 宫格。
 * @param {object[]} frames 含 base64 JPEG 和时间的帧。
 * @param {object} config frames 配置。
 * @param {Function} sharp 宿主提供的 Sharp。
 * @returns {Promise<Buffer>} JPEG 字节。
 */
export async function renderGrid(frames, config, sharp) {
  const imageHeight = Math.min(config.gridCell, Math.round(config.gridCell * frames[0].height / frames[0].width))
  const layout = gridLayout(frames, config.gridCell, config.labelHeight, imageHeight)
  const composites = []
  for (const [index, cell] of layout.entries()) {
    const frame = await sharp(Buffer.from(frames[index].base64, 'base64')).resize(cell.width, cell.imageHeight, { fit: 'contain', background: '#101214' }).raw().toBuffer({ resolveWithObject: true })
    composites.push({ input: frame.data, raw: { width: frame.info.width, height: frame.info.height, channels: frame.info.channels }, left: cell.x, top: cell.y })
    // 只给字体家族和字号，不给 fontfile：给了 fontfile，每个新进程第一次印字都要重扫系统字体（约 19 秒），并反复写 fontconfig 缓存。
    const label = await sharp({ text: { text: `<span foreground="#ffffff" font_features="tnum=1">${cell.label}</span>`, font: `${config.fontFamily} ${config.labelFontSize}`, rgba: true } }).raw().toBuffer({ resolveWithObject: true })
    if (label.info.width > cell.width - 16 || label.info.height > config.labelHeight) throw Error('时间码超出标签区域，请调小 frames.labelFontSize，或调大 frames.gridCell、frames.labelHeight')
    composites.push({ input: label.data, raw: { width: label.info.width, height: label.info.height, channels: label.info.channels }, left: cell.x + 8, top: cell.y + cell.imageHeight + Math.floor((config.labelHeight - label.info.height) / 2) })
  }
  return sharp({ create: { width: config.gridCell * 3, height: (imageHeight + config.labelHeight) * 3, channels: 3, background: '#101214' } }).composite(composites).jpeg({ quality: config.gridQuality }).toBuffer()
}
