import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { createOffice } from '../../lib/look/doc/office.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSheets, sheetRange, findCells } from '../../lib/look/doc/sheets.js'
import { zipFixture, rel, rels, contentTypes } from './fixtures/doc/zip-fixture.js'

const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const config={doc:{maxCells:100,maxWorkbookCells:1000,maxPages:10,maxZipEntries:100,maxUnzippedMB:3,maxXmlMB:1,sheetPreviewRows:2}}
async function xlsx(t, use1904=false, sheetOverrides={}) {
  const name='xl/workbook.xml', main='xl/worksheets/page5.xml', second='xl/worksheets/page1.xml'
  const types={[name]:'spreadsheetml.sheet.main',[main]:'spreadsheetml.worksheet',[second]:'spreadsheetml.worksheet','xl/strings.xml':'spreadsheetml.sharedStrings','xl/styles.xml':'spreadsheetml.styles'}
  return zipFixture(t,'book.xlsx',{
    '[Content_Types].xml':contentTypes(types),'_rels/.rels':rels([['r1','officeDocument',name]]),
    [name]:'<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><workbookPr date1904="'+(use1904?'true':'0')+'"/><sheets><sheet name="A B" sheetId="1" r:id="s5"/><sheet name="Second" sheetId="2" r:id="s1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':rels([['s5','worksheet','worksheets/page5.xml'],['s1','worksheet','worksheets/page1.xml'],['ss','sharedStrings','strings.xml'],['st','styles','styles.xml']]),
    'xl/strings.xml':'<sst xmlns="'+ns+'"><si><r><t>共享</t></r><r><t>文字</t></r><rPh sb="0" eb="2"><t>拼音</t></rPh></si></sst>',
    'xl/styles.xml':'<styleSheet xmlns="'+ns+'"><numFmts count="2"><numFmt numFmtId="170" formatCode="yyyy-mm-dd"/><numFmt numFmtId="171" formatCode="0.0&quot;m&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="170"/><xf numFmtId="171"/></cellXfs></styleSheet>',
    [main]:'<worksheet xmlns="'+ns+'"><dimension ref="A1:H4"/><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>内联</t></is></c><c r="C1" t="b"><v>1</v></c><c r="D1" t="e"><v>#DIV/0!</v></c><c r="E1" t="n"><v>7</v></c><c r="F1"><f>E1*2</f><v>18</v></c><c r="G1"><f>1+1</f></c><c r="H1" t="str"><v>字符串</v></c></row><row r="2"><c r="A2" s="1"><v>1</v></c><c r="B2" s="2"><v>61</v></c><c r="C2" s="3"><v>12.5</v></c></row></sheetData><mergeCells><mergeCell ref="A3:B4"/></mergeCells></worksheet>',
    [second]:'<worksheet xmlns="'+ns+'"><dimension ref="A1:XFD1048576"/><sheetData><row r="1048576"><c r="XFD1048576" t="inlineStr"><is><t>远处</t></is></c></row></sheetData></worksheet>',
    ...sheetOverrides,
  })
}

test('读取两张有序工作表、合并说明、全部单元格类型和未重算的缓存', async t => {
  const doc=await createSheets({config}).open(await xlsx(t))
  assert.deepEqual(doc.meta.sheets.map(s=>s.name),['A B','Second'])
  const row=sheetRange(doc,'A B','A1:H1').text
  for(const text of ['共享文字','内联','TRUE','#DIV/0!','7','18','字符串']) assert.ok(row.includes(text),text)
  assert.doesNotMatch(row,/拼音|E1\*2|1\+1/)
  assert.match(doc.parts[0].text,/A3:B4/)
  assert.deepEqual(findCells(doc,'内联').map(hit=>hit.anchor),['A B!B1'])
  assert.match(findCells(doc,'内联')[0].text,/共享文字/)
})

test('日期系统、日期样式及数字样式中的带引号单位', async t => {
  for(const [system,a,b] of [[false,'1900-01-01','1900-03-01'],[true,'1904-01-02','1904-03-02']]) {
    const doc=await createSheets({config}).open(await xlsx(t,system))
    const row=sheetRange(doc,'A B','A2:C2').text
    for(const expected of [a,b,'12.5']) assert.ok(row.includes(expected),row)
  }
})

test('稀疏大表按实际单元格查找，宽范围可继续，越界和颠倒的范围清楚报错', async t => {
  const doc=await createSheets({config}).open(await xlsx(t))
  assert.equal(findCells(doc,'远处')[0].anchor,'Second!XFD1048576')
  const small=sheetRange(doc,'Second','A1:XFD1048576',{maxCells:6})
  assert.ok(small.text.length<500)
  assert.ok(small.next?.startsWith('Second!'))
  for(const range of ['B2:A1','A0','XFE1','A1048577','Z'.repeat(150)+'1']) assert.throws(()=>sheetRange(doc,'Second',range),{code:'bad_anchor'})
})

