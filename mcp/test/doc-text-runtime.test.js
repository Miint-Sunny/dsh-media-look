import test from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, open, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { Cache } from '../../lib/cache.js'
import { createIo, FileStore } from '../../lib/io.js'
import { createDocumentRuntime } from '../../lib/look/doc/runtime.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createPathGuard } from '../../lib/look/paths.js'
import { createLookService } from '../../lib/look/service.js'

async function setup(t, options={}) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'look-text-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const config=createConfig(Schema).resolveConfig({offlineOnly:true,cache:{dir:join(dir,'cache')},...options})
  const io=createIo(config), tmpDir=join(dir,'work')
  await io.initialize()
  const cache=new Cache({store:new FileStore(join(io.root,'entries'),{pruneArtifacts:io.prune}),now:Date.now,ttlMs:60000,maxBytes:1e8})
  const guard=createPathGuard({allowedRoots:[dir],deniedPaths:[io.root],cwd:dir,configFile:'fixture'})
  const docs=createDocumentRuntime({config,cache,io,tmpDir})
  t.after(()=>docs.close())
  const service=createLookService({config,guard,guardWrite:path=>guard.resolveWritable(path),docs,tmpDir,jobs:createJobs({keepMs:10000}),waitMs:30000})
  return {dir,service,config,docs,guard,cache}
}

test('同一 GBK 正文在四个工具间和另一份文件复用解码，dryRun 不解码',async t=>{
  const {dir,service}=await setup(t)
  const bytes=await readFile(new URL('./fixtures/doc/gbk.txt',import.meta.url))
  const target=join(dir,'one.txt'), copy=join(dir,'two.txt')
  await writeFile(target,bytes);await writeFile(copy,bytes)
  let decodes=0
  const decode=TextDecoder.prototype.decode
  t.mock.method(TextDecoder.prototype,'decode',function(input,options){
    if(input?.byteLength===bytes.length) decodes++
    return decode.call(this,input,options)
  })
  assert.equal((await service.look({target,dryRun:true})).kind,'plan')
  assert.equal(decodes,0)
  assert.match((await service.look({target})).material.join(' '),/简体中文/)
  const cold=decodes
  assert.ok(cold>0)
  assert.match((await service.zoom({target,at:'sec1'})).material.join(' '),/测试/)
  assert.match((await service.find({target:copy,query:'简体'})).material.join(' '),/简体中文/)
  const exported=await service.fetch({target})
  assert.match(await readFile(exported.ui.files[0].path,'utf8'),/简体中文/)
  assert.equal(decodes,cold)
})

test('同时读取同一正文时，解码缓存只发布一次',async t=>{
  const {dir,service,cache}=await setup(t)
  const target=join(dir,'concurrent.txt')
  await writeFile(target,await readFile(new URL('./fixtures/doc/gbk.txt',import.meta.url)))
  const store=cache.put.bind(cache),entered=Promise.withResolvers(),release=Promise.withResolvers()
  let publications=0
  t.mock.method(cache,'put',async (key,value)=>{
    publications++
    entered.resolve()
    await release.promise
    return store(key,value)
  })
  const first=service.look({target})
  await entered.promise
  const started=Promise.withResolvers(),get=cache.get.bind(cache)
  t.mock.method(cache,'get',async key=>{
    const value=await get(key)
    started.resolve()
    return value
  })
  const second=service.zoom({target,at:'sec1'})
  // 第二次缓存查找先看见尚未发布的正文，再让第一次发布完成。
  await started.promise
  release.resolve()
  const results=await Promise.all([first,second])
  for(const result of results) assert.match(result.material.join(' '),/简体中文/)
  assert.equal(publications,1)
})

test('格式、分段和编码门槛改变时，重新选择相应正文与导出',async t=>{
  const {dir,service,config}=await setup(t)
  const json=join(dir,'story.json'),txt=join(dir,'story.txt')
  const data='{"value":1}'
  await writeFile(json,data);await writeFile(txt,data)
  const readExport=async target=>{
    const result=await service.fetch({target})
    return readFile(result.ui.files[0].path,'utf8')
  }
  assert.match(await readExport(json),/\n  "value": 1/)
  assert.match(await readExport(txt),/\n\{"value":1\}\n/)
  config.doc.textChunkChars=3
  assert.match((await service.zoom({target:txt,at:'sec2'})).material.join(' '),/alu/)
  const sample=await readFile(new URL('./fixtures/doc/gbk.txt',import.meta.url))
  await writeFile(txt,Buffer.concat([sample,Buffer.from([0xfe,0xfe])]))
  assert.match((await service.look({target:txt})).title,/gb18030/)
  config.doc.encodingMinScore=1
  const uncertain=await service.look({target:txt})
  assert.match(uncertain.lines.join(' '),/无法确定编码/)
  assert.deepEqual(uncertain.ui.read.map(row=>[row.stage,row.route]),[['source','decode']],'文本卡片照样有「读取方式」')
})

