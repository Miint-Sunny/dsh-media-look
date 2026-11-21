/** MCP 入口给 MediaLens 的宿主：画面原样交还，由 MCP 结果的图片块交给调用方的模型。 */
import { LookError } from './errors.js'

/** 建 MCP 宿主。
 * @param {{io:{recordTrace:Function},maxImages:number}} options MediaLens 的 io（写 trace 用）和一次最多交还的图片张数。
 * @returns {object} 和 DSH 宿主同名的方法。
 */
export function createMcpHost({ io, maxImages }) {
  return {
    async assertAttach(_scope, count) {
      if (count > maxImages) throw new LookError('too_large', `本次需要返回 ${count} 张图，超过上限 ${maxImages}（look.budget.zoomImages）`)
    },
    async attachImages(images) {
      return images.map(image => ({ base64: image.base64, mediaType: 'image/jpeg', width: image.width, height: image.height }))
    },
    async record(scope, type, data) {
      const file = await io.recordTrace(scope.mediaHash, type, data)
      scope.traceFiles?.push(file)
      scope.record?.({ type, data, file })
    },
  }
}
