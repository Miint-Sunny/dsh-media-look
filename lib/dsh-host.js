/** DSH 模型与附件接口；不读凭据文件。 */
import { assertAttachAllowed } from './vision/index.js'

/** 创建宿主桥接。
 * @param {object} ctx DSH 上下文。
 * @param {object} config 插件完整配置。
 * @returns {object} 把图片附加给当前会话模型的宿主端口。
 */
export function createDshHost(ctx, config) {
  const attachments = () => { const value = ctx.get('attachments'); if (!value) throw Error('DSH 附件服务不可用'); return value }
  const llm = () => { const value = ctx.get('llm'); if (!value) throw Error('DSH LLM 服务不可用'); return value }
  const callingRoute = scope => scope.agent?.session.requestHeader()?.config ?? scope.agent?.options
  return {
    async assertAttach(scope, count) {
      const route = callingRoute(scope)
      if (!route?.provider || !route?.model) throw Error('无法确定调用模型，不能附加图片')
      const model = await llm().resolveModelInfo(route.provider, route.model, scope.signal)
      assertAttachAllowed(model, attachments().imageLimits, count, config.offlineOnly)
    },
    async persistImages(images, scope) {
      scope.signal?.throwIfAborted()
      if (!images.length) return { refs: [], images: [] }
      const refs = await attachments().saveImages(images.map(image => ({ data: new Uint8Array(Buffer.from(image.base64, 'base64')), mediaType: 'image/jpeg', name: 'media-lens.jpg' })))
      const normalized = await Promise.all(refs.map(async ref => {
        const { data } = await attachments().readImage(ref, scope.signal)
        return { base64: Buffer.from(data).toString('base64'), width: ref.width, height: ref.height, bytes: ref.bytes, mediaType: ref.mediaType }
      }))
      return { refs, images: normalized }
    },
    async attachImages(images, scope) { await this.assertAttach(scope, images.length); return (await this.persistImages(images, scope)).refs },
  }
}
