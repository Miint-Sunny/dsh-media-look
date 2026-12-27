import { test } from 'node:test'
import assert from 'node:assert/strict'
import { open,readFile,rename,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { archive,temp } from './fixtures/doc/archive-fixture.js'
import { createWord } from '../../lib/look/doc/word.js'
import { createEpub } from '../../lib/look/doc/epub.js'
import { windowsZip,unicodePath } from './fixtures/doc/windows-zip.js'
import { listZip,readZipEntry,openZip,resolveZipTarget,verifyZip } from '../../lib/look/doc/zip.js'

const limits={maxZipEntries:20,maxUnzippedMB:1}
test('ZIP 精确读取单项，保留二进制和字面方括号，拒绝不存在的通配名和外部实体',async t=>{
 const dir=await temp(t), data=Buffer.from([0,0xff,0x80,0,0x41])
 const path=archive(join(dir,'file.zip'),{'[Content_Types].xml':'<Types/>','other.xml':'<r/>','word/img.bin':data,'bad.xml':'<!DOCTYPE x [<!ENTITY e SYSTEM "file:///outside">]><x>&e;</x>'})
 const entries=await listZip(path,{limits})
 assert.equal(entries.length,4); assert.equal(entries.find(e=>e.name==='word/img.bin').size,5)
 assert.deepEqual(await readZipEntry(path,'word/img.bin',{maxBytes:5,limits}),data)
 const zip=await openZip(path,{limits}); assert.equal((await zip.xml('[Content_Types].xml')).documentElement.localName,'Types')
 await assert.rejects(zip.read('*.xml'),{code:'unsupported'})
 await assert.rejects(zip.xml('bad.xml'),{code:'unsupported'})
 assert.equal(resolveZipTarget('word/document.xml','../media/i.png'),'media/i.png')
 for(const dest of ['../../bad','https://example.org/x','//server/foo','%2e%2e/%2e%2e/evil']) assert.throws(()=>resolveZipTarget('word/document.xml',dest),{code:'unsupported'})
})
test('ZIP 拒绝数量、总大小、虚报中央目录大小、重复名、路径逃逸和加密标记',async t=>{
 const dir=await temp(t), path=archive(join(dir,'file.zip'),{one:'abc',two:'1234'}), data=await readFile(path)
 await assert.rejects(listZip(path,{limits:{...limits,maxZipEntries:1}}),{code:'too_large'})
 await assert.rejects(listZip(path,{limits:{...limits,maxUnzippedMB:0.000005}}),{code:'too_large'})
 const central=data.indexOf(Buffer.from([80,75,1,2])), second=data.indexOf(Buffer.from([80,75,1,2]),central+4)
 for(const [name,modify,code] of [
  ['oversize',b=>b.writeUInt32LE(0xff0000,central+24),'too_large'],
  ['duplicate',b=>b.write('one',second+46),'unsupported'],
  ['encrypted',b=>b.writeUInt16LE(1,central+8),'encrypted'],
 ]){const bad=Buffer.from(data);modify(bad); const f=join(dir,name);await writeFile(f,bad);await assert.rejects(listZip(f,{limits}),{code})}
 for(const name of ['../escape','/escape','foo\\bar','a\nb']) {
  await assert.rejects(listZip(archive(join(dir,'unsafe.zip'),{[name]:'x'}),{limits}),{code:'unsupported'})
 }
 await assert.rejects(readZipEntry(path,'two',{limits,maxBytes:3}),{code:'too_large'})
})
test('读取目录的次数不随条目数增长；条目较大或顺序打乱时不多读数据',async t=>{
  const path=join(await temp(t),'many.zip'), budget={maxZipEntries:1000,maxUnzippedMB:10}
  const measured=async()=>{
    const handle=await open(path,'r'), used={reads:0,bytes:0}
    const file={stat:()=>handle.stat(),read:async(...args)=>{const result=await handle.read(...args);used.reads++;used.bytes+=result.bytesRead;return result}}
    try {used.names=(await listZip(file,{limits:budget})).map(entry=>entry.name)} finally {await handle.close()}
    return used
  }
  const names=Array.from({length:600},(_,n)=>'d/'+String(n).padStart(4,'0')+'.txt')
  const small=windowsZip(names.map((name,n)=>({name,data:'第 '+n+' 项',descriptor:n%2?'signed':undefined})))
  await writeFile(path,small)
  const together=await measured()
  assert.deepEqual(together.names,names)
  assert.ok(together.reads<20,'实际读取 '+together.reads+' 次')
  // 中央目录倒序，本地头要往回跳着读。
  const end=small.length-22, start=small.readUInt32LE(end+16), length=46+names[0].length
  const records=names.map((_,n)=>small.subarray(start+n*length,start+(n+1)*length))
  await writeFile(path,Buffer.concat([small.subarray(0,start),...records.reverse(),small.subarray(end)]))
  const shuffled=await measured()
  assert.deepEqual(shuffled.names,[...names].reverse())
  assert.ok(shuffled.bytes<600*4096+200000,'实际读取 '+shuffled.bytes+' 字节')
  await writeFile(path,windowsZip(names.slice(0,20).map(name=>({name,method:0,data:Buffer.alloc(200000,7)}))))
  const large=await measured()
  assert.deepEqual(large.names,names.slice(0,20))
  assert.ok(large.bytes<400000,'实际读取 '+large.bytes+' 字节')
})

test('目录谎报比实际小的长度也不能绕过读取上限',async t=>{
  const dir=await temp(t), path=archive(join(dir,'lie.zip'),{payload:'x'.repeat(80000)})
  const data=await readFile(path), central=data.indexOf(Buffer.from([80,75,1,2]));data.writeUInt32LE(8,central+24)
  await writeFile(path,data)
  await assert.rejects(readZipEntry(path,'payload',{limits,maxBytes:8}),{code:'too_large'})
})

test('Windows DOCX 关系引用 UTF-8 图片名，EPUB 的旧代码页和 Unicode 路径可以串起正文',async t=>{
  const dir=await temp(t), docx=join(dir,'sample.docx'), epub=join(dir,'sample.epub')
  const picture=Buffer.from([137,80,78,71,255,0,17])
  await writeFile(docx,windowsZip([
    {name:'word/document.xml',data:'<w:document xmlns:w="w" xmlns:a="a" xmlns:r="r"><w:body><w:p><w:r><w:t>合成文档</w:t></w:r><w:drawing><a:blip r:embed="photo"/></w:drawing></w:p></w:body></w:document>'},
    {name:'word/_rels/document.xml.rels',data:'<Relationships><Relationship Id="photo" Type="office/image" Target="media/%E6%8F%92%E5%9B%BE.png"/></Relationships>'},
    {name:'word/media/插图.png',flags:0x0800,method:0,data:picture},
  ]))
  const config={doc:{...limits,maxPages:10,maxXmlMB:1,textChunkChars:300}}
  const word=createWord({config}), doc=await word.open(docx)
  assert.equal(doc.parts[0].text,'合成文档')
  assert.deepEqual(await word.readImage(docx,'img1'),picture)
  const opfName=Buffer.from('OPS/caf\x82.opf','latin1')
  const chapterName=Buffer.from('OPS/\xd5\xc2\xbd\xda.xhtml','latin1')
  await writeFile(epub,windowsZip([
    {name:'META-INF/container.xml',data:'<container><rootfile full-path="OPS/caf%C3%A9.opf"/></container>'},
    {name:opfName,descriptor:'unsigned',data:'<package><manifest><item id="ch" href="章节.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch"/></spine></package>'},
    {name:chapterName,extra:unicodePath(chapterName,'OPS/章节.xhtml'),descriptor:'signed',data:'<html><body><h1>秋雨</h1><p>桥下的水声。</p></body></html>'},
  ]))
  const book=await createEpub({config}).open(epub)
  assert.deepEqual(book.outline.map(item=>item.label),['秋雨'])
  assert.equal(book.parts[0].text,'桥下的水声。')
})

test('Unicode Path 校验失配时读旧名，两个名字都必须安全，UTF-8 标志不能掩盖坏编码',async t=>{
  const dir=await temp(t), path=join(dir,'paths.zip'), raw=Buffer.from('caf\x82.txt','latin1')
  await writeFile(path,windowsZip([{name:raw,extra:unicodePath(raw,'forged.txt',123),data:'original'}]))
  assert.equal((await readZipEntry(path,'café.txt',{limits})).toString(),'original')
  await assert.rejects(readZipEntry(path,'forged.txt',{limits}),{code:'unsupported'})
  for (const [name,extra,flags] of [
    [raw,unicodePath(raw,'../escape')],
    [Buffer.from('../bad'),unicodePath(Buffer.from('../bad'),'plain')],
    [raw,Buffer.alloc(0),0x0800],
    [Buffer.from('\ufeff../escape'),Buffer.alloc(0),0x0800],
    [raw,Buffer.from([0x75,0x70,10,0,1])],
  ]) {
    await writeFile(path,windowsZip([{name,extra,flags,data:'x'}]))
    await assert.rejects(listZip(path,{limits}),{code:'unsupported'})
  }
  await writeFile(path,windowsZip([{name:raw,extra:unicodePath(raw,'same'),data:'a'},{name:'same',data:'b'}]))
  await assert.rejects(listZip(path,{limits}),{code:'unsupported'})
})

test('拒绝损坏的起点、压缩流、CRC 与本地记录，校验未读取的 Office 部件也受解压上限约束',async t=>{
  const dir=await temp(t), path=join(dir,'bad.zip')
  const valid=windowsZip([{name:'first',data:'text',method:0},{name:'payload',data:'z'.repeat(120000),descriptor:'signed'}])
  const end=valid.length-22, central=valid.readUInt32LE(end+16), second=central+46+5
  const payloadLocal=valid.readUInt32LE(second+42), payloadStart=payloadLocal+30+7
  const descriptor=payloadStart+valid.readUInt32LE(second+20)
  for (const [change,code] of [
    [b=>b.writeUInt32LE(central,second+42),'unsupported'],
    [b=>b.writeUInt32LE(0,second+42),'unsupported'],
    [b=>b.write('else!',30),'unsupported'],
    [b=>b.writeUInt16LE(1,6),'encrypted'],
    [b=>{ b.writeUInt16LE(12,8); b.writeUInt16LE(12,central+10) },'unsupported'],
    [b=>{ b[payloadStart]=0xff },'unsupported'],
    [b=>{ b[35]^=1 },'unsupported'],
    [b=>{ b[descriptor+4]^=1 },'unsupported'],
    [b=>{ b.writeUInt32LE(10,second+24); b.writeUInt32LE(10,descriptor+12) },'too_large'],
  ]) {
    const bytes=Buffer.from(valid); change(bytes); await writeFile(path,bytes)
    await assert.rejects(verifyZip(path,{limits}),{code})
  }
  await writeFile(path,valid)
  await verifyZip(path,{limits})
})

test('同一次 ZIP 的并发读共用解压限额，已取消的读取不进入缓存',async t=>{
  const dir=await temp(t), path=join(dir,'budget.zip'), controller=new AbortController()
  await writeFile(path,windowsZip([{name:'part.xml',data:'<x/>',method:0}]))
  const zip=await openZip(path,{limits:{...limits,maxUnzippedMB:0.000004},signal:controller.signal})
  const reads=await Promise.allSettled([zip.read('part.xml'),zip.read('part.xml')])
  assert.equal(reads.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(reads.find(x=>x.status==='rejected').reason.code,'too_large')
  const cached=await openZip(path,{limits,signal:controller.signal}); await cached.xml('part.xml')
  controller.abort()
  await assert.rejects(cached.xml('part.xml'),{name:'AbortError'})
})

test('已建好的 ZIP 索引不能用来读取被替换的文件',async t=>{
  const dir=await temp(t), path=join(dir,'original.zip'), replacement=join(dir,'replacement')
  const data=windowsZip([{name:'part',method:0,data:'same bytes'}])
  await writeFile(path,data)
  const zip=await openZip(path)
  data.fill(0,0,30)
  await writeFile(replacement,data); await rename(replacement,path)
  await assert.rejects(zip.read('part'),{code:'unsupported'})
})

const legacyName=(prefix,hex,suffix)=>Buffer.concat([Buffer.from(prefix),Buffer.from(hex,'hex'),Buffer.from(suffix)])

test('无 Unicode 字段的 Windows EPUB 按 OPF 引用读中日韩章节',async t=>{
  const dir=await temp(t),path=join(dir,'legacy.epub')
  const chapters=[['章节','d5c2bdda'],['臺灣','bb4fc657'],['巻頭','8aaa93aa'],['한글','c7d1b1db']]
  const opf='<package><manifest>'+chapters.map(([name],i)=>'<item id="c'+i+'" href="'+name+'.xhtml" media-type="application/xhtml+xml"/>').join('')+'</manifest><spine>'+
    chapters.map((_,i)=>'<itemref idref="c'+i+'"/>').join('')+'</spine></package>'
  await writeFile(path,windowsZip([
    {name:'META-INF/container.xml',data:'<container><rootfile full-path="OPS/book.opf"/></container>'},
    {name:'OPS/book.opf',data:opf},
    ...chapters.map(([,hex],i)=>({name:legacyName('OPS/',hex,'.xhtml'),data:'<html><body><p>第 '+(i+1)+' 篇</p></body></html>'})),
  ]))
  const book=await createEpub({config:{doc:limits}}).open(path)
  assert.deepEqual(book.parts.map(part=>part.text),['第 1 篇','第 2 篇','第 3 篇','第 4 篇'])
})

test('DOCX 的非 ASCII 图片名仅按实际关系定位，合法 GBK 可取回字节',async t=>{
  const dir=await temp(t),path=join(dir,'legacy.docx'),picture=Buffer.from('89504e4701020304','hex')
  await writeFile(path,windowsZip([
    {name:'word/document.xml',data:'<w:document xmlns:w="w" xmlns:a="a" xmlns:r="r"><w:body><w:p><w:r><w:t>图示</w:t></w:r><w:drawing><a:blip r:embed="image"/></w:drawing></w:p></w:body></w:document>'},
    {name:'word/_rels/document.xml.rels',data:'<Relationships><Relationship Id="image" Type="office/image" Target="media/%E6%8F%92%E5%9B%BE.png"/></Relationships>'},
    {name:legacyName('word/media/','b2e5cdbc','.png'),data:picture},
  ]))
  const word=createWord({config:{doc:limits}}),doc=await word.open(path)
  assert.deepEqual(doc.meta.images.map(item=>item.anchor),['img1'])
  assert.deepEqual(await word.readImage(path,'img1'),picture)
})

test('旧名引用有两个候选就拒绝，有精确名称时优先，缺失或显式 Unicode 不猜',async t=>{
  const path=join(await temp(t),'ambiguous.zip'),ref='OPS/上海.xml'
  const gbk=legacyName('OPS/','c9cfbaa3','.xml'),big5=legacyName('OPS/','a457aefc','.xml')
  const base=[{name:gbk,data:'<gbk/>'},{name:big5,data:'<big5/>'}]
  await writeFile(path,windowsZip(base))
  let zip=await openZip(path,{limits})
  await assert.rejects(zip.xml(ref),error=>error.code==='unsupported' && /多个|歧义/.test(error.message))
  await assert.rejects(zip.xml('OPS/北京.xml'),{code:'unsupported'})
  assert.ok(!zip.entries.some(entry=>entry.name===ref),'清单保留目录标准名')
  await writeFile(path,windowsZip([...base,{name:ref,flags:0x800,data:'<exact/>'}]))
  zip=await openZip(path,{limits})
  assert.equal((await zip.xml(ref)).documentElement.nodeName,'exact')
  await writeFile(path,windowsZip([{name:gbk,extra:unicodePath(gbk,'OPS/正式名.xml'),data:'<canonical/>'}]))
  zip=await openZip(path,{limits})
  await assert.rejects(zip.xml(ref),{code:'unsupported'})
})

test('旧名引用共用同一 XML 的缓存，受单项 XML 字节上限约束',async t=>{
  const path=join(await temp(t),'part.zip'),raw=legacyName('OPS/','d5c2bdda','.xml'),ref='OPS/章节.xml'
  await writeFile(path,windowsZip([{name:raw,data:'<x/>'}]))
  const zip=await openZip(path,{limits:{...limits,maxUnzippedMB:4/1e6}})
  assert.equal((await readZipEntry(path,ref,{limits})).toString(),'<x/>')
  const native=zip.entries[0].name
  assert.equal(await zip.xml(ref),await zip.xml(native))
  const capped=await openZip(path,{limits:{...limits,maxXmlMB:3/1e6}})
  await assert.rejects(capped.xml(ref),{code:'too_large'})
})