test('每张表的单元格上限各自独立，后表仍可读取', async t => {
  const doc=await createSheets({config:{doc:{...config.doc,maxCells:2}}}).open(await xlsx(t))
  assert.ok(doc.warnings.some(w=>w.includes('A B')))
  assert.equal(findCells(doc,'字符串').length,0)
  assert.equal(findCells(doc,'远处').length,1)
})

test('GBK CSV 用引号以外的分隔符，保留转义引号和格内换行', async t => {
  const dir=await mkdtemp(join(tmpdir(),'look-csv-'))
  t.after(()=>rm(dir,{force:true,recursive:true}))
  const file=join(dir,'表.csv')
  await writeFile(file,execFileSync('/usr/bin/iconv',['-f','UTF-8','-t','GBK'],{input:'名称;备注\r\n中文;"一,二,三\r\n第二行""引号"""\r\n'}))
  const doc=await createSheets({config}).open(file)
  assert.equal(findCells(doc,'第二行"引号"')[0].anchor,'Sheet1!B2')
  assert.match(sheetRange(doc,'Sheet1','A1:B2').text,/一,二,三<br>第二行"引号"/)
})

test('Numbers 仅通过注入的导出器读取，按精确表名与范围出图', async t => {
  const file=await xlsx(t), calls=[]
  const office={exportWithApp:async(...args)=>{calls.push(args.slice(0,3));return file},
    renderImages:async(path,{sheet,range})=>{assert.equal(path,file);assert.equal(sheet,'A B');assert.equal(range,'A1:B2');return {images:[{path:'range.png'}]}}}
  const sheets=createSheets({config,office})
  const doc=await sheets.open('example.numbers')
  assert.equal(doc.parts.length,2)
  assert.equal(await sheets.renderRange('example.numbers','A B','A1:B2'),'range.png')
  assert.deepEqual(calls[0],['Numbers','example.numbers','xlsx'])
})

const kit='/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'
test('套件在私有目录中将有空格的工作表范围渲染为 PNG', {skip:!existsSync(kit)},async t=>{
  const active={...config,process:{killGraceMs:1000,maxOutputMB:16},doc:{...config.doc,renderDpi:72,office:{kit,timeoutSeconds:90,automation:false}}}
  const office=createOffice({config:active})
  t.after(()=>office.close())
  const path=await createSheets({config:active,office}).renderRange(await xlsx(t),'A B','A1:C2')
  assert.equal((await readFile(path)).subarray(1,4).toString(),'PNG')
})
test('出图前按格子预算裁剪巨幅范围',async()=>{
  let rendered
  const office={renderImages:async(_,request)=>{rendered=request.range;return {images:[{path:'range.png'}]}}}
  await createSheets({config:{doc:{...config.doc,maxCells:6}},office}).renderRange('test.xlsx','Sheet1','A1:XFD1048576')
  assert.equal(rendered,'A1:F1')
})

async function formatsBook(t, sheets=[['Times','page1.xml']]) {
  const name='xl/workbook.xml'
  const cell=(r,v,s)=>'<c r="'+r+'" s="'+s+'"><v>'+v+'</v></c>'
  return zipFixture(t,'formats.xlsx',{
    '[Content_Types].xml':contentTypes({[name]:'spreadsheetml.sheet.main','xl/worksheets/page1.xml':'spreadsheetml.worksheet','xl/styles.xml':'spreadsheetml.styles'}),
    '_rels/.rels':rels([['r1','officeDocument',name]]),
    [name]:'<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets>'+sheets.map(([sheet],i)=>'<sheet name="'+sheet+'" sheetId="'+(i+1)+'" r:id="w'+i+'"/>').join('')+'</sheets></workbook>',
    'xl/_rels/workbook.xml.rels':rels([...sheets.map(([,part],i)=>['w'+i,'worksheet','worksheets/'+part]),['st','styles','styles.xml']]),
    'xl/styles.xml':'<styleSheet xmlns="'+ns+'"><numFmts count="2"><numFmt numFmtId="170" formatCode="[h]:mm:ss"/><numFmt numFmtId="171" formatCode="m/d/yy h:mm"/></numFmts>'+
      '<cellXfs><xf numFmtId="0"/><xf numFmtId="20"/><xf numFmtId="170"/><xf numFmtId="171"/><xf numFmtId="31"/><xf numFmtId="32"/></cellXfs></styleSheet>',
    'xl/worksheets/page1.xml':'<worksheet xmlns="'+ns+'"><sheetData><row r="1">'+cell('A1',0.75,1)+cell('B1',1.5,2)+cell('C1',45963.5,3)+cell('D1',45963,4)+cell('E1',0.5,5)+cell('F1',3,0)+'</row></sheetData></worksheet>',
  })
}

