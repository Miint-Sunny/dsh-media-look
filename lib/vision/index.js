/** 把图片附加给当前会话的模型之前的检查。 */

/** 在任何附件写入之前检查当前调用模型和宿主图片上限。
 * @param {object} model 精确路由的模型元信息。
 * @param {object} limits 宿主附件限制。
 * @param {number} count 将要附加的图片数。
 * @returns {void}
 */
export function assertAttachAllowed(model, limits, count) {
  if (!model?.inputModalities?.length) throw Error('无法确认当前会话模型的图片输入能力')
  if (!model.inputModalities.includes('image')) throw Object.assign(Error('当前会话模型不支持图片输入'), { code: 'text_only' })
  if (count > limits.maxImagesPerMessage) throw Error('图片数量超过 DSH 单条消息的上限，请减少一次查看的范围')
}
