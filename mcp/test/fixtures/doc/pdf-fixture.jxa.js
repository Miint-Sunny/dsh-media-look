ObjC.import('PDFKit')
ObjC.import('AppKit')
ObjC.import('CoreGraphics')
function run([source, scan, output, locked, restricted]) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(source))
  const image = $.NSImage.alloc.initWithContentsOfFile(scan)
  const page = $.PDFPage.alloc.initWithImage(image)
  doc.insertPageAtIndex(page, 1)
  const root = $.PDFOutline.alloc.init, item = $.PDFOutline.alloc.init
  item.label = '扫描附录'
  item.destination = $.PDFDestination.alloc.initWithPageAtPoint(page,$.CGPointMake(0,0))
  root.insertChildAtIndex(item,0)
  doc.outlineRoot = root
  if (!doc.writeToFile(output)) throw Error('cannot write PDF')
  const keys = $.NSMutableDictionary.alloc.init
  keys.setObjectForKey('fixture-owner', $.PDFDocumentOwnerPasswordOption)
  keys.setObjectForKey('fixture-reader', $.PDFDocumentUserPasswordOption)
  if (!doc.writeToFileWithOptions(locked, keys)) throw Error('cannot encrypt PDF')
  if (restricted) {
    keys.setObjectForKey('', $.PDFDocumentUserPasswordOption)
    // JXA 没有暴露此 PDFKit 常量；原始键名和只允许低分辨率打印的位来自系统 SDK。
    keys.setObjectForKey($(1), $('PDFDocumentAccessPermissionsOption'))
    if (!doc.writeToFileWithOptions(restricted, keys)) throw Error('cannot write owner-restricted PDF')
    const check=$.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(restricted))
    if (!check.isEncrypted || check.isLocked || check.allowsCopying) throw Error('expected an openable PDF with copying prohibited')
  }
}
