/** 只记录网站上次成功的读取级别；记录过期后重新从直接请求开始。微博、小红书读取的停止记录在 social.js，存在数据目录。 */
import { createHash } from 'node:crypto'
/** 在线正文的读取级别；存档不能成为下次绕过原站访问检查的起点。 */
export const LIVE_RUNGS = ['direct', 'cookie', 'chrome', 'chrome-cookie', 'ego']
export const RUNG_LABELS = { direct: '直接请求', cookie: '使用 Cookie 副本请求', chrome: '无头 Chrome', 'chrome-cookie': '无头 Chrome 加 Cookie 副本', ego: 'Ego 浏览器', archive: '网页存档', weibo: '微博移动页加 Cookie 副本', xiaohongshu: '小红书笔记页加 Cookie 副本' }
/** 读取记录给卡片的样子：只留正文读取的各级，文件类型探测不算一级；原因只给代码，卡片用自己的词典说明。
 * @param {object[]} attempts 读取记录（ladder 的 attempts）。
 * @returns {{rung:string,state:'ok'|'failed'|'skipped',reason?:string,status?:number,ms:number}[]} 每一级一项。
 */
export function stepsOf(attempts) {
  return attempts.filter(attempt => attempt.purpose !== 'type').map(attempt => ({
    rung: attempt.rung, state: attempt.ok ? 'ok' : attempt.skipped ? 'skipped' : 'failed',
    ...(attempt.reason ? { reason: attempt.reason } : {}), ...(Number.isInteger(attempt.status) ? { status: attempt.status } : {}), ms: attempt.ms,
  }))
}
const keyFor = host => createHash('sha256').update(host.toLowerCase()).digest('hex')
/** @param {{store:object,now:Function,days:number}} options 存储、时钟和保留天数。
 * @returns {{startRung:Function,remember:Function}} 异步读取和记录站点级别。
 */
export function createSiteMemory({ store, now, days }) {
  return {
    async startRung(host) {
      const raw = await store.read(keyFor(host))
      if (raw === undefined) return undefined
      let value
      try { value = JSON.parse(raw) } catch { return undefined /* 损坏的非权威路由提示按未命中处理。 */ }
      if (!value || !LIVE_RUNGS.includes(value.rung) || !Number.isFinite(value.at) || value.at > now() || now() - value.at >= days * 86400000) return undefined
      return value.rung
    },
    async remember(host, rung) {
      if (!LIVE_RUNGS.includes(rung)) throw Error('未知的网页读取方式')
      await store.write(keyFor(host), JSON.stringify({ rung, at: now() }))
    },
  }
}
