import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { runProcess } from '../../lib/process.js'
import { createOffice, readOfficeText } from '../../lib/look/doc/office.js'
import { createWord } from '../../lib/look/doc/word.js'
import { createSlides } from '../../lib/look/doc/slides.js'
import { createSheets } from '../../lib/look/doc/sheets.js'
import { createEpub } from '../../lib/look/doc/epub.js'
import { archive, temp } from './fixtures/doc/archive-fixture.js'
import { compound } from './fixtures/doc/compound-fixture.js'

const encrypted=error=>error.code==='encrypted' && /密码|受保护|DRM/.test(error.message)
const config={doc:{maxPages:5,maxZipEntries:100,maxUnzippedMB:1,maxXmlMB:1,office:{kit:'/missing-media-look.js',timeoutSeconds:120,automation:true}},process:{timeoutSeconds:10,maxOutputMB:2,killGraceMs:50}}
function setup(t,dir,other) {
  const run=(cmd,args,options)=>cmd==='/usr/bin/unzip'?runProcess(cmd,args,options):
    other?other(cmd,args,options):Promise.reject(Error('不应启动转换、文字降级或自动化进程'))
  const office=createOffice({config,tmpDir:dir,run})
  t.after(()=>office.close())
  return {config,office,run}
}
const readers={'doc':createWord,'odt':createWord,'xls':createSheets,'ods':createSheets,'ppt':createSlides,'odp':createSlides}
const odf=encrypted=>'<m:manifest xmlns:m="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><m:file-entry m:full-path="content.xml" m:media-type="text/xml">'+(encrypted?'<m:encryption-data><m:algorithm m:algorithm-name="Blowfish CFB"/></m:encryption-data>':'<!-- <m:encryption-data/> -->')+'</m:file-entry></m:manifest>'
for(const ext of ['odt','ods','odp']) test(ext+' 的 manifest 标明加密时，读取器和转换器都在转换之前报密码',async t=>{
  const dir=await temp(t),file=archive(join(dir,'a.'+ext),{'META-INF/manifest.xml':odf(true),'content.xml':Buffer.from([255,128])})
  const api=setup(t,dir)
  await assert.rejects(readers[ext](api).open(file),encrypted)
  await assert.rejects(api.office.renderImages(file,{pages:[1]}),encrypted)
  if(ext==='odt') await assert.rejects(readOfficeText(file,api),encrypted)
})
test('普通 ODF 清单中的注释不会被当成加密',async t=>{
  const dir=await temp(t),api=setup(t,dir)
  const file=archive(join(dir,'a.ods'),{'META-INF/manifest.xml':odf(false),'content.xml':'<doc/>'})
  await assert.rejects(api.office.convert(file,'xlsx'),{code:'unavailable'})
})
function fib(flags) {
  const bytes=Buffer.alloc(4096)
  bytes.writeUInt16LE(0xa5ec);bytes.writeUInt16LE(0xc1,2);bytes.writeUInt16LE(flags,10)
  return bytes
}
function workbook(locked) {
  // BIFF8 BOF、可选 WriteProtect，接 FilePass（XOR）或普通记录中的同样字节。
  return Buffer.concat([Buffer.from('0908100000060500bb0dcc07410000000600000086000000','hex'),
    Buffer.from(locked?'2f000600000034127856':'130002002f00','hex'),Buffer.from('0a000000','hex')])
}
function presentation(token,editId) {
  const current=Buffer.alloc(32),document=Buffer.alloc(4096),at=408
  current.writeUInt16LE(0x0ff6,2);current.writeUInt32LE(24,4);current.writeUInt32LE(20,8)
  current.writeUInt32LE(token,12);current.writeUInt32LE(at,16);current.writeUInt16LE(0x03f4,22)
  document.writeUInt16LE(0x0ff5,at+2);document.writeUInt32LE(editId?32:28,at+4)
  if(editId) document.writeUInt32LE(editId,at+36)
  return {'Current User':current,'PowerPoint Document':document}
}
for(const [ext,locked,plain] of [
  ['doc',{WordDocument:fib(0x1100)},{WordDocument:fib(0x1c00)}],
  ['xls',{Workbook:workbook(true)},{Workbook:workbook(false)}],
  ['ppt',presentation(0xf3d1c4df,2),presentation(0xe391c05f,0)],
]) test(ext+' 按根流里的打开密码标记报告，写保护或内容里相同字节不误报',async t=>{
  const dir=await temp(t),api=setup(t,dir),file=join(dir,'a.'+ext)
  await writeFile(file,compound(locked))
  await assert.rejects(readers[ext](api).open(file),encrypted)
  await assert.rejects(api.office.renderImages(file,{pages:[1]}),encrypted)
  if(ext==='doc') await assert.rejects(readOfficeText(file,api),encrypted)
  await writeFile(file,compound(plain))
  await assert.rejects(api.office.convert(file,'pdf'),{code:'unavailable'})
})
test('部分加密 PPT 保留普通的 Current User 标记，实际编辑记录仍指向加密会话',async t=>{
  const dir=await temp(t),api=setup(t,dir),file=join(dir,'a.ppt')
  await writeFile(file,compound(presentation(0xe391c05f,2)))
  await assert.rejects(createSlides(api).open(file),encrypted)
})
test('坏 CFB 的循环目录链有界退出，不当作密码',async t=>{
  const dir=await temp(t),api=setup(t,dir),file=join(dir,'bad.xls'),bytes=compound({Book:workbook(true)})
  bytes.writeUInt32LE(1,2*512+128+72);bytes.writeUInt16LE(14,2*512+128+64)
  await writeFile(file,bytes);await assert.rejects(api.office.convert(file,'xlsx'),{code:'unsupported'})
})

