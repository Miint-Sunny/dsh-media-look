/** 把图片附加给当前会话的模型之前的检查。 */

/** 在任何附件写入之前检查当前调用模型和宿主图片上限。
 * @param {object} model 精确路由的模型元信息。
 * @param {object} limits 宿主附件限制。
 * @param {number} count 将要附加的图片数。
 * @param {boolean} offlineOnly 是否禁止媒体上传。
 * @returns {void}
 */
export function assertAttachAllowed(model, limits, count, offlineOnly) {
  if (offlineOnly) throw Error('offlineOnly 禁止向调用模型附加媒体图片')
  if (!model.inputModalities?.includes('image')) throw Error('当前会话模型未声明图片输入能力')
  if (count > limits.maxImagesPerMessage) throw Error('图片数量超过当前 DSH 每条消息的上限')
}
