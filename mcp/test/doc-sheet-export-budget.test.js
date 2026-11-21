import test from 'node:test'
import assert from 'node:assert/strict'
import { access,readFile,realpath,stat,writeFile } from 'node:fs/promises'
import { dirname,join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { rels,zipFixture } from './fixtures/doc/zip-fixture.js'

async function workbook(t,names,count,value,maxUnzippedMB=1) {
  const files={
    'xl/workbook.xml':'<workbook xmlns:r="rel"><sheets>'+names.map((name,i)=>'<sheet name="'+name+'" r:id="s'+i+'"/>').join('')+'</sheets></workbook>',
    'xl/_rels/workbook.xml.rels':rels([...names.map((_,i)=>['s'+i,'worksheet','worksheets/s'+i+'.xml']),['ss','sharedStrings','strings.xml']]),
    'xl/strings.xml':'<sst><si><t>'+value+'</t></si></sst>',
  }
  const rows=Array.from({length:count},(_,i)=>'<row r="'+(i+1)+'"><c r="A'+(i+1)+'" t="s"><v>0</v></c></row>').join('')
  for(const i of names.keys()) files['xl/worksheets/s'+i+'.xml']='<worksheet><sheetData>'+rows+'</sheetData></worksheet>'
  const path=await realpath(await zipFixture(t,'book.xlsx',files)),info=await stat(path),dir=dirname(path)
  const config=createConfig(Schema).resolveConfig({offlineOnly:true,doc:{maxUnzippedMB}})
  const docs=createDocs({config,tmpDir:dir,io:{saveArtifact(){assert.fail('超限工作簿不能进入缓存写入')}}})
  const file={realPath:path,size:info.size,mtimeMs:info.mtimeMs}
  return {size:info.size,dir,fetch:saveTo=>docs.fetch(file,{saveTo,guardWrite:async p=>p})}
}

test('不到 1 MB 的 XLSX 展开为 557039000 个字符时，在创建文件或写缓存前报 too_large',async t=>{
  const book=await workbook(t,['Tab'],17000,'A'.repeat(32767),512)
  assert.ok(book.size<1e6)
  const output=join(book.dir,'out.md')
  const tooLarge=e=>e.code==='too_large'&&e.message.includes('doc.maxUnzippedMB')
  await assert.rejects(book.fetch(output),tooLarge)
  await assert.rejects(access(output),{code:'ENOENT'})
  await writeFile(output,'original')
  await assert.rejects(book.fetch(output),tooLarge)
  assert.equal(await readFile(output,'utf8'),'original')
  await assert.rejects(book.fetch(),tooLarge)
})

test('每张表单独能导出时，整本仍按实际 UTF-8 字节数合计',async t=>{
  const text='界'.repeat(20000)
  const one=await workbook(t,['一'],9,text), path=join(one.dir,'one.md')
  await one.fetch(path)
  const expected='# book.xlsx\n\n## 一!A1:A9 一：A1:A9，9 行 1 列\n\n'+Array.from({length:9},(_,i)=>'一!A'+(i+1)+' '+text).join('\n')+'\n'
  assert.equal(await readFile(path,'utf8'),expected)
  const two=await workbook(t,['一','二'],9,text), rejected=join(two.dir,'two.md')
  await assert.rejects(two.fetch(rejected),{code:'too_large'})
  await assert.rejects(access(rejected),{code:'ENOENT'})
})
