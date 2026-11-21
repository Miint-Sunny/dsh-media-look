/** 自造文档。文字、页码和工作表坐标是生成输入的一部分。 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { rel, rels, contentTypes } from '../../mcp/test/fixtures/doc/zip-fixture.js'
import { archive } from '../../mcp/test/fixtures/doc/archive-fixture.js'

const exec=promisify(execFile)
const sharp=createRequire(new URL('../../mcp/package.json',import.meta.url))('sharp')
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')

const scans=['FROST','PEARL','NEBULA']
const slideNs=' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
function shape(id,type,value,y) {
  return '<p:sp><p:nvSpPr><p:cNvPr id="'+id+'" name="Text"/><p:cNvSpPr/><p:nvPr><p:ph type="'+type+'"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="400000" y="'+y+'"/><a:ext cx="6000000" cy="600000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="2400"/><a:t>'+value+'</a:t></a:r></a:p></p:txBody></p:sp>'
}
function pptPage(tag,body) {return '<p:'+tag+slideNs+'><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'+body+'</p:spTree></p:cSld></p:'+tag+'>'}
function presentation(path) {
  const types={'ppt/presentation.xml':'presentationml.presentation.main','ppt/notesSlides/notesSlide4.xml':'presentationml.notesSlide'}
  const entries={'_rels/.rels':rels([['r1','officeDocument','ppt/presentation.xml']]),
    'ppt/presentation.xml':'<p:presentation'+slideNs+' xmlns:r="'+rel+'"><p:sldIdLst><p:sldId id="257" r:id="s2"/><p:sldId id="256" r:id="s1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels':rels([['s1','slide','slides/slide1.xml'],['s2','slide','slides/slide2.xml']]),
    'ppt/slides/_rels/slide1.xml.rels':rels([['n','notesSlide','../notesSlides/notesSlide4.xml']]),
    'ppt/notesSlides/notesSlide4.xml':pptPage('notes',shape(2,'body','Presenter note: IRIS.',400000))}
  for (const [n,title,body] of [[1,'Field result','The second slide shows a flower.'],[2,'Field survey','Sampling locations']]) {
    const part='ppt/slides/slide'+n+'.xml'
    types[part]='presentationml.slide'
    entries[part]=pptPage('sld',shape(2,'title',title,400000)+shape(3,'body',body,1000000))
  }
  archive(path,{'[Content_Types].xml':contentTypes(types),...entries})
}
function workbook(path) {
  const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
  archive(path,{'[Content_Types].xml':contentTypes({'xl/workbook.xml':'spreadsheetml.sheet.main','xl/worksheets/sheet1.xml':'spreadsheetml.worksheet'}),
    '_rels/.rels':rels([['r1','officeDocument','xl/workbook.xml']]),
    'xl/workbook.xml':'<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets><sheet name="Lab Data" sheetId="1" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':rels([['r1','worksheet','worksheets/sheet1.xml']]),
    'xl/worksheets/sheet1.xml':'<worksheet xmlns="'+ns+'"><dimension ref="A1:B2"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Plot</t></is></c><c r="B1" t="inlineStr"><is><t>Flower</t></is></c></row><row r="2"><c r="A2"><v>14</v></c><c r="B2" t="inlineStr"><is><t>VIOLET</t></is></c></row></sheetData></worksheet>'})
}
async function ebook(path) {
  const entries={'mimetype':'application/epub+zip','META-INF/container.xml':'<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'book.opf':'<package version="3.0" unique-identifier="id" xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Field notebook</dc:title><dc:creator>Acceptance fixture</dc:creator><dc:identifier id="id">urn:look:fixture:1</dc:identifier><dc:language>en</dc:language></metadata><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="z" href="z.xhtml" media-type="application/xhtml+xml"/><item id="toc" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="z"/><itemref idref="a"/></spine></package>',
    'a.xhtml':'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>End</title></head><body><h1>End</h1><p>CURLEW nests on the island.</p></body></html>',
    'z.xhtml':'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Start</title></head><body><h1>Start</h1><p>First observations</p></body></html>',
    'nav.xhtml':'<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="z.xhtml">Start</a></li><li><a href="a.xhtml">End</a></li></ol></nav></body></html>'}
  const program='import zipfile,json,sys\nwith zipfile.ZipFile(sys.argv[1],"w") as f:\n for k,v in json.loads(sys.argv[2]).items(): f.writestr(zipfile.ZipInfo(k),v,zipfile.ZIP_STORED if k=="mimetype" else zipfile.ZIP_DEFLATED)'
  await exec('/usr/bin/python3',['-c',program,path,JSON.stringify(entries)])
}
const imagePdfJxa=`ObjC.import('AppKit');ObjC.import('PDFKit');
function run(args){const doc=$.PDFDocument.alloc.init
 for(let i=1;i<args.length;i++){const image=$.NSImage.alloc.initWithContentsOfFile(args[i]); const page=$.PDFPage.alloc.initWithImage(image); doc.insertPageAtIndex(page,i-1)}
 if(!doc.writeToFile(args[0]))throw Error('PDF write failed')}`
const fp=(dir,name)=>join(dir,name)
export async function makeFixtures(root) {
  const dir=join(root,'fixtures'),sources=join(root,'source')
  await mkdir(dir,{recursive:true,mode:0o700});await mkdir(sources,{recursive:true,mode:0o700})
  const txt=fp(sources,'plain.txt')
  await writeFile(txt,'Field notebook\nThe river station code is JUNIPER.\n')
  const pdf=await exec('/usr/sbin/cupsfilter',[txt],{encoding:'buffer',maxBuffer:4000000})
  await writeFile(fp(dir,'text.pdf'),pdf.stdout)
  const script=fp(sources,'image-pdf.jxa.js');await writeFile(script,imagePdfJxa)
  const images=[]
  for(const [i,word] of scans.entries()) {
    const output=fp(sources,'scan-'+(i+1)+'.png')
    const svg='<svg width="960" height="580" xmlns="http://www.w3.org/2000/svg"><rect width="960" height="580" fill="white"/><g font-family="Helvetica" fill="#101010"><text x="80" y="135" font-size="48">Field notebook</text><text x="80" y="290" font-size="58">Station code: '+word+'</text><text x="80" y="430" font-size="40">Record '+(i+1)+'</text></g></svg>'
    await sharp(Buffer.from(svg)).png().withMetadata({density:144}).toFile(output);images.push(output)
  }
  await exec('/usr/bin/osascript',['-l','JavaScript',script,fp(dir,'scan-three.pdf'),...images])
  await exec('/usr/bin/osascript',['-l','JavaScript',script,fp(dir,'cloud-page.pdf'),images[2]])
  await writeFile(fp(sources,'word.txt'),'Greenhouse notebook\nThe seed code is MARIGOLD.\n')
  await exec('/usr/bin/textutil',['-convert','docx','-output',fp(dir,'word.docx'),fp(sources,'word.txt')])
  presentation(fp(dir,'slides.pptx'));workbook(fp(dir,'sheet.xlsx'));await ebook(fp(dir,'book.epub'))
  await writeFile(fp(dir,'captions.srt'),'1\n00:00:02,000 --> 00:00:05,000\nAn OWL crossed the marsh.\n')
  await writeFile(fp(sources,'gbk-source.txt'),'观测记录\n湿地调查发现白鹭，蒲草生长正常。\n')
  const encoded=await exec('/usr/bin/iconv',['-f','UTF-8','-t','GBK',fp(sources,'gbk-source.txt')],{encoding:'buffer'})
  await writeFile(fp(dir,'gbk.txt'),encoded.stdout)
  const paperSvg='<svg xmlns="http://www.w3.org/2000/svg" width="1120" height="1420"><rect width="1120" height="1420" fill="white"/><g fill="#111" font-family="Helvetica"><text x="90" y="118" font-size="54" font-weight="bold">A study of stem growth</text><text x="90" y="220" font-size="36">The response is calculated using Equation 1.</text><g font-family="Times New Roman" font-size="72" font-style="italic"><text x="365" y="438">y =</text><text x="525" y="384">a + b</text><text x="579" y="492">c</text></g><path d="M505 414H710" stroke="#101010" stroke-width="4"/><text x="936" y="434" font-size="36">(1)</text><text x="90" y="610" font-size="33">We compared stems grown under two conditions.</text><g transform="translate(200,680)"><rect width="720" height="410" fill="#f8fafb" stroke="#282828" stroke-width="2"/><path d="M95 45V330H665" stroke="#202020" stroke-width="4" fill="none"/><rect x="170" y="90" width="130" height="240" fill="#3e8066"/><rect x="450" y="210" width="130" height="120" fill="#6575ac"/><g font-size="35"><text x="177" y="378">Sunlight</text><text x="466" y="378">Shade</text></g></g><text x="134" y="1190" font-size="36">Figure 1. Stem height under sunlight and shade.</text></g></svg>'
  const paperImg=fp(sources,'paper.png');await sharp(Buffer.from(paperSvg)).png().withMetadata({density:144}).toFile(paperImg)
  await exec('/usr/bin/osascript',['-l','JavaScript',script,fp(dir,'paper.pdf'),paperImg])
  const rows=[
    ['text-pdf','text.pdf','p1','JUNIPER'],['scan-pdf','scan-three.pdf','p3','NEBULA'],['word','word.docx','sec1','MARIGOLD'],
    ['slides','slides.pptx','s2','IRIS'],['sheet','sheet.xlsx','Lab Data!B2','VIOLET'],['epub','book.epub','sec2','CURLEW'],
    ['subtitles','captions.srt','0:02-0:05','OWL'],['legacy-text','gbk.txt','sec1','白鹭'],['paper','paper.pdf','p1',''],
  ]
  const manifest={version:1,source:'locally generated',samples:[]}
  for(const [id,name,anchor,needle] of rows){
    const bytes=await readFile(fp(dir,name))
    manifest.samples.push({id,name,anchor,needle,bytes:bytes.length,sha256:sha(bytes)})
  }
  const cloud=await readFile(fp(dir,'cloud-page.pdf'))
  manifest.cloudSample={name:'cloud-page.pdf',anchor:'p1',needle:'NEBULA',sha256:sha(cloud),bytes:cloud.length}
  manifest.paperTruth={latex:'y=\\frac{a+b}{c}',at:'p1',figure:'img1',figureBox:[200/1120,680/1420,720/1120,410/1420]}
  await writeFile(fp(root,'fixtures.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o600})
  return manifest
}

/** Fixed glyph geometry avoids machine-specific font substitution in the single billable MCP sample. */
export function cloudFixture() {
  const glyphs={
    M:['10001','11011','10101','10101','10001','10001','10001'],
    O:['01110','10001','10001','10001','10001','10001','01110'],
    S:['01111','10000','10000','01110','00001','00001','11110'],
    Y:['10001','10001','01010','00100','00100','00100','00100'],
    '-':['00000','00000','00000','11111','00000','00000','00000'],
    C:['01111','10000','10000','10000','10000','10000','01111'],
    E:['11111','10000','10000','11110','10000','10000','11111'],
    T:['11111','00100','00100','00100','00100','00100','00100'],
  }
  const cells=[]
  Array.from('MOSSY-COMET').forEach((c,i)=>glyphs[c].forEach((row,y)=>Array.from(row).forEach((v,x)=>{
    if(v==='1') cells.push('<rect x="'+(54+i*86+x*12)+'" y="'+(92+y*12)+'" width="12" height="12"/>')
  })))
  return sharp(Buffer.from('<svg width="1060" height="268" xmlns="http://www.w3.org/2000/svg"><rect width="1060" height="268" fill="white"/><g fill="#161616">'+cells.join('')+'</g></svg>')).png({compressionLevel:9}).toBuffer()
}
