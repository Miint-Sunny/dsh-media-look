import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, readdir, mkdir, symlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createIo } from '../../lib/io.js'
test('网页导出留在媒体缓存，拒绝越界名字和超出容量的结果', async t => {
  const dir = await mkdtemp(join(tmpdir(),'look-web-artifacts-')); t.after(() => rm(dir,{recursive:true,force:true}))
  const config = createConfig(Schema).resolveConfig({cache:{dir,maxGB:0.001}})
  const io = createIo(config)
  await io.initialize()
  const path = await io.saveArtifact('abc123','page.md',Buffer.from('文章'))
  assert.equal(path,await realpath(join(dir,'media','abc123','page.md'))); assert.equal(await readFile(path,'utf8'),'文章')
  await assert.rejects(io.saveArtifact('abc123','../escape',Buffer.from('x')), /名称/)
  await assert.rejects(io.saveArtifact('abc123','big.png',Buffer.alloc(1000001)), /容量/)
  assert.deepEqual(await readdir(join(dir,'media','abc123')), ['page.md'])
})
test('网页导出拒绝媒体组目录的符号链接，不向外部目录写入', async t => {
  const dir=await mkdtemp(join(tmpdir(),'look-artifact-link-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const config=createConfig(Schema).resolveConfig({cache:{dir:join(dir,'cache')}}), io=createIo(config)
  await io.initialize(); await mkdir(join(dir,'outside')); await mkdir(join(dir,'cache/media'))
  await symlink(join(dir,'outside'),join(dir,'cache/media/abc123'))
  await assert.rejects(io.saveArtifact('abc123','page.md',Buffer.from('x')), /符号链接/)
  assert.deepEqual(await readdir(join(dir,'outside')),[])
})