test('时刻、时长、日期加时刻和中日韩内置日期格式各按自己的类别显示', async t => {
  const doc=await createSheets({config}).open(await formatsBook(t))
  const row=sheetRange(doc,'Times','A1:F1').text
  for(const expected of ['| 18:00 |','| 36:00:00 |','| 2025-11-02 12:00 |','| 2025-11-02 |','| 12:00 |','| 3 |']) assert.ok(row.includes(expected),expected+' in '+row)
})

test('多张表指向同一个部件时，整个工作簿的单元格预算照样生效', async t => {
  const book=await formatsBook(t,[['One','page1.xml'],['Two','page1.xml'],['Three','page1.xml']])
  const doc=await createSheets({config:{doc:{...config.doc,maxWorkbookCells:8}}}).open(book)
  assert.deepEqual(doc.meta.sheets.map(s=>Object.keys(s.cells).length),[6,2,0])
  assert.ok(doc.warnings.some(w=>w.includes('「Two」')&&w.includes('整个工作簿 8 格')))
})

test('预览和放大里的长单元格先截短，整段文字按上限停在整行上，剩下的范围写进 remaining', async t => {
  const name='xl/workbook.xml', long='长'.repeat(32767)
  const book=await zipFixture(t,'long.xlsx',{
    '[Content_Types].xml':contentTypes({[name]:'spreadsheetml.sheet.main','xl/worksheets/page1.xml':'spreadsheetml.worksheet'}),
    '_rels/.rels':rels([['r1','officeDocument',name]]),
    [name]:'<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets><sheet name="Long" sheetId="1" r:id="w0"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':rels([['w0','worksheet','worksheets/page1.xml']]),
    'xl/worksheets/page1.xml':'<worksheet xmlns="'+ns+'"><sheetData>'+[1,2,3].map(r=>'<row r="'+r+'">'+Array.from({length:20},(_,c)=>'<c r="'+String.fromCharCode(65+c)+r+'" t="inlineStr"><is><t>'+long+'</t></is></c>').join('')+'</row>').join('')+'</sheetData></worksheet>',
  })
  const doc=await createSheets({config:{...config,maxTextChars:6000,doc:{...config.doc,maxXmlMB:8,maxUnzippedMB:8,sheetPreviewRows:3}}}).open(book)
  assert.ok(doc.parts[0].text.length<9000,String(doc.parts[0].text.length))
  const range=sheetRange(doc,'Long','A1:T3')
  assert.ok(range.text.length<9000);assert.match(range.text,/长…/);assert.ok(range.remaining.some(r=>r.startsWith('Long!A2')),range.remaining.join(','))
})

test('工作簿声明的边界夸大或无效时，按真实单元格和有效合并范围预览', async t => {
  for (const dimension of ['A1:XFD1048576', 'B0:???']) {
    const xml = '<worksheet xmlns="' + ns + '"><dimension ref="' + dimension + '"/>' +
      '<sheetData><row r="7"><c r="C7" t="inlineStr"><is><t>预算</t></is></c></row></sheetData>' +
      '<mergeCells><mergeCell ref="C7:D8"/><mergeCell ref="Z9:A1"/></mergeCells></worksheet>'
    const book = await xlsx(t, false, {'xl/worksheets/page5.xml':xml})
    const doc = await createSheets({config}).open(book)
    assert.equal(doc.parts[0].anchor,'A B!C7:D8')
    assert.match(doc.parts[0].text,/预算/)
    assert.deepEqual(doc.meta.sheets[0].merges,['C7:D8'])
    assert.ok(doc.warnings.some(note=>note.includes('合并范围')))
    assert.ok(doc.warnings.some(note=>note.includes('声明范围')))
    assert.throws(()=>sheetRange(doc,'A B','Z9:A1'),{code:'bad_anchor'})
  }
})

test('单元格查找到达上限时提示，只有确有未列命中才标为部分结果', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'look-sheet-find-'))
  t.after(()=>rm(dir, {recursive:true,force:true}))
  const docs=createDocs({config:createConfig(Schema).resolveConfig({}),tmpDir:dir})
  for (const count of [49,50,51]) {
    const data='marker\n'.repeat(count), path=join(dir,count+'.csv')
    await writeFile(path,data)
    const found=await docs.find({realPath:path,size:Buffer.byteLength(data)},'marker',{images:false})
    assert.equal(found.ui.hits.items.length,Math.min(count,50))
    assert.equal(found.lines.some(line=>line.includes('50')&&line.includes('上限')),count>=50)
    assert.equal(!!found.partial,count>50)
  }
})
