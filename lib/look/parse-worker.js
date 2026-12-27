/** 解析线程里的任务。由 parse-pool.js 启动，一次处理一项；取消和超时由主线程终止整个线程，任务里不检查取消信号。
 * 每个线程都要重新加载模块，所以按任务分别导入，不导入 sharp 和 DSH 的包。 */
import { parentPort } from 'node:worker_threads'
import { LookError } from './errors.js'

// 依赖的库可能向标准输出写内容，而 MCP 的标准输出只能有协议消息。
process.stdout.write = () => true

let texts
const tasks = {
  page: async input => (await import('./web/extract.js')).readPage(input),
  barrier: async ({ html, minTextChars }) => (await import('./web/extract.js')).detectAccessBarrier(html, minTextChars),
  word: async ({ path, title, limits }) => (await import('./doc/word.js')).readDocx(path, title, limits),
  slides: async ({ path, limits }) => (await import('./doc/slides.js')).readPptx(path, limits),
  sheets: async ({ path, limits }) => (await import('./doc/sheets.js')).readSheets(path, limits),
  epub: async ({ path, title, limits }) => (await import('./doc/epub.js')).readEpub(path, title, limits),
  /** 查看或查找一份大文本。最近一份的正文留在线程里，后续调用不用重新读取。 */
  async text({ settings, method, file, parameters, args }) {
    const key = JSON.stringify(settings)
    if (texts?.key !== key) texts = { key, docs: (await import('./doc/index.js')).createDocs({ ...settings, textThreadBytes: Infinity }) }
    return texts.docs[method](file, ...parameters, args)
  },
}

parentPort.on('message', async ({ task, input }) => {
  let reply
  try { reply = { value: await tasks[task](input) } }
  catch (error) { reply = { error: { look: error instanceof LookError, name: error.name, code: error.code, message: error.message } } }
  parentPort.postMessage(reply)
})