const idpf='http://www.idpf.org/2008/embedding',adobe='http://ns.adobe.com/pdf/enc#RC'
function encryption(algorithm,path) {
  return '<x:EncryptedData><x:EncryptionMethod Algorithm="'+algorithm+'"/><x:CipherData><x:CipherReference URI="'+path+'"/></x:CipherData></x:EncryptedData>'
}
function ebook(dir,entries,chapter='<html><body><p>可读正文</p></body></html>') {
  return archive(join(dir,'book.epub'),{
    'META-INF/container.xml':'<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
    'META-INF/rights.xml':'<rights>Copyright notice</rights>',
    'META-INF/encryption.xml':'<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:x="http://www.w3.org/2001/04/xmlenc#">'+entries+'</encryption>',
    'OPS/book.opf':'<package><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="f" href="regular" media-type="font/otf"/></manifest><spine><itemref idref="c"/></spine></package>',
    'OPS/chapter.xhtml':chapter,'OPS/regular':Buffer.from([8,7,6]),
  })
}
test('EPUB 加密的章节或混在字体中的 DRM 在解析密文之前报受保护',async t=>{
  const dir=await temp(t),book=createEpub({config})
  for(const algorithm of ['http://www.w3.org/2001/04/xmlenc#aes128-cbc',idpf]) {
    const file=ebook(dir,encryption(adobe,'OPS/regular')+encryption(algorithm,'OPS/chapter.xhtml'),Buffer.from([0xff,0x88]))
    await assert.rejects(book.open(file),encrypted)
  }
})
test('EPUB 的权利说明、标准和 Adobe 字体混淆不阻挡读正文；字体按 OPF 类型识别',async t=>{
  const dir=await temp(t),book=createEpub({config})
  for(const algorithm of [idpf,adobe]) assert.match((await book.open(ebook(dir,encryption(algorithm,'OPS/regular')))).parts[0].text,/可读正文/)
})
test('iWork 的包根密码验证器在任何 Apple event 前识别，目录里的同名素材不算',async t=>{
  const dir=await temp(t),calls=[]
  const api=setup(t,dir,async(cmd,args)=>{
    calls.push(args[3])
    if(args[3]==='status') return {stdout:'{"running":true}'}
    if(args[3]==='export') await writeFile(args[6],'PDF')
    return {stdout:'{}'}
  })
  for(const [name,app,ext,format] of [['.iwpv2','Pages','pages','docx'],['.iwpv','Numbers','numbers','xlsx'],['.iwpv2','Keynote','key','pdf']]) {
    const path=archive(join(dir,'a.'+ext),{[name]:Buffer.alloc(120),'Index/Document.iwa':Buffer.from([231,255])})
    await assert.rejects(api.office.exportWithApp(app,path,format),encrypted)
    assert.deepEqual(calls,[])
  }
  const path=archive(join(dir,'a.key'),{'Index/Document.iwa':'abc','Data/image.iwpv2':'embedded item','unused.iwpv2':'unrelated root file'})
  await api.office.exportWithApp('Keynote',path,'pdf')
  assert.deepEqual(calls,['status','export','cleanup'])
})
test('无法识别的 iWork 输入不会交给 App 打开',async t=>{
  const dir=await temp(t),api=setup(t,dir),file=join(dir,'old.pages')
  await writeFile(file,'unknown')
  await assert.rejects(api.office.exportWithApp('Pages',file,'docx'),{code:'unsupported'})
})

