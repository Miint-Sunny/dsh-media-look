import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { conversionFailure, createOffice, readOfficeText } from '../../lib/look/doc/office.js'
import { createSlides } from '../../lib/look/doc/slides.js'
import { createSheets } from '../../lib/look/doc/sheets.js'
import { zipFixture } from './fixtures/doc/zip-fixture.js'

const config={
  doc:{maxPages:10,maxUnzippedMB:3,maxZipEntries:50,maxXmlMB:1, office:{kit:'/missing-media-look-libreoffice',automation:true,timeoutSeconds:5}},
  process:{timeoutSeconds:5,maxOutputMB:1,killGraceMs:250}
}

test('textutil 超出实际输出字节上限时给出可读的 too_large，并保留中断原因的区别', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'look-office-text-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'input.rtf')
  await writeFile(path,'{\\rtf1 '+ 'abc'.repeat(400000) +'}')
  await assert.rejects(readOfficeText(path,{config,tmpDir:dir}), error=>
    error.code==='too_large' && /textutil/.test(error.message) && /1 MB/.test(error.message))
  const signal=AbortSignal.abort()
  await assert.rejects(readOfficeText(path,{config,tmpDir:dir,signal}),{name:'AbortError'})
})

test('iWork 的 -1744 表示需要自动化授权，并带上自动化标记',async t=>{
  const path=await zipFixture(t,'sample.key',{'Index/Document.iwa':'doc','Metadata/Properties.plist':'plist'})
  const office=createOffice({config,run:async()=>{throw Object.assign(Error('osascript'),{stderr:'AppleEvent -1744'})}})
  t.after(()=>office.close())
  await assert.rejects(office.exportWithApp('Keynote',path,'pdf'), error=>error.code==='needs_permission' && /自动化/.test(error.message) && error.permission==='automation')
})

test('关闭 iWork 自动化时的错误写明修改方法和原应用导出的替代做法，不带自动化权限标记', async t => {
  const path = await zipFixture(t, 'sample.key', { 'Index/Document.iwa': 'doc', 'Metadata/Properties.plist': 'plist' })
  const office = createOffice({ config: { ...config, doc: { ...config.doc, office: { ...config.doc.office, automation: false } } } })
  t.after(() => office.close())
  await assert.rejects(async () => office.exportWithApp('Keynote', path, 'pdf'), error =>
    error.code === 'needs_permission' && error.message === 'iWork 自动化已关闭。请把 config.json 中的 doc.office.automation 设为 true，或在原应用中导出为 PDF 后重新查看。' && error.permission === undefined)
})

test('旧版幻灯片和表格无法转换时不会声称仍可提取文字',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'look-office-missing-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const office=createOffice({config,tmpDir:dir})
  t.after(()=>office.close())
  for (const [ext,reader] of [['ppt',createSlides({config,office})],['xls',createSheets({config,office})]]) {
    const path=join(dir,'example.'+ext)
    await writeFile(path,'sample')
    await assert.rejects(reader.open(path),error=>error.code==='unavailable' && /套件不可用/.test(error.message) && !/可继续使用文档文字/.test(error.message))
  }
})

test('Keynote 导出按可见幻灯片的编号对齐 PDF 页与备注，跳过页不串到下一页',async ()=>{
  const {readFile}=await import('node:fs/promises')
  const {runInNewContext}=await import('node:vm')
  const source=await readFile(new URL('../../lib/look/doc/iwork.jxa.js',import.meta.url),'utf8')
  const slide=(number,text,skip)=>({slideNumber:()=>number,presenterNotes:()=>text,skipped:()=>skip})
  const document={passwordProtected:()=>false,slides:()=>[slide(3,'第三张备注',false),slide(1,'第一张备注',false),slide(2,'跳过页的备注',true)]}
  let properties
  const app={export(_doc,options){properties=options.withProperties}}
  const ctx={ObjC:{import(){}},Application:()=>app,Path:x=>x}
  const run=runInNewContext(source+'\nrun',ctx)
  ctx.openPrivate=()=>document
  const reply=JSON.parse(run(['export','com.apple.Keynote','private.key','out.pdf','PDF','notes','5']))
  assert.equal(properties?.skippedSlides,false)
  assert.equal(properties.allStages,false)
  const file={realPath:'/private/test.key',size:1,mtimeMs:1}
  const office={exportWithApp:async(_name,_file,_ext,{notes})=>{notes.push(...reply.notes);return 'out.pdf'}}
  const pages=['第一张','第三张']
  const pdf={open:async()=>({meta:{pages:pages.length},parts:pages.map((text,i)=>({anchor:'p'+(i+1),text})),warnings:[]})}
  const doc=await createSlides({config,office,pdf}).open(file)
  assert.deepEqual(doc.parts.map(p=>p.notes),['第一张备注','第三张备注'])
  assert.match(doc.parts[1].label,/原稿第 3 张/)
  assert.doesNotMatch(JSON.stringify(doc),/跳过页的备注/)
  pages.push('额外页')
  const mismatch=await createSlides({config,office,pdf}).open(file)
  assert.ok(mismatch.parts.every(part=>!part.notes))
  assert.ok(mismatch.warnings.some(note=>note.includes('未附讲者备注')))
})

test('转换进程超时、输出超限和出错分别写明原因，都按不可用处理',()=>{
  const failure=interruption=>conversionFailure(Object.assign(Error('x'),{code:interruption?'PROCESS_INTERRUPTED':'PROCESS_FAILED',interruption}),120)
  assert.deepEqual([failure('timeout'),failure('output_limit'),failure()].map(error=>[error.code,error.message]),[
    ['unavailable','LibreOffice 转换超时（120 秒）'],
    ['unavailable','LibreOffice 转换输出超过上限（配置项 process.maxOutputMB）'],
    ['unavailable','LibreOffice 转换进程出错'],
  ])
})

test('Windows Office 传递指定 DPI 并把无错误码的 Kit 像素超限映射为 too_large', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'look-kit-pdf-limit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const kit = join(dir, 'kit.mjs'), file = join(dir, 'sample.pdf')
  await writeFile(kit, [
    'export function createConverter() { return {',
    '  renderImages({ dpi }) {',
    "    if (dpi !== 30) throw Error('Unexpected DPI')",
    "    throw Error('Tile exceeds the 16 megapixel allocation limit.')",
    '  },',
    '  async dispose() {},',
    '} }',
  ].join('\n'))
  await writeFile(file, 'PDF fixture')
  const office = createOffice({
    config: { ...config, doc: { ...config.doc, office: { ...config.doc.office, kit } } },
    tmpDir: dir, platform: 'win32', windowsTempRoot: dir,
  })
  t.after(() => office.close())
  await assert.rejects(office.renderImages(file, { pages: [1], dpi: 30 }), { code: 'too_large', message: /16 megapixel/ })
})
