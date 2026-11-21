import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createSlides } from '../../lib/look/doc/slides.js'
import { createOffice } from '../../lib/look/doc/office.js'
import { zipFixture, rel, rels, contentTypes } from './fixtures/doc/zip-fixture.js'

const kit = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'
const config = { process:{killGraceMs:1000,maxOutputMB:16}, doc:{ maxPages:10, maxZipEntries:100, maxUnzippedMB:4, renderDpi:72, office:{kit,timeoutSeconds:90,automation:false} } }
const ns = ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
function shape(type, text, id) {
  return '<p:sp><p:nvSpPr><p:cNvPr id="'+id+'" name="Text"/><p:cNvSpPr/><p:nvPr><p:ph type="'+type+'"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="400000" y="'+id*200000+'"/><a:ext cx="4800000" cy="500000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>'+text+'</a:t></a:r></a:p></p:txBody></p:sp>'
}
function page(tag, shapes) {
  return '<p:'+tag+ns+'><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'+shapes+'</p:spTree></p:cSld></p:'+tag+'>'
}
async function pptx(t,{sections=false}={}) {
  const order=[3,1,2], types={'ppt/presentation.xml':'presentationml.presentation.main','ppt/notesSlides/notesSlide7.xml':'presentationml.notesSlide'}
  const entries = {
    '_rels/.rels':rels([['r1','officeDocument','ppt/presentation.xml']]),
    'ppt/presentation.xml':'<p:presentation'+ns+' xmlns:r="'+rel+'"><p:sldIdLst>'+order.map(n=>'<p:sldId id="'+(255+n)+'" r:id="r'+n+'"/>').join('')+'</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/>'+
      (sections?'<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><p14:section name="第一节" id="{A}"><p14:sldIdLst>'+order.map(n=>'<p14:sldId id="'+(255+n)+'"/>').join('')+'</p14:sldIdLst></p14:section></p14:sectionLst></p:ext></p:extLst>':'')+'</p:presentation>',
    'ppt/_rels/presentation.xml.rels':rels(order.map(n=>['r'+n,'slide','slides/slide'+n+'.xml'])),
    'ppt/slides/_rels/slide3.xml.rels':rels([['n1','notesSlide','../notesSlides/notesSlide7.xml'],['link','hyperlink','https://example.invalid/','External']]),
    'ppt/notesSlides/notesSlide7.xml':page('notes',shape('body','讲者备注',2)+shape('sldNum','123',3)),
  }
  for (const n of [1,2,3]) {
    const part = 'ppt/slides/slide'+n+'.xml'
    types[part]='presentationml.slide'
    entries[part]=page('sld',shape('title','标题'+n,2)+shape('body','正文'+n,3))
  }
  entries['[Content_Types].xml']=contentTypes(types)
  return zipFixture(t,'example.pptx',entries)
}

test('PPTX 按演示顺序给出标题、正文和讲者备注，忽略备注页码及外链', async t => {
  const doc=await createSlides({config,office:{available:async()=>false}}).open(await pptx(t))
  assert.deepEqual(doc.outline.map(x=>[x.anchor,x.label]),[['s1','标题3'],['s2','标题1'],['s3','标题2']])
  assert.match(doc.parts[0].text,/正文3/)
  assert.match(doc.parts[0].text,/讲者备注/)
  assert.doesNotMatch(doc.parts[0].text,/123|example.invalid/)
  assert.match(doc.warnings.join(),/图/)
})

test('本机套件把选定的幻灯片渲染为缓存的 PNG', {skip:!existsSync(kit)}, async t => {
  const file=await pptx(t)
  const office=createOffice({config})
  t.after(()=>office.close())
  const slides=createSlides({config,office})
  const image=await slides.renderPage(file,2)
  assert.equal((await readFile(image)).subarray(1,4).toString(),'PNG')
  assert.equal(await slides.renderPage(file,2),image)
})

test('Keynote 使用同一次导出的 PDF 和备注，不启动真实应用；禁用导出时保留错误码', async () => {
  const calls=[]
  const office={exportWithApp:async (app,file,ext,{notes})=>{
    calls.push([app,file,ext]);notes.push({page:1,number:1,text:'备注甲'});return '/private/fake.pdf'
  }}
  const pdf={open:async()=>({meta:{pages:1},parts:[{anchor:'p1',label:'第 1 页',text:'第一页'}],warnings:[]}),renderPage:async()=>'/fake.png'}
  const slides=createSlides({config,office,pdf})
  const key={realPath:'/private/fake.key',size:20,mtimeMs:12}
  const doc=await slides.open(key)
  assert.deepEqual(calls,[['Keynote','/private/fake.key','pdf']])
  assert.match(doc.parts[0].text,/备注甲/)
  assert.equal(doc.parts[0].anchor,'s1')
  assert.equal(await slides.renderPage(key,1),'/fake.png')
  assert.equal(calls.length,1)
  const permissionError=Object.assign(Error('自动化权限'),{code:'needs_permission'})
  await assert.rejects(createSlides({config,pdf,office:{exportWithApp:async()=>{throw permissionError}}}).open(key),{code:'needs_permission'})
})

test('用了分节的 PPTX 只按 p:sldIdLst 取幻灯片，分节里的 sldId 不当成幻灯片', async t => {
  const doc=await createSlides({config,office:{available:async()=>false}}).open(await pptx(t,{sections:true}))
  assert.deepEqual(doc.outline.map(x=>x.label),['标题3','标题1','标题2'])
})
