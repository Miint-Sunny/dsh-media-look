/** 幻灯片的演示顺序、每页正文和讲者备注。XML 在解析线程里读取。 */
import { basename, extname, posix } from 'node:path'
import { stat } from 'node:fs/promises'
import { LookError } from '../errors.js'
import { parse } from '../parse-pool.js'
import { openZip, resolveZipTarget } from './zip.js'
import { children, element, elements, relationships } from './xml.js'

function paragraphs(node) {
  return elements(node, 'p').map(p => elements(p, 't').map(t => t.textContent).join('')).filter(Boolean).join('\n')
}

function notesText(xml) {
  return elements(xml, 'sp').filter(sp => {
    const type = element(sp, 'ph')?.getAttribute('type')
    return !type || type === 'body'
  }).map(paragraphs).filter(Boolean).join('\n')
}

function slideDoc(path, pages, parts, warnings) {
  return { kind:'slides', title:basename(path), meta:{pages}, outline:parts.map(({ anchor,label })=>({anchor,label,level:1})), parts, warnings }
}

/** 按演示顺序读取 .pptx 的标题、正文和备注，最多 maxPages 张。在解析线程里运行。 */
export async function readPptx(path, limits) {
  const zip = await openZip(path, { limits }), limit = limits.maxPages
  const main = 'ppt/presentation.xml'
  // 只取 p:sldIdLst 的直接子元素：分节信息（p14:sectionLst）里也有 sldId，但不带关系编号。
  const ids = children(children((await zip.xml(main)).documentElement,'sldIdLst')[0],'sldId')
  const rels = relationships(await zip.xml('ppt/_rels/presentation.xml.rels'))
  const parts = [], warnings = []
  for (const [i, id] of ids.slice(0,limit).entries()) {
    const rid = [...id.attributes].find(a=>a.name.endsWith(':id'))?.value
    const relation = rels.get(rid)
    if (!relation || relation.external || !relation.type.endsWith('/slide')) throw new LookError('unsupported','演示文稿的幻灯片关系无效。')
    const entry = resolveZipTarget(main, relation.target)
    const xml = await zip.xml(entry)
    const title = elements(xml,'sp').find(sp=>['title','ctrTitle'].includes(element(sp,'ph')?.getAttribute('type')))
    const label = title && paragraphs(title) || '幻灯片 '+(i+1)
    let notes = ''
    const relEntry = posix.join(posix.dirname(entry),'_rels',posix.basename(entry)+'.rels')
    if (zip.has(relEntry)) {
      const relation = [...relationships(await zip.xml(relEntry)).values()].find(r=>!r.external && r.type.endsWith('/notesSlide'))
      if (relation) notes = notesText(await zip.xml(resolveZipTarget(entry,relation.target)))
    }
    parts.push({anchor:'s'+(i+1), label, text:[paragraphs(xml), notes && '讲者备注：'+notes].filter(Boolean).join('\n'), notes})
  }
  if (ids.length > limit) warnings.push('已读取前 '+limit+' 张幻灯片，另有 '+(ids.length-limit)+' 张未读取。')
  return { total: ids.length, parts, warnings }
}

export function createSlides({ config, office, pdf, cache = new Map() }) {
  async function cacheKey(file) {
    const path = typeof file === 'string' ? file : file.realPath
    const info = typeof file === 'object' && file.mtimeMs !== undefined ? file : await stat(path)
    return JSON.stringify([path,info.size,info.mtimeMs])
  }
  const slideKey = async (file, page) => JSON.stringify(['slide',await cacheKey(file),page,config.doc.renderDpi])
  async function keynote(file, options) {
    const key = 'keynote:' + await cacheKey(file)
    if (cache.has(key)) return cache.get(key)
    const notes = []
    const path = typeof file === 'string' ? file : file.realPath
    const exported = await office.exportWithApp('Keynote',path,'pdf',{...options,notes})
    const result = { exported, notes }
    cache.set(key,result)
    return result
  }
  async function open(file, options = {}) {
    const path = typeof file === 'string' ? file : file.realPath
    const ext = extname(path).toLowerCase()
    if (ext === '.key') {
      const { exported, notes } = await keynote(file, options)
      const doc = await pdf.open(exported, options)
      // PDF 一页对应一张未跳过的幻灯片。总数不符时不能把备注猜配到别页。
      const aligned = notes.length === doc.meta.pages
      const byPage = new Map(aligned ? notes.map(note=>[note.page,note]) : [])
      const parts = doc.parts.map(part => {
        const page = Number(part.anchor.slice(1)), slide = byPage.get(page)
        const title = part.text.split('\n').find(Boolean) || '幻灯片 '+page
        const label = slide && slide.number!==page ? title+'（原稿第 '+slide.number+' 张）' : title
        return {anchor:'s'+page,label,text:[part.text,slide?.text && '讲者备注：'+slide.text].filter(Boolean).join('\n'),notes:slide?.text || ''}
      })
      const warnings = aligned ? doc.warnings : [...doc.warnings,'可见幻灯片数与导出的 PDF 页数不符，未附讲者备注。']
      return slideDoc(path, doc.meta.pages, parts, warnings)
    }
    const input = ext === '.pptx' ? path : await office.convert(path,'pptx',options)
    const { total, parts, warnings } = await parse('slides', { path: input, limits: config.doc }, options)
    if (!await office?.available()) warnings.push('Office 套件不可用，仅提供幻灯片文字和备注，缺少页面图。')
    return slideDoc(path, total, parts, warnings)
  }
  async function renderPage(file, page, options = {}) {
    const path = typeof file === 'string' ? file : file.realPath
    if (extname(path).toLowerCase() === '.key') return pdf.renderPage((await keynote(file,options)).exported,page,options)
    const key = await slideKey(file,page)
    if (cache.has(key)) return cache.get(key)
    const manifest = await office.renderImages(path,{...options,pages:[page]})
    const image = manifest.images.find(image=>image.page === page)?.path ?? manifest.images[0]?.path
    if (!image) throw new LookError('unavailable','此幻灯片没有可用的页面图。')
    cache.set(key,image)
    return image
  }
  /** 宫格要多张页面图时一次转换渲染整批，不用每张各起一次 LibreOffice 或 osascript。 */
  async function prefetch(file, pages, options = {}) {
    const path = typeof file === 'string' ? file : file.realPath
    if (extname(path).toLowerCase() === '.key') return pdf.prefetch?.((await keynote(file, options)).exported, pages, options)
    const missing = []
    for (const page of pages) if (!cache.has(await slideKey(file,page))) missing.push(page)
    if (missing.length < 2) return
    const manifest = await office.renderImages(path,{...options,pages:missing})
    for (const image of manifest.images) if (missing.includes(image.page)) cache.set(await slideKey(file,image.page),image.path)
  }
  return { open, renderPage, prefetch }
}
