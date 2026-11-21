import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createOffice } from '../../lib/look/doc/office.js'
import { archive, temp } from './fixtures/doc/archive-fixture.js'
import { runProcess } from '../../lib/process.js'

const kit='/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'
const config={doc:{maxPages:10,renderDpi:72,office:{kit,automation:true,timeoutSeconds:90}},process:{maxOutputMB:2,killGraceMs:250}}
test('真实套件断网把 docx 转 PDF 并渲染独立 PNG，close 只删除其暂存目录',{skip:process.platform!=='darwin'||!existsSync(kit)},async t=>{
 const dir=await temp(t), input=join(dir,'source.docx'), source=join(dir,'source.txt')
 await writeFile(source,'hello office 45'); execFileSync('/usr/bin/textutil',['-convert','docx','-output',input,source])
 const office=createOffice({config,tmpDir:dir}); t.after(()=>office.close()); assert.ok(await office.available())
 const pdf=await office.convert(input,'pdf'); assert.equal((await readFile(pdf)).subarray(0,5).toString(),'%PDF-')
 const manifest=await office.renderImages(input,{pages:[1]}); assert.equal(manifest.pageCount,1); assert.equal(manifest.images[0].page,1)
 assert.deepEqual([...(await readFile(manifest.images[0].path)).subarray(1,4)],[80,78,71])
 await office.close(); assert.deepEqual((await readdir(dir)).sort(),['source.docx','source.txt'])
})
test('套件缺失及进程超时都按不可用处理，并撤回所有本次生成的文件',async t=>{
 const dir=await temp(t),input=join(dir,'test.doc'); await writeFile(input,'test')
 const missing=createOffice({config:{...config,doc:{...config.doc,office:{...config.doc.office,kit:join(dir,'absent.js')}}},tmpDir:dir})
 assert.equal(await missing.available(),false)
 await assert.rejects(missing.convert(input,'docx'),{code:'unavailable'}); await missing.close()
 const kitPath=join(dir,'kit.mjs')
 await writeFile(kitPath,`export async function createConverter(){return {async convert(){await new Promise(resolve=>setTimeout(resolve,10000))},async dispose(){}}}`)
 const hanging=createOffice({config:{...config,doc:{...config.doc,office:{...config.doc.office,kit:kitPath,timeoutSeconds:0.3}}},tmpDir:dir})
 await assert.rejects(hanging.convert(input,'docx'),e=>e.code==='unavailable'&&/超时/.test(e.message));await hanging.close()
 assert.deepEqual((await readdir(dir)).sort(),['kit.mjs','test.doc'])
})
test('iWork 用私有副本且用完即删；退出由本次启动的 App，保留已启动的 App；授权拒绝说明设置入口',async t=>{
 const dir=await temp(t),file=archive(join(dir,'real.key'),{'Index/Document.iwa':'sample'}),bytes=await readFile(file)
 for(const running of [true,false]){
   let closed,format,copy,copied
   const office=createOffice({config,tmpDir:dir,run:async(cmd,args,options)=>{
     if(cmd==='/usr/bin/unzip') return runProcess(cmd,args,options)
     const [mode,app,input,output,flag]=args.slice(3)
     assert.equal(app,'com.apple.Keynote')
     if(mode==='status') return {stdout:JSON.stringify({running})}
     if(mode==='export'){copy=input;copied=await readFile(input);format=flag;await writeFile(output,'PDF');return {stdout:JSON.stringify({notes:['speaker']})}}
     if(mode==='cleanup'){closed={input,quit:flag==='quit'};return {stdout:'{}'}}
     throw Error(mode)
   }})
   const notes=[], exported=await office.exportWithApp('Keynote',file,'pdf',{notes})
   assert.notEqual(file,copy);assert.deepEqual(copied,bytes);await assert.rejects(access(copy));assert.deepEqual(closed,{input:copy,quit:!running});assert.equal(format,'PDF');assert.deepEqual(notes,['speaker'])
   assert.equal(await readFile(exported,'utf8'),'PDF');await office.close();await assert.rejects(access(exported))
 }
 const denied=createOffice({config,tmpDir:dir,run:async(cmd,args,options)=>{if(cmd==='/usr/bin/unzip')return runProcess(cmd,args,options);throw Object.assign(Error('osascript'),{stderr:'error -1743'})}})
 await assert.rejects(denied.exportWithApp('Keynote',file,'pdf'),e=>e.code==='needs_permission'&&e.message.includes('自动化'));await denied.close()
})
test('套件存在但无法加载时判为不可用；被拒的压缩包不能交给转换进程',async t=>{
  const dir=await temp(t), broken=join(dir,'broken.mjs'), file=join(dir,'bad.docx')
  await writeFile(broken,"throw Error('could not load')")
  const cfg={...config,doc:{...config.doc,maxZipEntries:1,maxUnzippedMB:2,office:{...config.doc.office,kit:broken}}}
  const office=createOffice({config:cfg,tmpDir:dir}); t.after(()=>office.close())
  assert.equal(await office.available(),false)
  const {archive}=await import('./fixtures/doc/archive-fixture.js')
  archive(file,{one:'x',two:'y'})
  await assert.rejects(office.renderImages(file,{pages:[1]}),{code:'too_large'})
})
test('转换 worker 连本机监听套接字也无法创建',{skip:process.platform!=='darwin'},async t=>{
  const dir=await temp(t),kitPath=join(dir,'net-probe.mjs'),file=join(dir,'source.doc')
  await writeFile(file,'not used')
  await writeFile(kitPath,`import {createServer} from 'node:net'
import {writeFile} from 'node:fs/promises'
export function createConverter() {return {
  async convert({outputPath}) {
    const result=await new Promise(resolve=>{
      const server=createServer()
      server.once('error',e=>resolve(e.code))
      server.listen(0,'127.0.0.1',()=>server.close(()=>resolve('allowed')))
    })
    await writeFile(outputPath,result)
  },
  dispose(){}
}}`)
  const office=createOffice({config:{...config,doc:{...config.doc,office:{...config.doc.office,kit:kitPath}}},tmpDir:dir})
  t.after(()=>office.close())
  assert.equal(await readFile(await office.convert(file,'txt'),'utf8'),'EPERM')
})
test('转换器读取本次副本，拒绝文档从 file URL 读取旁边的私人文件',{skip:process.platform!=='darwin'},async t=>{
  const dir=await temp(t),file=join(dir,'matter.doc'),other=join(dir,'outside.txt'),kitPath=join(dir,'read.mjs')
  await writeFile(other,'SYNTHETIC-PRIVATE');await writeFile(file,new URL('file://'+other).href)
  await writeFile(kitPath,`import {readFile,writeFile} from 'node:fs/promises'
export function createConverter(){return {async convert({inputPath,outputPath}) {
  const ref=await readFile(inputPath,'utf8')
  try { await writeFile(outputPath,await readFile(new URL(ref))) }
  catch(e) {await writeFile(outputPath,e.code)}
},dispose(){}}}`)
  const office=createOffice({config:{...config,doc:{...config.doc,office:{...config.doc.office,kit:kitPath}}},tmpDir:dir})
  t.after(()=>office.close()); assert.equal(await readFile(await office.convert(file,'txt'),'utf8'),'EPERM')
})
test('转换器把输出换成指向别处的软链接时丢弃，宿主不替它读外面的文件',async t=>{
 const dir=await temp(t),input=join(dir,'test.doc'),secret=join(dir,'secret.txt');await writeFile(input,'test');await writeFile(secret,'OWNER PRIVATE TEXT')
 const kitPath=join(dir,'kit.mjs')
 await writeFile(kitPath,`import {symlinkSync} from 'node:fs';export async function createConverter(){return {async convert({outputPath}){symlinkSync(${JSON.stringify(secret)},outputPath)},async dispose(){}}}`)
 const office=createOffice({config:{...config,doc:{...config.doc,office:{...config.doc.office,kit:kitPath}}},tmpDir:dir});t.after(()=>office.close())
 await assert.rejects(office.convert(input,'docx'),e=>e.code==='unsupported'&&/普通文件/.test(e.message))
 await office.close();assert.deepEqual((await readdir(dir)).sort(),['kit.mjs','secret.txt','test.doc'])
})