test('达到文本字节上限时保留完整字符并注明未读字节，查找和导出都只用前缀',async t=>{
  const {dir,service,config}=await setup(t)
  config.doc.maxUnzippedMB=10/1e6
  const target=join(dir,'limit.txt')
  await writeFile(target,'你好A🦉后文')
  const overview=await service.look({target})
  assert.equal(overview.kind,'doc')
  assert.equal(overview.partial,true)
  assert.match(overview.lines.join(' '),/10 字节/)
  assert.match(overview.lines.join(' '),/7 字节/)
  assert.match(overview.material.join(' '),/你好A/)
  assert.doesNotMatch(overview.material.join(' '),/�|🦉|后文/)
  assert.equal((await service.find({target,query:'后文'})).ui.hits.items.length,0)
  const doc=await service.fetch({target})
  assert.equal(doc.partial,true)
  const exported=await readFile(doc.ui.files[0].path,'utf8')
  assert.match(exported,/10 字节/);assert.match(exported,/你好A/);assert.doesNotMatch(exported,/后文|�|🦉/)
})

test('两个同长度同前缀文档和不同字节预算各自保留导出；原文件改写与替换可见',async t=>{
  const {dir,service,config}=await setup(t)
  config.doc.maxUnzippedMB=4/1e6
  const target=join(dir,'a','story.txt'),other=join(dir,'b','story.txt')
  await mkdir(join(dir,'a'));await mkdir(join(dir,'b'))
  await writeFile(target,'abcdONE');await writeFile(other,'abcdTWO')
  const output=async path=>{
    const result=await service.fetch({target:path})
    assert.equal(result.kind,'doc',result.lines.join(' '))
    return result.ui.files[0].path
  }
  const a=await output(target),b=await output(other)
  assert.notEqual(a,b)
  config.doc.maxUnzippedMB=20/1e6
  const full=await output(target)
  assert.notEqual(a,full)
  assert.doesNotMatch(await readFile(a,'utf8'),/ONE/)
  assert.match(await readFile(full,'utf8'),/abcdONE/)
  const stamp=new Date(1600000000000)
  await utimes(target,stamp,stamp)
  await service.look({target})
  await writeFile(target,'abcdNEW')
  await utimes(target,stamp,stamp)
  assert.match((await service.zoom({target,at:'sec1'})).material.join(' '),/abcdNEW/)
  const replacement=join(dir,'replacement.txt')
  await writeFile(replacement,'abcdEND');await utimes(replacement,stamp,stamp);await rename(replacement,target)
  assert.match((await service.zoom({target,at:'sec1'})).material.join(' '),/abcdEND/)
  await link(target,join(dir,'alias.txt'))
  assert.equal((await service.look({target})).code,'denied')
})

test('概览准确报告未列出的目录条数',async t=>{
  const {dir,service}=await setup(t,{look:{budget:{textChars:6000}}})
  const target=join(dir,'notes.md')
  const heading='内容'.repeat(24)
  await writeFile(target,Array.from({length:80},(_,i)=>'# '+heading+i+'\n正文').join('\n'))
  const overview=await service.look({target})
  const outline=overview.material.find(value=>value.startsWith('目录'))
  const omitted=80-(outline.split('\n').length-1)
  assert.ok(omitted>0)
  assert.match(overview.lines.join(' '),new RegExp('(?:尚有|还有|剩余) '+omitted+' 条'))
})

test('同段每个命中有对应片段，满 50 处写明上限',async t=>{
  const {dir,service}=await setup(t)
  const target=join(dir,'find.txt')
  const text=['甲 NEEdle','乙 needle','丙 NEEDLE'].join('分'.repeat(150))
  await writeFile(target,'# 标题\n'+text)
  const hits=(await service.find({target,query:'needle'})).ui.hits.items
  assert.deepEqual(hits.map(hit=>hit.anchor),['sec1','sec1','sec1'])
  assert.match(hits[0].text,/甲 NEEdle/);assert.match(hits[1].text,/乙 needle/);assert.match(hits[2].text,/丙 NEEDLE/)
  await writeFile(target,'needle '.repeat(50))
  const exact=await service.find({target,query:'needle'})
  assert.equal(exact.ui.hits.items.length,50)
  assert.match(exact.lines.join(' '),/上限.*50|50.*上限/)
  await writeFile(target,'needle '.repeat(70))
  const capped=await service.find({target,query:'needle'})
  assert.equal(capped.ui.hits.items.length,50)
  assert.match(capped.lines.join(' '),/上限.*50|50.*上限/)
})

