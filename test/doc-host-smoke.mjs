/** 临时 DSH profile 的真实工具验收。默认只允许离线配置。云端开关只查一页自造扫描件。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, realpath, readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

export const inject=['tools','mediaLens','llm','attachments','workingDirectory']
export async function apply(ctx) {
  try {
    const root=process.env.MEDIA_LOOK_DOC_SMOKE_DIR, home=process.env.MEDIA_LOOK_HOME, dshHome=process.env.DSH_HOME
    for(const path of [root,home,dshHome]) assert.ok(path&&isAbsolute(path),'请配置专用样张、媒体数据和 DSH 临时目录')
    assert.notEqual(resolve(dshHome),join(homedir(),'.dsh'))
    assert.notEqual(resolve(home),join(homedir(),'.media-look'))
    const cloud=process.env.MEDIA_LOOK_CLOUD_SMOKE==='1'
    const config=JSON.parse(await readFile(join(home,'config.json'),'utf8'))
    const visual=process.env.MEDIA_LOOK_DOC_VISUAL_SMOKE==='1'
    assert.ok(!(visual && cloud),'直接看图模式与云验收不可同时启用')
    if(visual) {
      assert.equal(config.offlineOnly,false,'检查在线配置下直接看图也不发出请求')
      assert.equal(config.keysFile,join(home,'private','absent.env'))
      await assert.rejects(realpath(config.keysFile),{code:'ENOENT'})
    } else if(!cloud) assert.equal(config.offlineOnly,true,'离线烟测必须在专用 config.json 中设置 offlineOnly:true')
    const manifest=JSON.parse(await readFile(join(root,'fixtures.json'),'utf8'))
    assert.equal(manifest.source,'locally generated')
    const exec={signal:new AbortController().signal}
    for(const name of ['look','look_zoom','look_find','look_fetch']) assert.ok(ctx.tools.get(name),name)
    async function target(sample) {
      assert.equal(basename(sample.name),sample.name)
      const path=join(await realpath(root),'fixtures',sample.name)
      assert.equal(await realpath(path),path)
      const bytes=await readFile(path)
      assert.equal(createHash('sha256').update(bytes).digest('hex'),sample.sha256)
      return path
    }
    async function call(tool,args) {
      const deadline=Date.now()+600000
      while(Date.now()<deadline) {
        const value=await ctx.tools.get(tool).execute(args,exec)
        if(value.kind==='pending') continue
        assert.notEqual(value.kind,'error',value.lines?.join(' '))
        return value
      }
      throw Error(tool+' 超时')
    }
    if(visual) {
      const counters=globalThis[Symbol.for('media-look.doc-smoke-counters')]
      assert.ok(counters,'须给 DSH 的 Node 宿主传 --import 预载 test/support/doc-host-fence.mjs')
      const [{Session,SessionId},{LlmAdapter}]=await Promise.all([import('@deepseek-ai/dsh-session'),import('@deepseek-ai/dsh-llm')])
      let generationCalls=0
      class Fixture extends LlmAdapter {
        async resolveModel(provider,model){return {provider,id:model,name:model,inputModalities:['text','image'],defaultMaxTokens:1024}}
        async *stream(){generationCalls++;throw Error('烟测只声明图像能力，不生成回答')}
      }
      const id='media-look-doc-fixture'
      ctx.effect(()=>ctx.llm.registerAdapter([id],new Fixture()))
      const ensure=ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
      ctx.workingDirectory.ensure=(agent,signal)=>agent?.options?.provider===id?join(root,'fixtures'):ensure(agent,signal)
      exec.agent={session:Session.create(SessionId('media-look-direct-page-smoke')),options:{provider:id,model:'vision'}}
      const sample=manifest.samples.find(s=>s.id==='scan-pdf')
      const cacheDir=config.cache.dir
      const ledger=async()=>{
        try {const entries=(await readdir(join(cacheDir,'usage'))).sort();return await Promise.all(entries.map(async name=>[name,await readFile(join(cacheDir,'usage',name),'utf8')]))}
        catch(error) {if(error.code==='ENOENT')return [];throw error}
      }
      assert.deepEqual(await ledger(),[],'本次独立 profile 必须从空账本开始')
      const result=await call('look_zoom',{target:await target(sample),at:'p3'})
      assert.equal(result.images.length,1)
      assert.equal(result.images[0].anchor,'p3')
      assert.ok(result.images[0].attachment && !result.images[0].data && !result.images[0].base64)
      const log=join(home,'replay-result.json')
      await writeFile(log,JSON.stringify(result),{mode:0o600})
      const replay=JSON.parse(await readFile(log,'utf8'))
      const block=ctx.tools.get('look_zoom').output.render({},replay).find(block=>block.type==='image')
      assert.deepEqual(block.attachment,result.images[0].attachment)
      const stored=await ctx.attachments.readImage(block.attachment,exec.signal)
      assert.deepEqual(stored.ref,block.attachment)
      const bytes=Buffer.from(stored.data),digest=createHash('sha256').update(bytes).digest('hex')
      assert.equal(bytes.length,stored.ref.bytes)
      assert.ok(bytes.length>1000 && stored.ref.width>0 && stored.ref.height>0)
      const recovered=join(home,'replayed-p3.'+(stored.ref.mediaType==='image/png'?'png':'jpg'))
      await writeFile(recovered,bytes,{mode:0o600})
      assert.equal(createHash('sha256').update(await readFile(recovered)).digest('hex'),digest)
      assert.deepEqual(counters,{network:0,ocrWorkers:0});assert.equal(generationCalls,0)
      assert.deepEqual(await ledger(),[])
      console.log('MEDIA_LOOK_DOC_ATTACHMENT_OK '+JSON.stringify({sourceSha256:sample.sha256,page:'p3',attachmentId:stored.ref.attachmentId,
        bytes:bytes.length,width:stored.ref.width,height:stored.ref.height,sha256:digest,recovered,counters,generationCalls,ledgerEntries:0}))
    } else if(cloud) {
      const sample=manifest.cloudSample
      assert.equal(sample.name,'cloud-page.pdf')
      const found=await call('look_find',{target:await target(sample),query:'NEBULA',language:'en'})
      assert.match(found.material.join('\n'),/p1@[\d.,]+.*NEBULA/i)
      assert.ok(found.lines.some(line=>line.includes('Gemini')&&line.includes('提交')&&line.includes('1 页')),'需要本次真实的一页 Gemini 提交凭据')
      console.log('MEDIA_LOOK_DOC_CLOUD_HOST_OK '+JSON.stringify({inputSha256:sample.sha256,anchor:'p1',route:found.lines}))
    } else {
      const sample=manifest.samples.find(s=>s.id==='text-pdf')
      const text=await target(sample),look=await call('look',{target:text})
      assert.ok(look.material.some(s=>s.includes('JUNIPER')))
      assert.match(ctx.tools.get('look').output.render({},look)[0].text,/<media_material>/)
      const scanSample=manifest.samples.find(s=>s.id==='scan-pdf')
      const scan=await target(scanSample)
      const direct=await call('look_zoom',{target:scan,at:'p3',language:'en'})
      assert.doesNotMatch(direct.lines.join(' '),/本次向 (?:Gemini|OpenAI)|第 \d+ 页识别：/)
      const assisted=await call('look_zoom',{target:scan,at:'p3',language:'en',assist:'ocr'})
      assert.match(assisted.material.join('\n'),/NEBULA/i)
      const found=await call('look_find',{target:scan,query:'NEBULA',language:'en'})
      assert.match(found.material.join('\n'),/p3@[\d.,]+.*NEBULA/i)
      const zoom=await call('look_zoom',{target:scan,at:'p3',language:'en'})
      assert.ok(zoom.material.some(s=>s.includes('NEBULA')))
      const saved=await call('look_fetch',{target:scan})
      assert.ok(saved.lines.some(s=>s.includes('Markdown')))
      console.log('MEDIA_LOOK_DOC_HOST_OK '+JSON.stringify({textPdfSha256:sample.sha256,scanPdfSha256:scanSample.sha256,hit:found.material,zoom:'p3',explicitOcr:'p3',route:found.lines,exported:saved.lines}))
    }
    process.exit(0)
  } catch(error) {console.error(error);process.exit(1)}
}
