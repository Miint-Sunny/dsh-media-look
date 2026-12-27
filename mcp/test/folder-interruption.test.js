import assert from 'node:assert/strict'
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import Schema from '@deepseek-ai/schemastery'
import {createConfig} from '../../lib/config.js'
import {createFolderViews} from '../../lib/look/folder.js'
import {runProcess} from '../../lib/process.js'

test('串行目录查询取消时停止枚举，元数据超时和输出超限不继续下一项',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'look-folder-control-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  for(const name of ['a.wav','b.wav','c.wav']) await writeFile(join(dir,name),'synthetic')
  const config=createConfig(Schema).resolveConfig({look:{folder:{metadataConcurrency:1}}})
  for(const kind of ['cancelled','timeout','output_limit']) {
    let probes=0
    const signal=kind==='cancelled'?AbortSignal.abort():undefined
    const api=createFolderViews({config,probe:async(_path,options)=>{
      probes++
      if(kind==='cancelled') options.signal.throwIfAborted()
      return runProcess(process.execPath,['-e',kind==='timeout'?'setTimeout(()=>{},5000)':"process.stdout.write('x'.repeat(8192))"],{timeoutMs:kind==='output_limit'?60_000:100,killGraceMs:5,maxBytes:32,...options})
    }})
    await assert.rejects(api.lookFolder({realPath:dir},{denyFilter:async()=>async()=>false},{signal}),error=>kind==='cancelled'?error.name==='AbortError':error.interruption===kind)
    assert.ok(probes<=1,'中断后不能处理后续文件')
  }
})