test('字幕时间点按半开区间取所有重叠条目，时间范围和正文词各自定位',async t=>{
  const {dir,service}=await setup(t)
  const target=join(dir,'story.vtt')
  await writeFile(target,'WEBVTT\n\n00:10.000 --> 00:20.000\n字面写 2:15\n\n02:14.000 --> 02:15.000\n刚结束\n\n02:15.000 --> 02:17.000\n同时播放\n\n02:14.500 --> 02:16.000\n仍在播放\n\n02:17.000 --> 02:18.000\n下一条')
  const find=async query=>(await service.find({target,query})).ui.hits.items.map(hit=>hit.text)
  assert.deepEqual(await find('2:15'),['仍在播放','同时播放'])
  assert.deepEqual(await find('2:15-2:17'),['仍在播放','同时播放'])
  assert.deepEqual(await find('2:30'),[])
  assert.match((await find('字面'))[0],/字面写 2:15/)
})

test('没有可用字幕条目时解释为什么概览为空',async t=>{
  const {dir,service}=await setup(t)
  const target=join(dir,'empty.vtt')
  await writeFile(target,'WEBVTT\n\n这段没有有效的时间码')
  const empty=await service.look({target})
  assert.match(empty.lines.join(' '),/没有.*字幕|未.*字幕/)
})

test('检查路径后文件被替换，即使长度和 mtime 一样也拒绝继续',async t=>{
  const {dir,docs,guard}=await setup(t)
  const target=join(dir,'story.txt'),replacement=join(dir,'new.txt'),stamp=new Date(1610000000000)
  await writeFile(target,'before');await utimes(target,stamp,stamp)
  const file=await guard.resolve(target)
  await writeFile(replacement,'secret');await utimes(replacement,stamp,stamp)
  await rename(replacement,target)
  await assert.rejects(docs.look(file,{}),{code:'denied'})
})

test('超限文本的试探与实际工具读取，均不复制整份稀疏文件',async t=>{
  const {dir,service,config}=await setup(t)
  config.doc.maxUnzippedMB=16/1e6
  const target=join(dir,'sparse.txt')
  const file=await open(target,'wx')
  try {await file.write('public-prefix');await file.truncate(32*1024*1024)} finally {await file.close()}
  // 私有快照目录故意不可用，文本直接从通过路径检查的文件描述符读取。
  await writeFile(join(dir,'work'),'occupied')
  assert.equal((await service.look({target,dryRun:true})).kind,'plan')
  const result=await service.find({target,query:'public-prefix'})
  assert.equal(result.kind,'doc',result.lines.join(' '))
  assert.match(result.material.join(' '),/public-prefix/)
})

test('JSON 查看、查找和导出保留原始数字和重复字段', async t => {
  const { dir, service } = await setup(t)
  const target = join(dir, 'values.json')
  await writeFile(target, '{"id":9007199254740993,"amount":1e400,"a":1,"a":2,"raw":"x y"}')
  const found = await service.find({ target, query: '9007199254740993' })
  assert.equal(found.ui.hits.items.length, 1)
  const saved = await service.fetch({ target })
  for (const text of [(await service.zoom({ target, at: 'sec1' })).material.join(' '), await readFile(saved.ui.files[0].path, 'utf8')]) {
    assert.match(text, /9007199254740993.*1e400.*"a":\s*1.*"a":\s*2.*"x y"/s)
  }
})

test('人工分段不能截断关键词，真实换行仍阻止跨行拼字', async t => {
  const { dir, service } = await setup(t)
  for (const ext of ['txt', 'md']) {
    const target = join(dir, 'long.' + ext)
    const prefix = (ext === 'md' ? '# Heading\n' : '') + 'a'.repeat(2998)
    await writeFile(target, prefix + 'boundary next')
    const find = () => service.find({ target, query: 'boundary' })
    assert.deepEqual((await find()).ui.hits.items.map(hit => hit.anchor), ['sec1'])
    await writeFile(target, prefix + 'bo\nundary next')
    assert.equal((await find()).ui.hits.items.length, 0)
  }
})
