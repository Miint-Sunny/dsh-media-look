import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,mkdir,writeFile,rm,symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { selectCloudSamples,runCloudBatch } from '../../scripts/ocr-cloud-bench.mjs'

test('云对比只读固定数据集，按源、路径和哈希筛选，重跑不重复提交',async t=>{
 const root=await mkdtemp(join(tmpdir(),'look-cloud-bench-'));t.after(()=>rm(root,{force:true,recursive:true}))
 for(const group of ['synthetic-l3','public-l3','x']) await mkdir(join(root,group))
 const data=Buffer.from([137,80,78,71,13,10,26,10,1]),digest=createHash('sha256').update(data).digest('hex')
 const slot=join(root,'synthetic-l3','synthetic-chart.png');await writeFile(slot,data)
 await writeFile(join(root,'synthetic-l3','manifest.json'),JSON.stringify({samples:[{id:'synthetic-chart',input:slot,origin:'local-docx-pdfkit',sha256:digest}]}))
 await writeFile(join(root,'public-l3','manifest.json'),JSON.stringify({samples:[{id:'omni-1',cloudAllowed:false},{id:'x-poster',input:'../x/poster.png'}]}))
 const rows=await selectCloudSamples(root);assert.deepEqual(rows.map(x=>x.id),['synthetic-chart'])
 let calls=0;const ocr={recognize:async bytes=>{assert.deepEqual(bytes,data);calls++;return {blocks:[{type:'figure',box:[0,0,600,0,600,400,0,400],area:[0,0,1,1]}],lines:[],ms:22,cost:{estimatedYuan:0.02}}}}
 const out=join(root,'gemini-results.json');await runCloudBatch(rows,out,ocr);let result=await runCloudBatch(rows,out,ocr)
 assert.equal(calls,1);assert.deepEqual(result.samples[0].blocks,[{type:'figure',area:[0,0,1,1]}])
 await writeFile(slot,'unexpected bytes');await assert.rejects(runCloudBatch(rows,join(root,'new.json'),ocr),/哈希/)
 await rm(slot);await writeFile(join(root,'x','img.png'),data);await symlink(join(root,'x','img.png'),slot)
 await assert.rejects(selectCloudSamples(root),/目录|链接/);assert.equal(calls,1)
})

async function runScript(t, script, args, prepare) {
  const home=await mkdtemp(join(tmpdir(),'look-cloud-cli-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  await mkdir(join(home,'.media-look','ocr','bench'),{recursive:true})
  await prepare?.(home)
  const fake=join(home,'offline.mjs')
  await writeFile(fake,`globalThis.fetch=async (_url,{headers})=>{
    if(headers.Authorization!=='Bearer placeholder') throw Error('未收到测试凭据')
    return Response.json({choices:[{finish_reason:'stop',message:{content:'语音'}}]})
  }`)
  const result=spawnSync(process.execPath,['--import',fake,fileURLToPath(new URL('../../scripts/'+script,import.meta.url)),...args],
    {cwd:home,env:{HOME:home,TMPDIR:home,PATH:process.env.PATH},encoding:'utf8',timeout:15000})
  assert.equal(result.status,0,result.stderr+result.stdout)
  return JSON.parse(result.stdout)
}

test('OCR 基准缺少凭据时报告配置名',async t=>{
  const result=await runScript(t,'ocr-cloud-bench.mjs',['--run'])
  assert.equal(result.status,'skipped')
  assert.match(result.reason,/GEMINI_API_KEY/)
})

test('语音验收用配置名读取假凭据并提交给假传输',{skip:!existsSync(new URL('../../scripts/cloud-smoke.mjs',import.meta.url))||!existsSync('/opt/homebrew/bin/ffmpeg')},async t=>{
  const result=await runScript(t,'cloud-smoke.mjs',['mimo','tone.wav'],async home=>{
    const keysFile=join(home,'fixture.values')
    await writeFile(keysFile,'FIXTURE_AUDIO=placeholder')
    await writeFile(join(home,'.media-look','config.json'),JSON.stringify({keysFile,asr:{mimo:{apiKeyEnv:'FIXTURE_AUDIO'}}}))
    const audio=spawnSync('/opt/homebrew/bin/ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=duration=60',join(home,'tone.wav')])
    assert.equal(audio.status,0)
  })
  assert.ok(result.segments>0)
  assert.deepEqual(result.gaps,[])
})