const script=await readFile(new URL('../../lib/look/doc/iwork.jxa.js',import.meta.url),'utf8')
test('假 JXA 对要求交互的打开请求设置不交互和短时限，保留其他文档',()=>{
  const opened=[],closed=[],foreign={file:()=>'/other/document',close:()=>closed.push('other')}
  const error={isNil:()=>false,code:-1713}
  const app={running:()=>true,open:()=>{opened.push('interactive');throw Error('交互式打开会弹窗')},documents:()=>[foreign]}
  const $=Object.assign(path=>({stringByResolvingSymlinksInPath:path}),{
    NSAppleEventSendWaitForReply:3,NSAppleEventSendNeverInteract:16,
    NSURL:{fileURLWithPath:path=>path},NSAppleEventDescriptor:{
      descriptorWithBundleIdentifier:id=>id,descriptorWithFileURL:path=>path,listDescriptor:{insertDescriptorAtIndex(){}},
      appleEventWithEventClassEventIDTargetDescriptorReturnIDTransactionID:()=>({
        setParamDescriptorForKeyword(){},sendEventWithOptionsTimeoutError(mode,seconds,ref){opened.push({mode,seconds});ref[0]=error;return null},
      }),
    },
  })
  const run=runInNewContext(script+'\nrun',{Application:()=>app,ObjC:{import(){},unwrap:x=>x},Ref:()=>({}),$,Path:path=>path})
  assert.throws(()=>run(['export','com.apple.Pages','/private/copy','/private/out','PDF','','8']),/-1713/)
  assert.equal(opened.length,1);assert.equal(opened[0].mode&16,16);assert.ok(opened[0].seconds>0&&opened[0].seconds<=10)
  run(['cleanup','com.apple.Pages','/private/copy','/private/out','keep'])
  assert.deepEqual(closed,[])
})
test('iWork 的无交互拒绝给出可操作的说明，清理失败不会掩盖打开原因',async t=>{
  const dir=await temp(t),file=archive(join(dir,'a.key'),{'Index/Document.iwa':'clear'})
  const calls=[],api=setup(t,dir,async(cmd,args,options)=>{
    const mode=args[3];calls.push(mode)
    if(mode==='status') return {stdout:'{"running":true}'}
    if(mode==='export') throw Object.assign(Error('osascript'),{stderr:'Apple event -1713'})
    assert.ok(options.timeoutMs<=10000,'清理不能再等整整 120 秒')
    throw Error('cleanup timed out')
  })
  await assert.rejects(api.office.exportWithApp('Keynote',file,'pdf'),e=>e.code==='unsupported'&&/交互|密码/.test(e.message))
  assert.deepEqual(calls,['status','export','cleanup']);assert.deepEqual(await readdir(dir),['a.key'])
})
test('ODF 扩展命名空间里的同名标记不会把可读文档误报成加密',async t=>{
  const dir=await temp(t),api=setup(t,dir)
  const manifest=odf(false).replace('<!-- <m:encryption-data/> -->','<x:encryption-data xmlns:x="urn:other:extension"/>')
  const path=archive(join(dir,'open.odt'),{'META-INF/manifest.xml':manifest,'content.xml':'<doc/>'})
  await assert.rejects(api.office.convert(path,'docx'),{code:'unavailable'})
})
test('iWork 清理只关闭私有副本；其他窗口还开着时不退出 App',()=>{
  const closed=[]
  const ours={file:()=>'/staged/input.key',close:()=>closed.push('own')}
  const foreign={file:()=>'/mine/input.key',close:()=>closed.push('foreign')}
  const app={running:()=>true,documents:()=>[foreign,ours].filter(doc=>doc!==ours || !closed.length),windows:()=>['other window'],quit:()=>closed.push('quit')}
  const $=path=>({stringByResolvingSymlinksInPath:path})
  const run=runInNewContext(script+'\nrun',{Application:()=>app,ObjC:{import(){},unwrap:x=>x},$})
  run(['cleanup','com.apple.Keynote','/staged/input.key','','quit'])
  assert.deepEqual(closed,['own'])
  app.documents=()=>[]
  run(['cleanup','com.apple.Keynote','/staged/input.key','','quit'])
  assert.deepEqual(closed,['own'])
})

