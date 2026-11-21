/** 在转换、解码密文或发送 Apple event 之前识别文档的保护标记。 */
import { extname } from 'node:path'
import { LookError } from '../errors.js'
import { legacyEncrypted } from './legacy-office.js'
import { children, elements } from './xml.js'
import { openZip } from './zip.js'

export const passwordRequired=format=>new LookError('encrypted',format+' 文档需要密码，请提供未加密的副本。')

function namespaceOf(node) {
  const colon=node.nodeName.indexOf(':'),attribute=colon<0?'xmlns':'xmlns:'+node.nodeName.slice(0,colon)
  for(let parent=node;parent;parent=parent.parentElement) {
    if(parent.hasAttribute(attribute)) return parent.getAttribute(attribute)
  }
}
const odfManifest='urn:oasis:names:tc:opendocument:xmlns:manifest:1.0'

export async function checkOfficeProtection(path,options) {
  const ext=extname(path).toLowerCase()
  if(['.doc','.xls','.ppt'].includes(ext)) {
    if(await legacyEncrypted(path,ext,options.signal)) throw passwordRequired('Office')
  } else if(['.odt','.ods','.odp'].includes(ext)) {
    const zip=await openZip(path,options),manifest='META-INF/manifest.xml'
    if(!zip.entries.some(entry=>entry.name===manifest)) return
    const xml=await zip.xml(manifest)
    if(children(xml.documentElement,'file-entry').some(file=>namespaceOf(file)===odfManifest &&
      children(file,'encryption-data').some(data=>namespaceOf(data)===odfManifest))) throw passwordRequired('OpenDocument')
  } else if(['.key','.numbers','.pages'].includes(ext)) {
    const {entries}=await openZip(path,options)
    // Apple TSPersistence 的包根口令验证器是 .iwpv 和 .iwpv2；Data/ 里的同名附件不算。
    if(entries.some(({name})=>name==='.iwpv2'||name==='.iwpv')) throw passwordRequired('iWork')
    if(!entries.some(({name})=>['Index/Document.iwa','Index.zip','index.xml','index.apxl','index.xml.gz','index.apxl.gz'].includes(name))) {
      throw new LookError('unsupported','无法识别 iWork 文档包，未打开 App。请提供可直接打开的副本。')
    }
  }
}

const fontObfuscation=new Set(['http://www.idpf.org/2008/embedding','http://ns.adobe.com/pdf/enc#RC'])
const fontType=/^(?:font\/(?:ttf|otf|woff2?|sfnt|collection)|application\/(?:vnd\.ms-opentype|font-(?:woff|sfnt)|x-font-(?:ttf|truetype|opentype|otf|woff)))$/i
/** 返回字体混淆引用。其他加密算法在读取 OPF / 章节之前就能判断。 */
export async function epubObfuscatedFonts(zip,resolve) {
  const path='META-INF/encryption.xml'
  if(!zip.entries.some(entry=>entry.name===path)) return []
  const fonts=[]
  for(const entry of elements(await zip.xml(path),'EncryptedData')) {
    const method=children(entry,'EncryptionMethod')[0]?.getAttribute('Algorithm')
    const references=children(children(entry,'CipherData')[0],'CipherReference')
    if(!fontObfuscation.has(method) || references.length!==1) throw protectedEpub()
    const uri=references[0].getAttribute('URI')
    if(!uri) throw protectedEpub()
    fonts.push(resolve('',uri))
  }
  return fonts
}
const protectedEpub=()=>new LookError('encrypted','EPUB 内容受 DRM 或加密保护，请提供可阅读的无保护副本。')
export async function checkEpubFonts(paths,selected,others) {
  if(!paths.length) return
  const protectedPaths=new Set(paths),fonts=new Set()
  if(protectedPaths.has(undefined)) throw protectedEpub()
  function inspect(manifest) {
    for(const {entry,mime} of manifest.values()) {
      if(!protectedPaths.has(entry)) continue
      if(!fontType.test(mime)) throw protectedEpub()
      fonts.add(entry)
    }
  }
  inspect(selected)
  // 加密声明属于整个容器。首选版本未列的字体需核对其他版本的清单，同一路径不能同时是正文。
  if(fonts.size<protectedPaths.size) for await(const manifest of others) inspect(manifest)
  if(fonts.size<protectedPaths.size) throw protectedEpub()
}
