import test from 'node:test'
import assert from 'node:assert/strict'
import { createEpub } from '../../lib/look/doc/epub.js'
import { zipFixture } from './fixtures/doc/zip-fixture.js'

const config={doc:{maxPages:10,maxZipEntries:100,maxUnzippedMB:3,maxXmlMB:1}}
const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZoQAAAAASUVORK5CYII=','base64')
function epub(t,{ncx=false,unsafe=false,svg,doctype=false}={}) {
  const xhtml=body=>(doctype?'<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">':'')+'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>metadata title</title></head><body>'+body+'</body></html>'
  const toc=ncx?'toc.ncx':'nav.xhtml'
  const imageName=svg?'p.svg':'p.png', mime=svg?'image/svg+xml':'image/png'
  return zipFixture(t,'test.epub',{
    mimetype:'application/epub+zip',
    'META-INF/container.xml':'<container><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'OPS/book.opf':'<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>一册书</dc:title><dc:creator>作者甲</dc:creator></metadata><manifest><item id="a" href="text/a.xhtml" media-type="application/xhtml+xml"/><item id="z" href="text/z.xhtml" media-type="application/xhtml+xml"/><item id="toc" href="'+toc+'" '+(ncx?'media-type="application/x-dtbncx+xml"':'properties="nav" media-type="application/xhtml+xml"')+'/><item id="photo" href="img/'+imageName+'" media-type="'+mime+'"/><item id="remote" href="https://example.invalid/e.png" media-type="image/png"/></manifest><spine toc="toc"><itemref idref="z"/><itemref idref="a"/></spine></package>',
    ['OPS/'+toc]:ncx?(doctype?'<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">':'')+'<ncx><navMap><navPoint><navLabel><text>卷首</text></navLabel><content src="text/z.xhtml"/></navPoint><navPoint><navLabel><text>卷末</text></navLabel><content src="text/a.xhtml"/></navPoint></navMap></ncx>':
      xhtml('<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol><li><a href="text/z.xhtml">卷首</a></li><li><a href="text/a.xhtml">卷末</a></li></ol></nav>'),
    'OPS/text/a.xhtml':xhtml('<p>最后一章</p>'),
    'OPS/text/z.xhtml':unsafe?'<!DOCTYPE html [<!ENTITY ext SYSTEM "file:///private/nonexistent">]>'+xhtml('<p>&ext;</p>'):xhtml('<h1>卷首</h1><p>开篇</p><h2>小节甲</h2><p>正文 <em>one</em> two</p><img src="../img/'+imageName+'" alt="猫头鹰"/><img src="https://example.invalid/e.png"/><script>never show script</script><style>never show CSS</style><span hidden="">never show hidden</span>'),
    ['OPS/img/'+imageName]:svg??pixel,
  })
}
test('EPUB 依 spine 顺序、nav 章名与 h 标题分节，包内图按锚点读取', async t=>{
  const book=createEpub({config}),file=await epub(t),doc=await book.open(file)
  assert.equal(doc.title,'一册书');assert.equal(doc.meta.author,'作者甲')
  assert.deepEqual(doc.outline.map(x=>[x.anchor,x.label]),[['sec1','卷首'],['sec1.1','小节甲'],['sec2','卷末']])
  assert.match(doc.parts[1].text,/正文 one two/)
  assert.doesNotMatch(doc.parts.map(x=>x.text).join(''),/never show|metadata title/)
  assert.equal(doc.meta.images.length,1)
  assert.equal(doc.meta.images[0].anchor,'img1')
  assert.deepEqual(await book.readImage(file,doc,1),pixel)
  await assert.rejects(book.readImage(file,doc,2),{code:'bad_anchor'})
})
test('EPUB2 的 NCX 也能命名章节，章节上限说明剩余',async t=>{
  const book=createEpub({config:{doc:{...config.doc,maxPages:1}}}),doc=await book.open(await epub(t,{ncx:true}))
  assert.equal(doc.outline[0].label,'卷首')
  assert.equal(doc.parts.some(part=>part.text.includes('最后一章')),false)
  assert.match(doc.warnings.join(),/1.*章/)
})
test('含实体声明的 XHTML 在提取正文前拒绝',async t=>{
  await assert.rejects(createEpub({config}).open(await epub(t,{unsafe:true})),{code:'unsupported'})
})

test('静态 SVG 可读，外部填充、脚本及伪装的位图不会交给图像解码器',async t=>{
  const book=createEpub({config})
  const make=async inner=>{
    const file=await epub(t,{svg:'<svg xmlns="http://www.w3.org/2000/svg">'+inner+'</svg>'})
    const doc=await book.open(file)
    return book.readImage(file,doc,1)
  }
  assert.match((await make('<circle cx="5" cy="5" r="4" fill="red"/>')).toString(),/circle/)
  for (const content of ['<rect fill="url(https://example.invalid/external)"/>','<script>bad()</script>']) {
    await assert.rejects(make(content),{code:'unsupported'})
  }
  const file=await epub(t),doc=await book.open(file)
  doc.meta.images[0].entry='OPS/text/a.xhtml'
  await assert.rejects(book.readImage(file,doc,1),{code:'unsupported'})
})

test('带外部标识 DOCTYPE 的 EPUB2 章节和 NCX 照常读取',async t=>{
  const doc=await createEpub({config}).open(await epub(t,{ncx:true,doctype:true}))
  assert.equal(doc.outline[0].label,'卷首')
  assert.match(doc.parts.map(part=>part.text).join('\n'),/开篇/)
})
