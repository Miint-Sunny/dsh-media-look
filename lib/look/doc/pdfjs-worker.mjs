/** 独立进程内解析 PDF。进程主线程监测 RSS，解析线程拥有自己的 V8 堆和全局对象。 */
import { readFile } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { LookError } from '../errors.js'
import { pdfDocument } from './pdf-content.js'

const memoryLimit = () => new LookError('too_large', 'PDF 文字层解析超过内存上限。请拆分文档后重试。')
const outputLimit = () => new LookError('too_large', 'PDF 文字层输出超过上限。请拆分文档后重试。')
const unreadable = () => new LookError('unsupported', '无法读取 PDF，请检查文件是否完整')

function failure(error) {
  const reason = error instanceof LookError ? error : unreadable()
  return JSON.stringify({ error: reason.code, message: reason.message })
}

const fileUrl = path => pathToFileURL(path).href
const dirUrl = (root, folder) => fileUrl(join(root, folder) + sep)

class LocalResources {
  constructor({ cMapUrl, standardFontDataUrl }) {
    this.dirs = { cMapUrl, standardFontDataUrl }
  }

  async fetch({ kind, filename }) {
    const valid = kind === 'cMapUrl' ? /^[\w.-]+\.bcmap$/ : /^[\w.-]+\.pfb$/
    if (!Object.hasOwn(this.dirs, kind) || typeof filename !== 'string' || !valid.test(filename)) {
      throw Error('PDF resource is unavailable')
    }
    return new Uint8Array(await readFile(new URL(filename, this.dirs[kind])))
  }
}

/** 目录只收录文档内跳转，最多检查 doc.maxPages 个条目。 */
async function readOutline(doc, count, limit) {
  const stack = (await doc.getOutline() ?? []).slice(0, limit).reverse().map(item => ({ item, level: 1 }))
  const outline = []
  for (let visited = 0; stack.length && visited < limit; visited++) {
    const { item, level } = stack.pop()
    if (item.dest && !item.url && !item.unsafeUrl) {
      const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest
      const ref = dest?.[0]
      const index = Number.isSafeInteger(ref) ? ref : ref ? await doc.getPageIndex(ref).catch(() => -1) : -1
      if (index >= 0 && index < count) outline.push({ title: item.title || '书签', page: index + 1, level })
    }
    for (let i = Math.min(item.items.length, limit - visited - 1) - 1; i >= 0; i--) {
      stack.push({ item: item.items[i], level: level + 1 })
    }
  }
  return outline
}

async function inspect({ path, root, limit, maxBytes }) {
  let pdfjs
  try {
    pdfjs = await import(fileUrl(join(root, 'pdf.min.mjs')))
    pdfjs.GlobalWorkerOptions.workerSrc = fileUrl(join(root, 'pdf.worker.min.mjs'))
  } catch {
    throw new LookError('unavailable', 'PDF.js 文件不可用。请检查 media look 的安装。')
  }
  const task = pdfjs.getDocument({
    url: fileUrl(path), verbosity: 0, stopAtErrors: true, disableStream: true, disableAutoFetch: true,
    isEvalSupported: false, enableXfa: false, useSystemFonts: false, useWasm: false, useWorkerFetch: false,
    cMapUrl: dirUrl(root, 'cmaps'), standardFontDataUrl: dirUrl(root, 'standard_fonts'), BinaryDataFactory: LocalResources,
  })
  try {
    const doc = await task.promise
    const permissions = await doc.getPermissions()
    if (permissions && !permissions.has(pdfjs.PermissionFlag.COPY)) {
      throw new LookError('encrypted', 'PDF 所有者禁止复制文字和图片，请提供允许提取内容的副本。')
    }
    const pages = doc.numPages
    if (!Number.isSafeInteger(pages) || pages < 1) throw new LookError('unsupported', 'PDF 没有可读取的页面')
    const count = Math.min(limit, pages), sizes = [], textPages = []
    let bytes = 0
    for (let number = 1; number <= count; number++) {
      const page = await doc.getPage(number)
      const { width, height } = page.getViewport({ scale: 1 })
      sizes.push([width, height])
      const lines = [], reader = page.streamTextContent({ disableNormalization: true }).getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          for (const item of value.items) {
            if (typeof item.str !== 'string') continue
            const text = item.str + (item.hasEOL ? '\n' : '')
            bytes += Buffer.byteLength(text)
            if (bytes > maxBytes) throw outputLimit()
            if (text) lines.push(text)
          }
        }
      } finally {
        // PDF.js 的 loading task 统一关闭流。提前取消迭代会和 worker 发来的 close 竞争。
        reader.releaseLock()
      }
      textPages.push({ page: number, text: lines.join('') })
      page.cleanup()
    }
    const outline = await readOutline(doc, count, limit)
    const { info } = await doc.getMetadata()
    return pdfDocument({ pages, sizes, outline, title: info.Title, author: info.Author }, { pages: textPages }, limit, basename(path))
  } catch (error) {
    if (error.name === 'PasswordException') throw new LookError('encrypted', 'PDF 已加密，请提供不带密码的副本')
    throw error
  } finally {
    await task.destroy()
  }
}

async function parse() {
  try {
    const payload = JSON.stringify(await inspect(workerData))
    if (Buffer.byteLength(payload) > workerData.maxBytes) throw outputLimit()
    return payload
  } catch (error) {
    return failure(error)
  }
}

function supervise(path, root, limit, maxBytes, maxRssBytes) {
  const parser = new Worker(new URL(import.meta.url), {
    workerData: { path, root, limit, maxBytes },
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 },
    stdout: true, stderr: true,
  })
  // PDF.js 的启动提示与文档诊断不进入 stdout 协议或模型结果。
  parser.stdout.resume()
  parser.stderr.resume()
  let payload, exceeded = false
  const monitor = setInterval(() => {
    if (!exceeded && process.memoryUsage.rss() > maxRssBytes) {
      exceeded = true
      void parser.terminate()
    }
  }, 25)
  parser.on('message', result => { payload = result })
  parser.once('error', error => {
    payload = failure(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? memoryLimit() : error)
  })
  parser.once('exit', () => {
    clearInterval(monitor)
    const peakRssBytes = process.resourceUsage().maxRSS * 1024
    if (exceeded || peakRssBytes > maxRssBytes) payload = failure(memoryLimit())
    process.stdout.write('{"peakRssBytes":' + peakRssBytes + ',"result":' + (payload ?? failure(unreadable())) + '}\n')
  })
}

if (isMainThread) {
  const [path, root, limit, maxBytes, maxRssBytes] = process.argv.slice(2)
  supervise(path, root, Number(limit), Number(maxBytes), Number(maxRssBytes))
} else {
  parentPort.postMessage(await parse())
}
