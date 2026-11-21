import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import sharp from 'sharp'
import { createConfig } from '../../lib/config.js'
import { createIo, FileStore } from '../../lib/io.js'
import { Cache } from '../../lib/cache.js'
import { createWebRuntime } from '../../lib/look/web/runtime.js'
test('网页运行时按需启动浏览器，关闭会取消等待中的请求且不允许新请求', async t => {
  const dir=await mkdtemp(join(tmpdir(),'look-runtime-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const config=createConfig(Schema).resolveConfig({cache:{dir},web:{timeoutSeconds:10}})
  const io=createIo(config,{sharp}); await io.initialize()
  const cache=new Cache({store:new FileStore(join(dir,'entries')),now:Date.now,ttlMs:86400000,maxBytes:1e6})
  let started, launches=0; const signalSeen=new Promise(resolve=>{started=resolve})
  const runtime=createWebRuntime({config,io,cache,sharp,tmpDir:dir,run:()=>{throw Error('unexpected program')},lookup:()=>{started()},launch:async()=>{launches++;throw Error('unexpected browser')}})
  const pending=runtime.look('https://example.com/a',{target:'https://example.com/a'}, {})
  await signalSeen
  const rejected=assert.rejects(pending)
  await runtime.close(); await rejected
  assert.equal(launches,0)
  await assert.rejects(runtime.look('https://example.com/b',{}),/已关闭/)
})
