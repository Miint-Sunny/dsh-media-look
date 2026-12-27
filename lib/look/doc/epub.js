/** EPUB 的阅读顺序由 OPF spine 决定，插图只从同一包内读取。章节在解析线程里读取。 */
import { basename } from 'node:path'
import { LookError } from '../errors.js'
import { parse } from '../parse-pool.js'
import { openZip, resolveZipTarget } from './zip.js'
import { attr, children, element, elements, localName } from './xml.js'
import { checkEpubFonts, epubObfuscatedFonts } from './protection.js'

const skip = new Set(['script','style','template','noscript','iframe','object','embed','head','audio','video','form'])
const blocks = new Set(['p','div','pre','blockquote','li','tr','section','article','br'])
const invalid = message => new LookError('unsupported',message)
function target(base, href) {
  if (!href || /^[a-z][a-z\d+.-]*:|^\/\//i.test(href)) return
  const path=href.split(/[?#]/,1)[0]
  return path ? resolveZipTarget(base,path) : base
}
function safeElement(node) {
  return !skip.has(localName(node).toLowerCase()) && !node.hasAttribute('hidden') && node.getAttribute('aria-hidden')!=='true'
}
function textOf(node) {
  if (!node) return ''
  const output=[], stack=[node]
  while (stack.length) {
    const item=stack.pop()
    if (item.nodeType===3||item.nodeType===4) output.push(item.textContent)
    else if (item.nodeType===1 && safeElement(item)) for (let child=item.lastChild;child;child=child.previousSibling) stack.push(child)
  }
  return output.join('').replace(/\s+/g,' ').trim()
}

async function chapterLabels(zip, manifest, spine) {
  const labels=new Map()
  const nav=[...manifest.values()].find(item=>item.properties.includes('nav'))
  const ncx=manifest.get(spine.getAttribute('toc')) ?? [...manifest.values()].find(item=>item.mime==='application/x-dtbncx+xml')
  function label(from,href,text) {
    const path=target(from,href)
    if(path && text && (!labels.has(path)||!href.includes('#'))) labels.set(path,text)
  }
  if (ncx?.entry && ncx.mime==='application/x-dtbncx+xml') {
    const xml=await zip.xml(ncx.entry)
    for (const point of elements(xml,'navPoint')) label(ncx.entry,children(point,'content')[0]?.getAttribute('src'),textOf(children(point,'navLabel')[0]))
  }
  if (nav?.entry) {
    const xml=await zip.xml(nav.entry)
    const toc=elements(xml,'nav').find(node=>(attr(node,'type')??'').split(/\s+/).includes('toc'))
    if (toc) for (const link of elements(toc,'a')) label(nav.entry,link.getAttribute('href'),textOf(link))
  }
  return labels
}

function chapter(xml, source, rootAnchor, label, media, doc) {
  const body=element(xml,'body')
  if (!body) throw invalid('EPUB 章节缺少正文。')
  const firstHeading=element(body,'h1')
  label=label || textOf(firstHeading) || '第 '+rootAnchor.slice(3)+' 章'
  const parts=[], hierarchy=[]
  function begin(anchor,label,level) {
    const part={anchor,label,text:'',images:[]}
    parts.push({part,chunks:[]})
    doc.outline.push({anchor,label,level})
    return {anchor,children:0,level}
  }
  const root=begin(rootAnchor,label,1)
  function append(text) { parts.at(-1).chunks.push(text) }
  function childrenToStack(stack,node) {
    for (let child=node.lastChild;child;child=child.previousSibling) stack.push(child)
  }
  const stack=[body]
  while (stack.length) {
    const node=stack.pop()
    if (node===null) {append('\n');continue}
    if (node.nodeType===3||node.nodeType===4) {append(node.textContent.replace(/\s+/g,' '));continue}
    if (node.nodeType!==1 || !safeElement(node)) continue
    const tag=localName(node).toLowerCase()
    if (/^h[1-6]$/.test(tag)) {
      const heading=textOf(node)
      if (!heading || (node===firstHeading && label===heading)) continue
      const rank=Number(tag.slice(1))
      while (hierarchy.length && hierarchy.at(-1).rank>=rank) hierarchy.pop()
      const parent=hierarchy.at(-1) ?? root
      const section=begin(parent.anchor+'.'+(++parent.children),heading,parent.level+1)
      hierarchy.push({...section,rank})
      continue
    }
    if (tag==='img'||tag==='image') {
      const entry=target(source,node.getAttribute('src')??attr(node,'href'))
      const asset=media.get(entry)
      if (asset) {
        const anchor='img'+(doc.meta.images.length+1)
        const label=node.getAttribute('alt') || anchor
        doc.meta.images.push({anchor,label,entry,mime:asset.mime,section:parts.at(-1).part.anchor})
        parts.at(-1).part.images.push(anchor)
        append(' ['+anchor+' '+label+'] ')
      }
      continue
    }
    if (blocks.has(tag)) {append('\n');stack.push(null)}
    childrenToStack(stack,node)
  }
  for (const {part,chunks} of parts) {
    part.text=chunks.join('').replace(/[ \t]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim()
    doc.parts.push(part)
  }
}

const svgElements=new Set('svg g path rect circle ellipse line polyline polygon text tspan title desc defs linearGradient radialGradient stop clipPath'.split(' '))
const svgAttrs=new Set('id viewBox width height x y x1 x2 y1 y2 cx cy r rx ry d points transform fill fill-rule fill-opacity stroke stroke-width stroke-linecap stroke-linejoin stroke-opacity opacity offset stop-color stop-opacity gradientUnits gradientTransform clip-path font-size text-anchor preserveAspectRatio'.split(' '))

/** SVG 只允许静态形状、文本和同图引用，防止图像解码器追踪外部资源。 */
function checkSvg(xml) {
  if (localName(xml.documentElement)!=='svg') throw invalid('EPUB 插图的实际格式与清单不符。')
  for (const node of xml.querySelectorAll('*')) {
    if (!svgElements.has(localName(node))) throw invalid('EPUB 的 SVG 含不支持的活动内容。')
    for (const a of node.attributes) {
      if (a.name==='xmlns' || a.name.startsWith('xmlns:')) continue
      if (!svgAttrs.has(a.name) || /[\\@]|url\s*\((?!\s*#[\w.-]+\s*\))/i.test(a.value)) throw invalid('EPUB 的 SVG 含外部资源或不支持的样式。')
    }
  }
}

function validRaster(bytes,mime) {
  if (mime==='image/png') return bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
  if (mime==='image/jpeg') return bytes.subarray(0,3).equals(Buffer.from([255,216,255]))
  if (mime==='image/gif') return ['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6))
  if (mime==='image/webp') return bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP'
  if (mime==='image/avif') return bytes.toString('ascii',4,8)==='ftyp' && /avif|avis/.test(bytes.toString('ascii',8,32))
  return false
}

const opfType='application/oebps-package+xml'
async function readPackage(zip,opf) {
  const xml=await zip.xml(opf), root=xml.documentElement
  const spine=children(root,'spine')[0],list=children(root,'manifest')[0]
  if(localName(root)!=='package' || !spine || !list) throw invalid('EPUB 缺少清单或阅读顺序。')
  const manifest=new Map()
  for(const item of children(list,'item')) {
    manifest.set(item.getAttribute('id'),{
      entry:target(opf,item.getAttribute('href')),mime:item.getAttribute('media-type')??'',
      properties:(item.getAttribute('properties')??'').split(/\s+/),
    })
  }
  return {xml,spine,manifest}
}
async function* otherManifests(zip,roots,selected) {
  const seen=new Set([selected])
  for(const root of roots) {
    const type=root.getAttribute('media-type')
    if(type && type!==opfType) continue
    const opf=target('',root.getAttribute('full-path'))
    if(!opf || seen.has(opf)) continue
    seen.add(opf)
    yield (await readPackage(zip,opf)).manifest
  }
}

/** 按阅读顺序读取章节、目录和插图位置，最多 maxPages 章。在解析线程里运行。 */
export async function readEpub(path,name,limits) {
  const zip=await openZip(path,{limits}),fonts=await epubObfuscatedFonts(zip,target)
  const container=await zip.xml('META-INF/container.xml')
  const roots=elements(container,'rootfile'),root=roots.find(r=>r.getAttribute('media-type')===opfType) ?? roots[0]
  const opf=target('',root?.getAttribute('full-path'))
  if (!opf) throw invalid('EPUB 缺少包内的 OPF 路径。')
  const {xml,spine,manifest}=await readPackage(zip,opf)
  await checkEpubFonts(fonts,manifest,otherManifests(zip,roots,opf))
  const media=new Map()
  for(const item of manifest.values()) {
    if(item.entry && /^image\/(?:png|jpeg|gif|webp|avif|svg\+xml)$/.test(item.mime)) media.set(item.entry,item)
  }
  const labels=await chapterLabels(zip,manifest,spine), refs=children(spine,'itemref')
  const doc={kind:'epub',title:textOf(element(xml,'title'))||name,
    meta:{author:elements(xml,'creator').map(textOf).join('、'),chapters:refs.length,images:[]},outline:[],parts:[],warnings:[]}
  for (const [i,ref] of refs.slice(0,limits.maxPages).entries()) {
    const item=manifest.get(ref.getAttribute('idref'))
    if (!item?.entry || !['application/xhtml+xml','text/html'].includes(item.mime)) {doc.warnings.push('第 '+(i+1)+' 章不是包内 XHTML，已跳过。');continue}
    chapter(await zip.xml(item.entry),item.entry,'sec'+(i+1),labels.get(item.entry),media,doc)
  }
  if (refs.length>limits.maxPages) doc.warnings.push('另有 '+(refs.length-limits.maxPages)+' 章未读取。')
  return doc
}

export function createEpub({config}) {
  const source=file=>typeof file==='string'?file:file.realPath
  const open=(file,options={})=>parse('epub',{path:source(file),title:basename(source(file)),limits:config.doc},options)
  async function readImage(file,doc,index,options={}) {
    const image=doc.meta.images[index-1]
    if (!image) throw new LookError('bad_anchor','没有对应的 EPUB 插图。')
    const zip=await openZip(source(file),{limits:config.doc,...options})
    if (image.mime==='image/svg+xml') {
      const xml=await zip.xml(image.entry)
      checkSvg(xml)
      return Buffer.from(xml.documentElement.toString())
    }
    const bytes=await zip.read(image.entry)
    if (!validRaster(bytes,image.mime)) throw invalid('EPUB 插图的实际格式与清单不符。')
    return bytes
  }
  return {open,readImage}
}
