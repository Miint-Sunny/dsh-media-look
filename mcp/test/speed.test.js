import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createSpeed} from '../../lib/look/speed.js'
test('按单位保存最近样本，用中位数预估剩余页数，坏记录给出提示',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'look-speed-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'speed.json'), speed=createSpeed({file,samples:3})
  for(const ms of [90000,3000,5000,4000]) await speed.record({engine:'local',model:'small',ms,units:1})
  assert.equal((await speed.estimate('local','small',2)).seconds,8)
  assert.equal((await speed.estimate('local','other',2)).seconds,undefined)
  await writeFile(file,'{')
  assert.match((await speed.estimate('local','small',1)).notes.join(''),/损坏/)
  await speed.record({engine:'local',model:'small',ms:1000,units:0.5})
  assert.equal((await speed.estimate('local','small',2)).seconds,4)
})
