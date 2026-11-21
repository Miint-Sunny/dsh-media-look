/** 生成可再现真值的 Word/OMML、插图和表格样张。LibreOffice 输出的 PDF 经 PDFKit 400 DPI 渲染。 */
import { mkdir, writeFile, readFile, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../lib/config.js'
import { createOffice } from '../lib/look/doc/office.js'
import { createPdf } from '../lib/look/doc/pdf.js'
const exec=promisify(execFile), sharp=createRequire(new URL('../mcp/package.json',import.meta.url))('sharp')
const schemas='http://schemas.openxmlformats.org/'
const head='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const rel=schemas+'officeDocument/2006/relationships'
const dml=schemas+'drawingml/2006/'
const text=s=>'<w:p><w:r><w:rPr><w:sz w:val="32"/></w:rPr><w:t>'+s+'</w:t></w:r></w:p>'
const math=s=>'<m:r><m:t>'+s+'</m:t></m:r>'
const formula='<w:p><m:oMathPara><m:oMath>'+math('y=')+'<m:f><m:num>'+math('a+b')+'</m:num><m:den>'+math('c')+'</m:den></m:f></m:oMath></m:oMathPara></w:p>'
const square='<w:p><m:oMathPara><m:oMath>'+math('E=')+math('m')+'<m:sSup><m:e>'+math('c')+'</m:e><m:sup>'+math('2')+'</m:sup></m:sSup></m:oMath></m:oMathPara></w:p>'
const picture='<w:p><w:r><w:drawing><wp:inline><wp:extent cx="4572000" cy="2286000"/><wp:docPr id="1" name="Chart"/><a:graphic><a:graphicData uri="'+dml+'picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="chart.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="2286000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
const table='<w:tbl><w:tblPr><w:tblW w:w="6480" w:type="dxa"/><w:tblBorders>'+['top','left','bottom','right','insideH','insideV'].map(x=>'<w:'+x+' w:val="single" w:sz="8"/>').join('')+'</w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="3240"/><w:gridCol w:w="3240"/></w:tblGrid>'+[['Day','Count'],['Monday','19'],['Tuesday','27']].map(row=>'<w:tr>'+row.map(v=>'<w:tc><w:tcPr><w:tcW w:w="3240" w:type="dxa"/></w:tcPr>'+text(v)+'</w:tc>').join('')+'</w:tr>').join('')+'</w:tbl>'
const chart='<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect x="3" y="3" width="794" height="394" fill="white" stroke="#8c13c5" stroke-width="6"/><g font-family="Helvetica" fill="#252525" font-size="24"><text x="75" y="55">Spring rainfall (mm)</text><text x="175" y="365">March</text><text x="350" y="365">April</text><text x="530" y="365">May</text></g><g fill="#368880"><rect x="175" y="240" width="85" height="80"/><rect x="350" y="160" width="85" height="160"/><rect x="525" y="80" width="85" height="240"/></g><path d="M100 75V321H710" stroke="black" fill="none"/></svg>'

async function docx(work,out,body,withChart) {
  const files={
    '[Content_Types].xml':head+'<Types xmlns="'+schemas+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':head+'<Relationships xmlns="'+schemas+'package/2006/relationships"><Relationship Id="rDoc" Type="'+rel+'/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml':head+'<w:document xmlns:w="'+word+'" xmlns:m="'+schemas+'officeDocument/2006/math" xmlns:r="'+rel+'" xmlns:a="'+dml+'main" xmlns:pic="'+dml+'picture" xmlns:wp="'+dml+'wordprocessingDrawing"><w:body>'+body+'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:left="1080" w:bottom="1080" w:right="1080"/></w:sectPr></w:body></w:document>',
  }
  if(withChart){
    files['word/_rels/document.xml.rels']=head+'<Relationships xmlns="'+schemas+'package/2006/relationships"><Relationship Id="rImg" Type="'+rel+'/image" Target="media/chart.png"/></Relationships>'
    files['word/media/chart.png']=await sharp(Buffer.from(chart)).png().toBuffer()
  }
  for(const [name,value] of Object.entries(files)){const p=join(work,name);await mkdir(dirname(p),{recursive:true});await writeFile(p,value)}
  await rm(out,{force:true})
  await exec('/usr/bin/zip',['-q',out,...Object.keys(files)],{cwd:work})
}

async function chartBounds(image){
  const {data,info}=await sharp(image).removeAlpha().raw().toBuffer({resolveWithObject:true})
  let left=info.width,top=info.height,right=-1,bottom=-1
  for(let y=0;y<info.height;y++)for(let x=0;x<info.width;x++){
    const i=(y*info.width+x)*info.channels
    if(data[i]>95 && data[i]<180 && data[i+1]<65 && data[i+2]>155) {
      left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x);bottom=Math.max(bottom,y)
    }
  }
  if(right-left<100 || bottom-top<50) throw Error('页面未呈现已知图表的彩色边框')
  return [left/info.width,top/info.height,(right-left+1)/info.width,(bottom-top+1)/info.height]
}
export async function prepare(bench) {
  const dir=join(bench,'synthetic-l3'),work=await mkdtemp(join(tmpdir(),'look-bench-docx-')),samples=[]
  await mkdir(dir,{recursive:true,mode:0o700})
  const config=createConfig(Schema).resolveConfig({doc:{renderDpi:400}})
  const office=createOffice({config}),pdf=createPdf({config,tmpDir:work})
  try{
    for(const [id,body,truth] of [
      ['synthetic-formula',text('Equation reference')+formula+square,{text:'Equation reference',latex:['y=\\frac{a+b}{c}','E=mc^{2}'],figureBoxes:[],tables:[]}],
      ['synthetic-chart',text('Monthly observations')+picture,{text:'Monthly observations',latex:[]}],
      ['synthetic-table',text('Field survey')+table,{text:'Field survey',latex:[],figureBoxes:[],tables:[{rows:3,cols:2}]}],
    ]){
      const doc=join(dir,id+'.docx'), file=join(dir,id+'.pdf'),page=join(dir,id+'.png')
      await docx(join(work,id),doc,body,id==='synthetic-chart')
      await copyFile(await office.convert(doc,'pdf'),file)
      const img=await pdf.renderPage({realPath:file},1)
      await sharp(img).resize({width:2048,height:2048,fit:'inside',withoutEnlargement:true}).png().toFile(page)
      if(id==='synthetic-chart') truth.figureBoxes=[await chartBounds(page)]
      samples.push({id,input:page,origin:'local-docx-pdfkit',truth,truthStatus:'由输入的 OMML、文本和表格定义；插图真值由原图边框在渲染结果中的位置取得'})
    }
    const rows=JSON.parse(await readFile(join(bench,'installation-smoke','line-results.json'),'utf8'))
    for(const r of rows) samples.push({id:'synthetic-'+r.lang,input:r.image,origin:'local-known-text',lang:r.lang,truth:{text:r.expected,latex:[],tables:[],figureBoxes:[]},truthStatus:'样张生成时指定的整行文字'})
    for(const s of samples) s.sha256=createHash('sha256').update(await readFile(s.input)).digest('hex')
    await writeFile(join(dir,'manifest.json'),JSON.stringify({samples},null,2)+'\n',{mode:0o600})
    console.log('自制样张',samples.length,dir)
  } finally {await office.close();await rm(work,{recursive:true,force:true})}
}
