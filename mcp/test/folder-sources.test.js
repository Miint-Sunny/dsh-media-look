import assert from 'node:assert/strict'
import {link,mkdir,mkdtemp,realpath,rm,symlink,unlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import {createConfig} from '../../lib/config.js'
import {createLookService} from '../../lib/look/service.js'
import {createPathGuard} from '../../lib/look/paths.js'
import {readFolderEntries} from '../../lib/look/folder.js'
import {createJobs} from '../../lib/look/jobs.js'
import {probeMedia} from '../../lib/probe.js'
import {runProcess} from '../../lib/process.js'

async function fixture(t, platform = process.platform) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'look-metadata-source-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const allowed=join(root,'allowed'),denied=join(root,'restricted'),tmp=join(root,'tmp')
  for(const dir of [allowed,denied,tmp]) await mkdir(dir)
  const config=createConfig(Schema).resolveConfig({ffprobePath:'/opt/homebrew/bin/ffprobe'})
  const guard=createPathGuard({allowedRoots:[allowed],deniedPaths:[denied],configFile:'fixture'})
  const run=(command,args,options)=>runProcess(command,args,{timeoutMs:60000,maxBytes:100000,killGraceMs:20,...options})
  const probe=platform==='win32'?probeMedia:async(path,options)=>{
    const result=await options.run('/opt/homebrew/bin/ffprobe',['-v','error','-show_entries','format=duration','-of','json',path],{signal:options.signal})
    return {durationSec:Number(JSON.parse(result.stdout).format.duration),hasVideo:false}
  }
  return {root,allowed,denied,guard,service:createLookService({config,guard,sharp,run,probe,platform,jobs:createJobs({keepMs:0}),tmpDir:tmp,waitMs:60000,av:{}})}
}

/** 某一项刚通过禁止路径核对就改动文件，复现核对与读取之间的更换。 */
function changeAfterCheck(guard,target,change) {
  const original=guard.denyFilter
  guard.denyFilter=async previous=>{
    if(previous) return previous
    const isDenied=await original()
    return async value=>{
      const result=await isDenied(value)
      if(value===target) await change()
      return result
    }
  }
}

test('目录元数据不读取在检查后更换的链接或多个路径共用的图片',async t=>{
  for(const mode of ['symlink','hardlink']) {
    const {allowed,denied,guard,service}=await fixture(t)
    const path=join(allowed,'image.png'), other=join(denied,'other.png')
    await sharp({create:{width:17,height:19,channels:3,background:'red'}}).png().toFile(other)
    if(mode==='hardlink') await link(other,path)
    else {
      await sharp({create:{width:2,height:2,channels:3,background:'blue'}}).png().toFile(path)
      changeAfterCheck(guard,path,async()=>{await unlink(path);await symlink(other,path)})
    }
    const result=await service.look({target:allowed})
    assert.equal(result.kind,'doc',JSON.stringify(result))
    assert.match(result.material.join('\n'),/image\.png｜未读取｜读取期间被移动、替换或有多个硬链接$/m)
    assert.doesNotMatch(JSON.stringify(result),/17×19/)
  }
})

for (const platform of ['darwin', 'win32']) test(platform+' 分支将打开的音频文件描述符交给 ffprobe',async t=>{
  const {allowed,service}=await fixture(t, platform)
  const bytes=Buffer.alloc(44+16000*2)
  bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8)
  bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(16000,24);bytes.writeUInt32LE(32000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(bytes.length-44,40)
  await writeFile(join(allowed,'one.wav'),bytes)
  const result=await service.look({target:allowed})
  assert.equal(result.kind,'doc',result.lines.join(' '))
  assert.match(result.material.join(' '),/音频｜0:01/)
})

test('子目录在元数据检查后变为链接时不返回链接目标的项数',async t=>{
  const {allowed,denied,guard,service}=await fixture(t)
  const child=join(allowed,'child'), parked=join(allowed,'parked')
  await mkdir(child)
  await writeFile(join(denied,'one.txt'),'synthetic')
  const {rename}=await import('node:fs/promises')
  changeAfterCheck(guard,child,async()=>{await rename(child,parked);await symlink(denied,child)})
  const result=await service.look({target:allowed})
  assert.equal(result.kind,'doc',JSON.stringify(result))
  assert.match(result.material.join('\n'),/child｜文件夹｜读取期间被移动或替换，未统计项数/)
  assert.doesNotMatch(result.material.join('\n'),/1 项/)
})

test('子文件夹在概览期间增删文件时照常计数，不让整次概览失败',async t=>{
  const {allowed,guard,service}=await fixture(t)
  const child=join(allowed,'downloads')
  await mkdir(child); await writeFile(join(child,'one.part'),'synthetic')
  changeAfterCheck(guard,child,()=>writeFile(join(child,'two.part'),'synthetic'))
  const result=await service.look({target:allowed})
  assert.equal(result.kind,'doc',JSON.stringify(result))
  assert.match(result.material.join('\n'),/downloads｜文件夹｜2 项/)
})

test('项数再多，禁止路径也只解析固定次数；期间改了指向时按新的指向重新核对',async t=>{
  const {realpath:resolve,stat,lstat,readlink}=await import('node:fs/promises')
  const root=await realpath(await mkdtemp(join(tmpdir(),'look-deny-filter-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const dir=join(root,'dir'), alias=join(root,'restricted')
  for(const name of ['a','b']) await mkdir(join(dir,name),{recursive:true})
  await symlink(join(dir,'a'),alias)
  let resolved=0
  const guard=createPathGuard({allowedRoots:[root],deniedPaths:[alias],configFile:'fixture',
    fs:{stat,lstat,readlink,realpath:async path=>{resolved++;return resolve(path)}}})
  const names=async denyFilter=>(await readFolderEntries(dir,{denyFilter})).map(row=>row.name)
  assert.deepEqual(await names(guard.denyFilter),['b'])
  const few=resolved
  for(let n=0;n<50;n++) await writeFile(join(dir,'file-'+n),'synthetic')
  resolved=0
  assert.equal((await names(guard.denyFilter)).length,51)
  assert.equal(resolved,few,'解析次数不随项数增加')
  const retarget=async previous=>{
    const filter=await guard.denyFilter(previous)
    if(!previous) {await unlink(alias);await symlink(join(dir,'b'),alias)}
    return filter
  }
  assert.ok(!(await names(retarget)).includes('b'),'开始时允许、随后被禁止的项不能列出')
})

test('没有权限读取的子文件夹只标出，不让整次概览失败',async t=>{
  const {allowed,service}=await fixture(t)
  const locked=join(allowed,'locked')
  await mkdir(locked); await writeFile(join(locked,'one.txt'),'synthetic')
  const {chmod}=await import('node:fs/promises')
  await chmod(locked,0o000)
  let result
  try { result=await service.look({target:allowed}) } finally { await chmod(locked,0o700) }
  assert.equal(result.kind,'doc',JSON.stringify(result))
  assert.match(result.material.join('\n'),/locked｜文件夹｜无权限读取，未统计项数/)
})
