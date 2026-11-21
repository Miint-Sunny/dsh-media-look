/** Ego 保留用户的浏览器状态。现有接口无法让单个网页使用地址校验代理，因此该读取方式不可用。 */
import { LookError } from '../errors.js'
/** @returns {{usable:Function,read:Function}} usable 一律为 false，梯子按「暂不可用」跳过；read 拒绝导航。 */
export function createEgo() {
  return {
    usable() { return false },
    async read() {
      throw new LookError('blocked_url', '安全限制：现有 Ego 接口无法为单个网页强制使用地址校验代理，本次未打开 Ego。可以请用户保存为 PDF 或截图后再查看。')
    },
  }
}
