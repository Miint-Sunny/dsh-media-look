import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,writeFile,readFile,stat,symlink,readdir,realpath,link} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {withDocSource} from '../../lib/look/doc/source.js'
const copy={timeoutMs:5000,killGraceMs:100}
test('文档副本固定内容与扩展名，结束移除，路径替换和超限拒绝', async t=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'look-doc-src-')));t.after(()=>rm(dir,{recursive:true,force:true}))
 const path=join(dir,'报告.txt'),temp=join(dir,'private')
 await writeFile(path,'正文')
 const props=await stat(path), file={realPath:path,size:props.size,mtimeMs:props.mtimeMs}
 await withDocSource(file,{tmpDir:temp,maxBytes:20,...copy},async copy=>{
   assert.notEqual(copy.realPath,path);assert.ok(copy.realPath.endsWith('.txt'));assert.equal(copy.originalPath,path)
   assert.equal(await readFile(copy.realPath,'utf8'),'正文');assert.match(copy.identity,/^[a-f0-9]{64}$/)
 });assert.deepEqual(await readdir(temp),[])
 await assert.rejects(withDocSource(file,{tmpDir:temp,maxBytes:1,...copy},()=>{}),{code:'too_large'})
 const other=join(dir,'other');await writeFile(other,'正文');await rm(path);await symlink(other,path)
 await assert.rejects(withDocSource(file,{tmpDir:temp,maxBytes:20,...copy},()=>{}),{code:'denied'})
 await rm(path);await link(other,path)
 await assert.rejects(withDocSource(file,{tmpDir:temp,maxBytes:20,...copy},()=>{}),{code:'denied'})
})
