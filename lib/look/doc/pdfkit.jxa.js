/* PDFKit 的命令行入口，stdout 只写一个 JSON。所有路径由宿主预先检查。 */
ObjC.import('PDFKit')
ObjC.import('CoreGraphics')
ObjC.import('ImageIO')

function run(args) {
  const [command, path] = args
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path))
  if (!doc || doc.isNil()) return JSON.stringify({error:'unsupported',message:'无法读取 PDF，请检查文件是否完整'})
  const pages = Number(doc.pageCount)
  if (doc.isLocked) return JSON.stringify({pages,encrypted:true,locked:true,error:'encrypted',message:'PDF 已加密，请提供不带密码的副本'})
  if (doc.isEncrypted && !doc.allowsCopying) return JSON.stringify({error:'encrypted',message:'PDF 所有者禁止复制文字和图片，请提供允许提取内容的副本。'})
  const integer = (value,min,max) => {
    const n=Number(value)
    if (!Number.isSafeInteger(n) || n<min || n>max) throw Error('页码或渲染参数超出范围')
    return n
  }
  const dimensions = page => {
    const size=page.boundsForBox($.kPDFDisplayBoxCropBox).size
    return Math.abs(Number(page.rotation)%180)===90 ? [size.height,size.width] : [size.width,size.height]
  }
  const readInfo = rawLimit => {
    const limit = integer(rawLimit || pages, 1, Number.MAX_SAFE_INTEGER), count = Math.min(limit, pages), sizes = [], outline = []
    for (let i = 0; i < count; i++) sizes.push(dimensions(doc.pageAtIndex(i)))
    const root = doc.outlineRoot, queue = []
    if (root && !root.isNil()) queue.push({ node: root, level: 0 })
    let visited = 0
    while (queue.length && visited < limit) {
      const { node, level } = queue.pop()
      if (level) {
        visited++
        const destination = node.destination
        if (destination && !destination.isNil()) {
          const page = Number(doc.indexForPage(destination.page)) + 1
          if (page >= 1 && page <= count) outline.push({ title: ObjC.unwrap(node.label) || '书签', page, level })
        }
      }
      const children = Math.min(Number(node.numberOfChildren), limit - visited)
      for (let i = children - 1; i >= 0; i--) queue.push({ node: node.childAtIndex(i), level: level + 1 })
    }
    const attributes = doc.documentAttributes
    return {
      pages, encrypted: !!doc.isEncrypted, locked: false, sizes, outline,
      title: ObjC.unwrap(attributes.objectForKey($.PDFDocumentTitleAttribute)),
      author: ObjC.unwrap(attributes.objectForKey($.PDFDocumentAuthorAttribute)),
    }
  }
  const readText = (from, to) => {
    const result = []
    for (let i = from; i <= to; i++) result.push({ page: i, text: ObjC.unwrap(doc.pageAtIndex(i - 1).string) || '' })
    return { pages: result }
  }
  const renderOne = (pageNumber, dpi, outputPath, maxPixels) => {
    const page = doc.pageAtIndex(integer(pageNumber, 1, pages) - 1)
    const size = dimensions(page)
    // 页面大到超过像素上限时降低 DPI 渲染，一页超大的页面不拖垮整次调用。
    const scale = Math.min(dpi / 72, Math.sqrt(maxPixels / (size[0] * size[1]))), round = scale < dpi / 72 ? Math.floor : Math.ceil
    const width = round(size[0] * scale), height = round(size[1] * scale)
    if (![width, height].every(n => Number.isFinite(n) && n > 0) || width * height > maxPixels) return { error: 'too_large', message: 'PDF 页面渲染像素超过上限' }
    const context = $.CGBitmapContextCreate(null, width, height, 8, width * 4, $.CGColorSpaceCreateDeviceRGB(), $.kCGImageAlphaNoneSkipLast | $.kCGBitmapByteOrder32Big)
    $.CGContextSetRGBFillColor(context, 1, 1, 1, 1)
    $.CGContextFillRect(context, $.CGRectMake(0, 0, width, height))
    $.CGContextScaleCTM(context, scale, scale)
    page.drawWithBoxToContext($.kPDFDisplayBoxCropBox, context)
    const target = $.CGImageDestinationCreateWithURL($.NSURL.fileURLWithPath(outputPath), $('public.png'), 1, null)
    $.CGImageDestinationAddImage(target, $.CGBitmapContextCreateImage(context), null)
    if (!$.CGImageDestinationFinalize(target)) throw Error('PDF 页面图片写入失败')
    return { width, height }
  }
  if (command === 'info') return JSON.stringify(readInfo(args[2]))
  if (command === 'text') return JSON.stringify(readText(integer(args[2], 1, pages), integer(args[3], integer(args[2], 1, pages), pages)))
  if (command === 'inspect') {
    const info = readInfo(args[2])
    const limit = integer(args[2] || pages, 1, Number.MAX_SAFE_INTEGER)
    const text = info.pages ? readText(1, Math.min(info.pages, limit)) : { pages: [] }
    return JSON.stringify({ info, text })
  }
  if (command === 'render') {
    return JSON.stringify(renderOne(args[2], integer(args[3], 1, 2400), args[4], integer(args[5], 1, Number.MAX_SAFE_INTEGER)))
  }
  if (command === 'renderBatch') {
    const dpi = integer(args[2], 1, 2400)
    const maxPixels = integer(args[3], 1, Number.MAX_SAFE_INTEGER)
    const jobs = JSON.parse(args[4])
    if (!Array.isArray(jobs)) throw Error('批量渲染参数格式无效')
    const rendered = []
    for (let i = 0; i < jobs.length; i++) {
      const item = jobs[i]
      const result = renderOne(item.page, dpi, item.output, maxPixels)
      if (result.error) return JSON.stringify(result)
      rendered.push({ page: Number(item.page), width: result.width, height: result.height })
    }
    return JSON.stringify({ pages: rendered })
  }
  throw Error('未知 PDF 命令')
}
