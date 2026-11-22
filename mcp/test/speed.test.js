import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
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

test('截断次数按引擎和模型累计到 truncated，不进估时；旧文件没有 runs 和 truncated 照常读，字段损坏按损坏记录处理',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'look-speed-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'speed.json'), speed=createSpeed({file,samples:3}), key=JSON.stringify(['local','small'])
  await writeFile(file,JSON.stringify({version:1,rows:{[key]:[1000]}}))
  await speed.record({engine:'local',model:'small',ms:3000,truncated:true})
  await speed.record({engine:'local',model:'small',ms:2000,truncated:false})
  await speed.record({engine:'local',model:'big',ms:500,truncated:true})
  await speed.record({engine:'local',model:'small',ms:Number.NaN,truncated:true})
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{version:1,rows:{[key]:[1000,3000,2000],[JSON.stringify(['local','big'])]:[500]},runs:{[key]:2,[JSON.stringify(['local','big'])]:1},truncated:{[key]:1,[JSON.stringify(['local','big'])]:1}})
  assert.equal((await speed.estimate('local','small',1)).seconds,2)
  for(const [name,bad] of [['truncated',{[key]:0}],['truncated',{[key]:'1'}],['truncated',[1]],['runs',{[key]:0}],['runs',[1]]]){
    await writeFile(file,JSON.stringify({version:1,rows:{[key]:[1000]},[name]:bad}))
    assert.match((await speed.estimate('local','small',1)).notes.join(''),/损坏/)
  }
})
