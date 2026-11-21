/* PDFKit 的命令行入口，stdout 只写一个 JSON。所有路径由宿主预先检查。 */
ObjC.import('PDFKit')
ObjC.import('CoreGraphics')
ObjC.import('ImageIO')

function run(args) {
  const [command, path] = args
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path))
  if (!doc || doc.isNil()) return JSON.stringify({error:'unsupported',message:'PDF 无法读取'})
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
  if (command==='info') {
    const limit=integer(args[2] || pages,1,Number.MAX_SAFE_INTEGER), count=Math.min(limit,pages), sizes=[], outline=[]
    for(let i=0;i<count;i++) sizes.push(dimensions(doc.pageAtIndex(i)))
    const root=doc.outlineRoot, queue=[]
    if(root && !root.isNil()) queue.push({node:root,level:0})
    let visited=0
    while(queue.length && visited<limit) {
      const {node,level}=queue.pop()
      if(level) {
        visited++
        const destination=node.destination
        if(destination && !destination.isNil()) {
          const page=Number(doc.indexForPage(destination.page))+1
          if(page>=1 && page<=count) outline.push({title:ObjC.unwrap(node.label)||'书签',page,level})
        }
      }
      const children=Math.min(Number(node.numberOfChildren),limit-visited)
      for(let i=children-1;i>=0;i--) queue.push({node:node.childAtIndex(i),level:level+1})
    }
    const attributes=doc.documentAttributes
    return JSON.stringify({pages,encrypted:!!doc.isEncrypted,locked:false,sizes,outline,title:ObjC.unwrap(attributes.objectForKey($.PDFDocumentTitleAttribute)),author:ObjC.unwrap(attributes.objectForKey($.PDFDocumentAuthorAttribute))})
  }
  if(command==='text') {
    const from=integer(args[2],1,pages),to=integer(args[3],from,pages), result=[]
    for(let i=from;i<=to;i++) result.push({page:i,text:ObjC.unwrap(doc.pageAtIndex(i-1).string)||''})
    return JSON.stringify({pages:result})
  }
  if(command==='render') {
    const page=doc.pageAtIndex(integer(args[2],1,pages)-1), dpi=integer(args[3],1,2400)
    const size=dimensions(page), maxPixels=integer(args[5],1,Number.MAX_SAFE_INTEGER)
    // 页面大到超过像素上限时降低 DPI 渲染，一页超大的页面不拖垮整次调用。
    const scale=Math.min(dpi/72,Math.sqrt(maxPixels/(size[0]*size[1]))), round=scale<dpi/72?Math.floor:Math.ceil
    const width=round(size[0]*scale),height=round(size[1]*scale)
    if(![width,height].every(n=>Number.isFinite(n)&&n>0) || width*height>maxPixels) return JSON.stringify({error:'too_large',message:'PDF 页面渲染像素超过上限'})
    const context=$.CGBitmapContextCreate(null,width,height,8,width*4,$.CGColorSpaceCreateDeviceRGB(),$.kCGImageAlphaNoneSkipLast|$.kCGBitmapByteOrder32Big)
    $.CGContextSetRGBFillColor(context,1,1,1,1)
    $.CGContextFillRect(context,$.CGRectMake(0,0,width,height))
    $.CGContextScaleCTM(context,scale,scale)
    page.drawWithBoxToContext($.kPDFDisplayBoxCropBox,context)
    const target=$.CGImageDestinationCreateWithURL($.NSURL.fileURLWithPath(args[4]),$('public.png'),1,null)
    $.CGImageDestinationAddImage(target,$.CGBitmapContextCreateImage(context),null)
    if(!$.CGImageDestinationFinalize(target)) throw Error('PDF 页面图片写入失败')
    return JSON.stringify({width,height})
  }
  throw Error('未知 PDF 命令')
}
