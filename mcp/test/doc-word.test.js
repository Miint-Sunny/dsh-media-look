import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { archive,temp } from './fixtures/doc/archive-fixture.js'
import { createWord } from '../../lib/look/doc/word.js'
import { conversionFailure } from '../../lib/look/doc/office.js'

const config={doc:{maxZipEntries:30,maxUnzippedMB:1,textChunkChars:200,encodingMinScore:0.6},process:{timeoutSeconds:10,maxOutputMB:2,killGraceMs:200}}
test('Word 按标题样式及继承分节，按文档顺序收录表格和图片，保留图片原字节',async t=>{
 const dir=await temp(t)
 const p=(v,style)=>'<w:p>'+(style?'<w:pPr><w:pStyle w:val="'+style+'"/></w:pPr>':'')+'<w:r><w:t>'+v+'</w:t></w:r></w:p>'
 const pic='<w:p><w:r><w:drawing><a:blip r:embed="rPic"/></w:drawing></w:r></w:p>'
 const row=(a,b)=>'<w:tr><w:tc>'+p(a)+'</w:tc><w:tc>'+p(b)+'</w:tc></w:tr>'
 const docx=archive(join(dir,'file.docx'),{
  'word/document.xml':'<w:document xmlns:w="w" xmlns:a="a" xmlns:r="r"><w:body>'+p('第一章','Heading1')+p('你好')+'<w:tbl>'+row('名称','值')+row('西|东','二')+'</w:tbl>'+pic+p('下一节','adopt')+pic+p('第三层','outline')+'</w:body></w:document>',
  'word/styles.xml':'<w:styles xmlns:w="w"><w:style w:styleId="adopt"><w:basedOn w:val="Heading2"/></w:style><w:style w:styleId="outline"><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style></w:styles>',
  'word/_rels/document.xml.rels':'<Relationships><Relationship Id="rPic" Target="media/a.png" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"/></Relationships>',
  'word/media/a.png':Buffer.from([137,80,0,255])})
 const word=createWord({config});const doc=await word.open(docx)
 assert.deepEqual(doc.outline.map(p=>[p.anchor,p.label]),[['sec1','第一章'],['sec1.1','下一节'],['sec1.1.1','第三层']])
 assert.match(doc.parts[0].text,/你好/); assert.match(doc.parts[0].text,/\| 西\\\|东 \| 二 \|/);assert.equal(doc.meta.pages,undefined)
 assert.deepEqual(doc.meta.images.map(x=>[x.anchor,x.section]),[['img1','sec1'],['img2','sec1.1']])
 assert.deepEqual(await word.readImage(docx,'img2'),Buffer.from([137,80,0,255]))
})
test('RTF 和系统生成的 DOCX 文字可读；ODT 套件不可用则保留文字和降级说明',async t=>{
 const dir=await temp(t),source=join(dir,'source.txt');await writeFile(source,'中文 office 87')
 const word=createWord({config,office:{convert:async()=>{throw Object.assign(Error('missing'),{code:'unavailable'})}}})
 for(const ext of ['docx','rtf','odt']){
   const file=join(dir,'test.'+ext)
   if(ext==='odt') {
     archive(file,{'mimetype':'application/vnd.oasis.opendocument.text','content.xml':'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>中文 office 87</text:p></office:text></office:body></office:document-content>'})
   }else execFileSync('/usr/bin/textutil',['-convert',ext,'-output',file,source])
   const doc=await word.open(file)
   assert.match(doc.parts.map(p=>p.text).join(' '),/中文 office 87/)
   if(ext==='odt') assert.match(doc.warnings.join(''),/文字/)
 }
})
test('文字降级程序能读私有副本，同目录外部资源保持不可读',{skip:process.platform!=='darwin'},async t=>{
 const dir=await temp(t),doc=join(dir,'test.rtf'),outside=join(dir,'not-input')
 await writeFile(outside,'private-sentinel');await writeFile(doc,'conversion-source')
 const {runProcess}=await import('../../lib/process.js')
 const run=(command,args,options)=>{
   const i=args.indexOf('/usr/bin/textutil'),input=args.at(-1)
   return runProcess(command,[...args.slice(0,i),process.execPath,'-e',
     "const fs=require('node:fs');const src=fs.readFileSync(process.argv[1],'utf8');let s;try{s=fs.readFileSync(process.argv[2],'utf8')}catch(e){s=e.code}console.log(src+' '+s)",input,outside],options)
 }
 const result=await createWord({config,run}).open(doc)
 assert.match(result.parts[0].text,/conversion-source EPERM/)
})
test('内容控件和自定义 XML 里的段落、表格照常读；文本框只取一支；跨列和前置空格按网格列对齐',async t=>{
 const dir=await temp(t)
 const p=v=>'<w:p><w:r><w:t>'+v+'</w:t></w:r></w:p>'
 const cell=(v,extra='')=>'<w:tc><w:tcPr>'+extra+'</w:tcPr>'+p(v)+'</w:tc>'
 const textbox='<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent>'+p('TEXTBOX')+'</w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox><w:txbxContent>'+p('TEXTBOX')+'</w:txbxContent></v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>'
 const tabs='<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>无多余制表符</w:t></w:r></w:p>'
 const grid='<w:tbl><w:tr>'+cell('季度')+cell('Q1')+cell('Q2')+'</w:tr><w:tr>'+cell('合计','<w:gridSpan w:val="2"/>')+cell('999')+'</w:tr><w:tr><w:trPr><w:gridBefore w:val="2"/></w:trPr>'+cell('只在 Q2')+'</w:tr></w:tbl>'
 const docx=archive(join(dir,'controls.docx'),{
  'word/document.xml':'<w:document xmlns:w="w" xmlns:mc="mc" xmlns:wps="wps" xmlns:v="v"><w:body>'+p('开头')+
    '<w:sdt><w:sdtPr/><w:sdtContent>'+p('合同金额 1,000,000')+'<w:tbl><w:sdt><w:sdtContent><w:tr>'+cell('控件里的格子')+'</w:tr></w:sdtContent></w:sdt></w:tbl></w:sdtContent></w:sdt>'+
    '<w:customXml>'+p('自定义 XML 里的段落')+'</w:customXml>'+textbox+tabs+grid+'</w:body></w:document>'})
 const text=(await createWord({config:{...config,doc:{...config.doc,textChunkChars:2000}}}).open(docx)).parts.map(part=>part.text).join('\n')
 for(const expected of ['合同金额 1,000,000','控件里的格子','自定义 XML 里的段落','| 合计 |  | 999 |','|  |  | 只在 Q2 |']) assert.ok(text.includes(expected),expected+' in '+text)
 assert.equal(text.match(/TEXTBOX/g).length,1); assert.match(text,/^无多余制表符$/m)
})
test('ODT 转换超时后仍提取文字，降级说明写明是超时而不是套件不可用',async t=>{
 const dir=await temp(t),file=join(dir,'slow.odt')
 archive(file,{'mimetype':'application/vnd.oasis.opendocument.text','content.xml':'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>慢文档正文</text:p></office:text></office:body></office:document-content>'})
 const word=createWord({config,office:{convert:async()=>{throw conversionFailure(Object.assign(Error('媒体处理超时'),{code:'PROCESS_INTERRUPTED',interruption:'timeout'}),120)}}})
 const doc=await word.open(file)
 assert.match(doc.parts.map(p=>p.text).join(' '),/慢文档正文/)
 assert.deepEqual(doc.warnings.filter(w=>w.startsWith('LibreOffice')),['LibreOffice 转换超时（120 秒），只提取了文字，没有标题层级和文中图片'])
})
