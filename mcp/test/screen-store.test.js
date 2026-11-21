import assert from 'node:assert/strict'
import {access,mkdir,mkdtemp,readFile,realpath,rename,rm,symlink,utimes,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {createScreenStore} from '../../lib/look/screen.js'

async function fixture(t) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'look-screen-store-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  return dir
}

test('截图存储根被替换为链接后不清理其他目录',async t=>{
  const dir=await fixture(t), root=join(dir,'screens'), other=join(dir,'outside')
  await mkdir(root);await mkdir(other)
  const name='1730000000000-00000000-0000-4000-8000-000000000000', group=join(other,name)
  await mkdir(group);await writeFile(join(group,'keep.txt'),'SYNTHETIC')
  await utimes(group,new Date(0),new Date(0))
  const store=createScreenStore({dir:root,ttlMs:1,now:()=>2000000000000})
  await rename(root,join(dir,'original'));await symlink(other,root)
  await store.cleanup()
  assert.equal(await readFile(join(group,'keep.txt'),'utf8'),'SYNTHETIC')
})

test('截图清理只回收其命名的过期平铺目录，保留未知与新文件',async t=>{
  const dir=await fixture(t), old=0, now=2000000000000, store=createScreenStore({dir,ttlMs:100,now:()=>old})
  const expired=await store.path();await writeFile(expired,'old')
  const oldGroup=join(expired,'..');await utimes(expired,new Date(old),new Date(old));await utimes(oldGroup,new Date(old),new Date(old))
  const unknown=join(dir,'user-notes');await mkdir(unknown);await writeFile(join(unknown,'keep.txt'),'keep');await utimes(unknown,new Date(old),new Date(old))
  const clean=createScreenStore({dir,ttlMs:100,now:()=>now})
  await Promise.all([clean.cleanup(),clean.cleanup()])
  await assert.rejects(access(expired),{code:'ENOENT'})
  assert.equal(await readFile(join(unknown,'keep.txt'),'utf8'),'keep')
})
