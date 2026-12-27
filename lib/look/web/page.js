/** 在解析线程里提取正文、判断访问限制，不占用 DSH 主进程。 */
import { parse } from '../parse-pool.js'

/**
 * 提取正文并判断是否可读。超过 web.extractTimeoutSeconds 时停止识别正文范围，改取整页文字。
 * @param {{html:string,url:string,status?:number,config:object,signal?:AbortSignal}} input 已解码的页面、最终网址和状态码。
 * @returns {Promise<{page:import('./extract.js').Page,classified:{ok:boolean,reason?:string},notes:string[]}>} 正文、classifyPage 的判断和给调用方看的说明。
 */
export async function loadPage({ html, url, status = 200, config, signal }) {
  const { minTextChars, extractTimeoutSeconds } = config.web
  const input = { html, url, status, minTextChars }, scope = { signal, timeoutMs: extractTimeoutSeconds * 1000 }
  try { return { ...await parse('page', input, scope), notes: [] } }
  catch (error) {
    if (!error.parseTimeout) throw error
    return { ...await parse('page', { ...input, plain: true }, scope),
      notes: [`网页内容较多，${extractTimeoutSeconds} 秒内未能识别正文范围（web.extractTimeoutSeconds），已改为提取整页文字，可能包含导航和页脚。`] }
  }
}

/** 检查 HTTP 错误页中的访问限制标记，判断规则见 detectAccessBarrier。
 * @param {{html:string,config:object,signal?:AbortSignal}} input 已解码的响应正文。
 * @returns {Promise<string|undefined>} login、challenge、paywall 或无标记。
 */
export function pageBarrier({ html, config, signal }) {
  return parse('barrier', { html, minTextChars: config.web.minTextChars }, { signal, timeoutMs: config.web.extractTimeoutSeconds * 1000 })
}
