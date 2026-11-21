import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,mkdir,writeFile,rm,symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
