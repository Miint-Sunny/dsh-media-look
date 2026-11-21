/** PDFKit 和 PDF.js 共用的页面文字、目录和覆盖范围。 */

// 数学运算符、数学字母和上下标。ASCII 的 + < = > | ~ 和希腊字母在普通代码与文字中也常见。
const mathSymbol = /[\u2070-\u209f\u2200-\u22ff\u27c0-\u27ef\u2980-\u2aff\u{1d400}-\u{1d7ff}]/u

/** 从解析器的页信息和文字层构建文档结果。 */
export function pdfDocument(info, raw, maxPages, filename) {
  const count = Math.min(info.pages, maxPages), needsOcr = [], mathPages = [], warnings = []
  const parts = raw.pages.map(({ page, text }) => {
    let visible = 0, broken = 0, math = 0
    for (const character of text) {
      if (/\s/.test(character)) continue
      visible++
      if (/[\uFFFD\p{Co}]/u.test(character)) broken++
      if (math < 3 && mathSymbol.test(character)) math++
    }
    if (!visible || broken > visible / 2) {
      needsOcr.push(page)
      text = ''
    } else {
      text = text.replace(/[\u2F00-\u2FDF]/gu, character => character.normalize('NFKC'))
      if (math >= 3) mathPages.push(page)
    }
    return { anchor: 'p' + page, label: '第 ' + page + ' 页', text }
  })
  if (needsOcr.length) warnings.push('第 ' + needsOcr.join('、') + ' 页没有可用文字层，可以查看页面图或进行文字识别')
  if (mathPages.length) warnings.push('第 ' + mathPages.join('、') + ' 页可能包含公式。文字层中的公式常常不完整：先查看这几页的页面图，看不清时按上下半页放大；识别结果仍不准确时再传 assist="layout"')
  if (count < info.pages) warnings.push('只读取前 ' + count + ' 页，另有 ' + (info.pages - count) + ' 页未读取')
  const outline = info.outline?.length
    ? info.outline.map(item => ({ anchor: 'p' + item.page, label: item.title, level: item.level }))
    : parts.map(part => ({ anchor: part.anchor, label: part.label, level: 1 }))
  return {
    kind: 'pdf', title: info.title || filename,
    meta: { pages: info.pages, sizes: info.sizes, author: info.author, needsOcr, mathPages },
    outline, parts, warnings,
  }
}