function renditions(dir,protectedPath,fontHref,extraMetadata='') {
  const mime='application/oebps-package+xml'
  const opf=font=>'<package><manifest><item id="c" href="body.xhtml" media-type="application/xhtml+xml"/>'+font+'</manifest><spine><itemref idref="c"/></spine></package>'
  return archive(join(dir,'renditions.epub'),{
    'META-INF/container.xml':'<container><rootfiles><rootfile full-path="Text/book.opf" media-type="'+mime+'"/><rootfile full-path="Print/book.opf" media-type="'+mime+'"/></rootfiles></container>',
    'META-INF/encryption.xml':'<encryption xmlns:x="http://www.w3.org/2001/04/xmlenc#">'+encryption(idpf,protectedPath)+'</encryption>',
    'Text/book.opf':opf(''),'Text/body.xhtml':'<html><body><p>可读的首选版本</p></body></html>',
    'Print/book.opf':opf('<item id="f" href="'+fontHref+'" media-type="font/otf"/>'+extraMetadata),
    'Print/body.xhtml':Buffer.from([0xff]),'Print/title.otf':Buffer.from([8,7,6]),
  })
}
test('第二版独有的标准混淆字体按其 OPF 核实，不读第二版正文字节',async t=>{
  const dir=await temp(t),book=createEpub({config})
  const doc=await book.open(renditions(dir,'Print/title.otf','title.otf'))
  assert.deepEqual(doc.parts.map(part=>part.text),['可读的首选版本'])
})
test('其他 OPF 伪称正文是字体、未列出字体或 OPF 元数据超限时不放行',async t=>{
  const dir=await temp(t),book=createEpub({config})
  await assert.rejects(book.open(renditions(dir,'Text/body.xhtml','../Text/body.xhtml')),encrypted)
  await assert.rejects(book.open(renditions(dir,'Print/unknown.otf','title.otf')),encrypted)
  const limited=createEpub({config:{...config,doc:{...config.doc,maxXmlMB:0.001}}})
  const path=renditions(dir,'Print/title.otf','title.otf','<!--'+'x'.repeat(2000)+'-->')
  await assert.rejects(limited.open(path),{code:'too_large'})
})
