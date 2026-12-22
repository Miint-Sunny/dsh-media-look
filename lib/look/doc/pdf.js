/** PDF 的文字层、目录和按需页面图。 */
import { realpath, stat, mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { cacheKey } from '../../cache.js'
import { runProcess } from '../../process.js'
import { windowsDocumentEnv } from '../../windows.js'
import { platformError } from '../capabilities.js'
import { LookError } from '../errors.js'
import { pdfDocument } from './pdf-content.js'
import pdfjs from '../../vendor/pdfjs/manifest.json' with { type: 'json' }

const pdfjsWorker = fileURLToPath(new URL('./pdfjs-worker.mjs', import.meta.url))
const pdfjsAssets = fileURLToPath(new URL('../../vendor/pdfjs/', import.meta.url))
const parserOverheadBytes = 512 * 1024 ** 2
const parserRssCeiling = 2 * 1024 ** 3
const kitPixelLimit = 16_777_216
const kitDimensionLimit = 8192
const minDpi = 24
const maxDpi = 600
const unavailableImage = () => new LookError('unavailable', 'PDF 页面图需要 LibreOffice 套件。请检查 doc.office.kit 或提供页面图片。')

/** 创建 PDF 读取器，tmpDir 由调用方持有并在请求结束后清理。
 * 带内容哈希（file.identity）的文件，文字层和目录另存进 store，跨调用按内容复用。
 * @param {object} options 配置、子进程执行器、可选 Map 缓存、可选 {get,put} 持久缓存和输出目录。Windows 使用 office 渲染页面图；pdfjsDir 可指定本机 PDF.js 资源目录。
 * @returns {object} open 和 renderPage。Windows 还提供 prefetch，批量渲染可按同一 DPI 处理的页面。
 */
export function createPdf({ config, run = runProcess, cache = new Map(), store, tmpDir, platform = process.platform, office, pdfjsDir = pdfjsAssets }) {
  const windows=platform==='win32'
  const cacheType=windows?'pdf-text-pdfjs-'+pdfjs.version+'-v1':'pdf-text-v2'
  const imageCache=new Map()
  const requestedDpi=windows?Math.min(maxDpi,Math.max(minDpi,config.doc.renderDpi)):undefined
  const maxPixels=windows?Math.min(config.look.image.maxInputPixels,kitPixelLimit):undefined
  const script=fileURLToPath(new URL('./pdfkit.jxa.js',import.meta.url))
  const options=signal=>({signal,timeoutMs:config.process.timeoutSeconds*1000,maxBytes:config.process.maxOutputMB*1e6,killGraceMs:config.process.killGraceMs})
  async function invoke(command,path,args,signal) {
    const {stdout}=await run('/usr/bin/osascript',['-l','JavaScript',script,command,path,...args.map(String)],options(signal))
    const value=JSON.parse(stdout)
    if(value.error) throw new LookError(value.error,value.message)
    return value
  }
  async function inspect(path,signal) {
    if(!windows) {
      let info,text
      try { ({info,text}=await invoke('inspect',path,[config.doc.maxPages],signal)) }
      catch (error) {
        signal?.throwIfAborted()
        if(error.interruption!=='output_limit') throw error
        // 合并结果超限时，目录和文字层仍各自受原有输出上限约束。
        info=await invoke('info',path,[config.doc.maxPages],signal)
        if(info.pages) text=await invoke('text',path,[1,Math.min(info.pages,config.doc.maxPages)],signal)
      }
      if(!info.pages) throw new LookError('unsupported','PDF 没有可读取的页面')
      return pdfDocument(info,text,config.doc.maxPages,basename(path))
    }
    const opts=options(signal)
    // PDF.js 按文件长度分配缓冲，所以 RSS 上限只约束文件之外的解析开销，几百 MB 的扫描书也能打开。
    const rssLimit=Math.min(parserRssCeiling,parserOverheadBytes+(await stat(path)).size)
    let stdout
    try {
      ({stdout}=await run(process.execPath,[pdfjsWorker,path,pdfjsDir,String(config.doc.maxPages),String(opts.maxBytes),String(rssLimit)],{
        ...opts,cwd:tmpDir,env:windowsDocumentEnv(tmpDir),
      }))
    } catch(error) {
      signal?.throwIfAborted()
      if(error.interruption==='timeout') throw new LookError('unavailable','PDF 文字层解析超时。请拆分文档后重试。')
      if(error.interruption==='output_limit') throw new LookError('too_large','PDF 文字层输出超过上限。请拆分文档后重试。')
      throw new LookError('unavailable','PDF 文字层解析进程未能完成。请检查文档后重试。')
    }
    const {result}=JSON.parse(stdout)
    if(result.error) throw new LookError(result.error,result.message)
    return result
  }
  function fits(size,dpi) {
    // Kit 将页面尺寸报告为整数 CSS 像素，再按 DPI 换算成位图像素。
    const [width,height]=size.map(points=>Math.ceil(Math.ceil(points*96/72)*dpi/96))
    return width>0 && height>0 && width<=kitDimensionLimit && height<=kitDimensionLimit && width*height<=maxPixels
  }
  function pageDpi(size) {
    if(!size || fits(size,requestedDpi)) return requestedDpi
    if(!fits(size,minDpi)) throw new LookError('too_large','PDF 页面在 24 DPI 下仍超过渲染像素上限。请提供尺寸较小的页面。')
    let low=minDpi, high=requestedDpi-1
    while(low<high) {
      const mid=Math.ceil((low+high)/2)
      if(fits(size,mid)) low=mid
      else high=mid-1
    }
    return low
  }
  const imageKey=(key,page)=>key+'-'+page
  async function renderWindows(path,key,pages,dpi,signal) {
    if(config.offlineOnly) throw new LookError('unavailable','已开启「仅本地处理」。Windows 的 PDF 页面图需要无法隔离网络的 LibreOffice 转换。可以提供页面图片。')
    if(!office) throw unavailableImage()
    let manifest
    // Kit 默认只收 64 MiB。扫描件没有文字层，页面图是唯一读法，所以和文字层用同一个文件上限。
    try {manifest=await office.renderImages(path,{pages,dpi,maxPixels,maxDimension:kitDimensionLimit,maxInputBytes:parserRssCeiling,signal})}
    catch(error) {
      signal?.throwIfAborted()
      if(error.code==='unavailable') throw new LookError(error.code,error.message+' 请检查 doc.office.kit 或提供页面图片。')
      throw error
    }
    const images=new Map(manifest.images.map(image=>[image.page,image.path]))
    if(pages.some(page=>!images.get(page))) throw new LookError('unavailable','LibreOffice 未生成所选 PDF 页的图片。可以提供页面图片。')
    signal?.throwIfAborted()
    for(const page of pages) imageCache.set(imageKey(key,page),images.get(page))
  }
  async function renderDarwinBatch(path,key,pages,signal) {
    await mkdir(tmpDir,{recursive:true,mode:0o700})
    const jobs=pages.map(page=>({page,output:join(tmpDir,key+'-'+page+'-'+randomUUID()+'.png')}))
    try { await invoke('renderBatch',path,[config.doc.renderDpi,config.look.image.maxInputPixels,JSON.stringify(jobs)],signal) }
    catch(error) {
      await Promise.allSettled(jobs.map(job=>rm(job.output,{force:true})))
      throw error
    }
    signal?.throwIfAborted()
    for(const job of jobs) imageCache.set(imageKey(key,job.page),job.output)
  }
  async function prefetch(file,pages,{signal}={}) {
    if(pages.length<2) return
    const {path,key,doc}=await openDocument(file,signal)
    signal?.throwIfAborted()
    if(!windows) {
      const missing=[...new Set(pages)].filter(page=>Number.isSafeInteger(page) && page>=1 && page<=doc.meta.pages && !imageCache.has(imageKey(key,page)))
      if(!missing.length) return
      // 整批只在单次 osascript 进程里复用 PDFDocument；整批失败时退回逐页渲染，由那里报告具体出错页。
      try {await renderDarwinBatch(path,key,missing,signal)}
      catch {signal?.throwIfAborted()}
      return
    }
    const missing=[...new Set(pages)].filter(page=>{
      const size=doc.meta.sizes[page-1]
      return size && !imageCache.has(imageKey(key,page)) && fits(size,requestedDpi)
    })
    if(!missing.length) return
    // 整批只是少起几次进程。失败（比如整批超过 Kit 的输出上限）就退回逐页渲染，真正的错误由那里报告。
    try {await renderWindows(path,key,missing,requestedDpi,signal)}
    catch {signal?.throwIfAborted()}
  }
  async function identity(file) {
    const path=await realpath(typeof file==='string'?file:file.realPath||file.path), info=await stat(path)
    return {path,key:createHash('sha256').update(JSON.stringify([path,info.size,info.mtimeMs,config.doc.maxPages,...(windows?[cacheType,info.dev,info.ino,info.ctimeMs]:[])])).digest('hex')}
  }
  async function openDocument(file,signal) {
    signal?.throwIfAborted()
    if (platform !== 'darwin' && !windows) throw platformError(platform, 'pdf')
    const {path,key}=await identity(file)
    if(cache.has(key)) return {path,key,doc:cache.get(key)}
    const durable=store && typeof file==='object' && file.identity ? cacheKey(file.identity,cacheType,{maxPages:config.doc.maxPages}) : undefined
    const saved=durable && await store.get(durable)
    if(saved) {cache.set(key,saved);return {path,key,doc:saved}}
    const doc=await inspect(path,signal)
    signal?.throwIfAborted()
    cache.set(key,doc)
    if(durable) {
      // 写不进缓存（磁盘满、被别的进程占着）只影响下次的速度，这次照常返回。
      try {await store.put(durable,doc)} catch {}
    }
    return {path,key,doc}
  }
  return {
    async open(file,{signal}={}) {return (await openDocument(file,signal)).doc},
    prefetch,
    async renderPage(file,page,{signal}={}) {
      const {path,key,doc}=await openDocument(file,signal)
      signal?.throwIfAborted()
      if(!Number.isSafeInteger(page)||page<1||page>doc.meta.pages) throw new LookError('bad_anchor','PDF 页码超出范围')
      const renderedKey=imageKey(key,page)
      if(imageCache.has(renderedKey)) return imageCache.get(renderedKey)
      if(windows) {
        await renderWindows(path,key,[page],pageDpi(doc.meta.sizes[page-1]),signal)
        return imageCache.get(renderedKey)
      }
      await mkdir(tmpDir,{recursive:true,mode:0o700})
      const output=join(tmpDir,key+'-'+page+'-'+randomUUID()+'.png')
      try { await invoke('render',path,[page,config.doc.renderDpi,output,config.look.image.maxInputPixels],signal) }
      catch(error) {await rm(output,{force:true});throw error}
      imageCache.set(renderedKey,output)
      return output
    },
  }
}
