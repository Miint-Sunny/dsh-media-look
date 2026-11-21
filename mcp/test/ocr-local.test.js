import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const worker = String.raw`
const readline = require('node:readline')
let busy = false
readline.createInterface({input:process.stdin}).on('line', async line => {
  const {id,image,lang,model} = JSON.parse(line)
  if (busy || image.includes('crash')) process.exit(7)
  busy = true
  if (image.includes('hang')) return
  await new Promise(r => setTimeout(r, 15))
  let lines = [{text:lang+' '+model,score:image.includes('low') && model==='small' ? 0.3 : 0.99,box:[0,1,9,1,9,6,0,6]}]
  if (model==='small' && /empty|blank/.test(image)) lines=[]
  console.log(JSON.stringify({id,width:10,height:8,lines,blank:image.includes('blank'),ms:15}))
  busy = false
})`
async function models(config, names) {
  for (const n of names) {
    const path = join(config.ocr.local.modelsDir, 'official_models', n+'_onnx')
    await mkdir(path,{recursive:true})
    for (const name of ['inference.onnx','inference.yml',...(n.startsWith('PP-OCRv6') ? ['inference.json'] : [])]) await writeFile(join(path,name),'fixture')
  }
}
async function example(t, opts={}) {
  const {createLocalOcr} = await import('../../lib/look/ocr/local.js')
  const dir = await mkdtemp(join(tmpdir(),'ocr-test-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const config = {cache:{dir:join(dir,'cache'),maxGB:1,ttlDays:14},ocr:{minScore:0.6,lowScoreRatio:0.3,maxInputPixels:10000,local:{python:process.execPath,modelsDir:join(dir,'paddlex'),engine:'onnxruntime',model:'small',retryModel:'medium',timeoutSeconds:3,idleSeconds:3,...opts}}}
  await models(config,['PP-OCRv6_small_det','PP-OCRv6_small_rec','PP-OCRv5_mobile_det','korean_PP-OCRv5_mobile_rec'])
  const children=[], speeds=[]
  const make=()=>createLocalOcr({config,recordSpeed:row=>speeds.push(row),spawn:(cmd,args,options)=>{
    assert.equal(cmd,'/usr/bin/sandbox-exec')
    assert.match(args[1],/deny network\*/)
    assert.ok(!Object.keys(options.env).some(n=>/key|token|secret/i.test(n)))
    assert.equal(options.env.HF_HUB_OFFLINE,'1')
    assert.equal(options.env.PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK,'True')
    const child=process.platform==='darwin' ? spawn(cmd,[...args.slice(0,2),process.execPath,'-e',worker],options) : spawn(process.execPath,['-e',worker],options)
    children.push(child)
    return child
  }})
  const ocr=make()
  t.after(()=>ocr.close())
  async function img(name) { const p=join(dir,name+'.png');await writeFile(p,name);return p }
  return {ocr,config,img,children,speeds,make}
}

test('识别请求串行使用同一个进程，记录像素框和实际用时',async t=>{
  const {ocr,img,children,speeds}=await example(t)
  assert.deepEqual(await ocr.available(),{ok:true})
  const a=await img('a'),b=await img('b')
  const [x,y]=await Promise.all([ocr.recognize(a,{lang:'fr'}),ocr.recognize(b,{lang:'ko'})])
  assert.deepEqual(x.lines,[{text:'fr small',score:0.99,box:[0,1,9,1,9,6,0,6]}])
  assert.equal(y.lines[0].text,'ko small')
  assert.equal(children.length,1)
  assert.deepEqual(speeds.map(r=>[r.lang,r.ms]),[['fr',15],['ko',15]])
})

test('只有非空白零行或低分才升档，同页缓存跨实例复用',async t=>{
  const {ocr,config,img,speeds,children,make}=await example(t)
  await models(config,['PP-OCRv6_medium_det','PP-OCRv6_medium_rec'])
  for(const [page,model] of [['low','medium'],['empty','medium'],['blank',null]]) {
    const result=await ocr.recognize(await img(page),{lang:'en'})
    assert.equal(result.lines[0]?.text??null,model ? 'en '+model : null)
  }
  assert.deepEqual(speeds.map(r=>r.model),['small','medium','small','medium','small'])
  await ocr.close()
  const next=make();t.after(()=>next.close())
  assert.equal((await next.recognize(await img('low'),{lang:'en'})).lines[0].text,'en medium')
  assert.equal(children.length,1)
})

test('未安装升档模型保留已有结果，缺基础模型说明安装方法',async t=>{
  const {ocr,config,img}=await example(t)
  const r=await ocr.recognize(await img('low'))
  assert.match(r.notes.join(' '),/medium/)
  assert.equal(r.lines[0].score,0.3)
  await rm(join(config.ocr.local.modelsDir,'official_models','PP-OCRv6_small_det_onnx'),{recursive:true})
  assert.match((await ocr.available()).reason,/批准.*install-ocr/)
})

test('崩溃只重试一次，失败后下一页仍能识别',async t=>{
  const {ocr,img,children}=await example(t)
  await assert.rejects(ocr.recognize(await img('crash')),/退出|崩溃/)
  assert.equal(children.length,2)
  assert.equal((await ocr.recognize(await img('good'))).lines[0].text,'auto small')
})

test('超时终止当前进程，下一次请求完成后闲置退出',async t=>{
  const {ocr,img,children}=await example(t,{timeoutSeconds:0.5,idleSeconds:0.1})
  await assert.rejects(ocr.recognize(await img('hang')),/超时/)
  assert.equal(children.length,1)
  await ocr.recognize(await img('good'))
  await once(children[1],'close')
  assert.equal(children.length,2)
})

test('已取消的请求不启动进程',async t=>{
  const {ocr,img,children}=await example(t)
  await assert.rejects(ocr.recognize(await img('aborted'),{signal:AbortSignal.abort()}),/abort/i)
  assert.equal(children.length,0)
})

test('安装清单拒绝多出的模型、源码包、文件缺失和任一组超预算',async()=>{
  const {validateLock}=await import('../../scripts/install-ocr.mjs')
  const lock=JSON.parse(await readFile(new URL('../../scripts/ocr-install-lock.json',import.meta.url)))
  assert.doesNotThrow(()=>validateLock(lock))
  const change=fn=>{const copy=structuredClone(lock);fn(copy);return ()=>validateLock(copy)}
  assert.throws(change(l=>l.models[0].repo='lightonai/LightOnOCR-3-4B'),/模型/)
  assert.throws(change(l=>l.wheels.line[0].filename='bad.tar.gz'),/wheel/)
  assert.throws(change(l=>l.wheels.line.pop()),/67/)
  assert.throws(change(l=>l.wheels.line[0].bytes=200_000_000),/20%/)
})

test('一页卡住时，取消排在后面的请求能立即返回',async t=>{
  const {ocr,img,children}=await example(t,{timeoutSeconds:10})
  const canceled=new AbortController(), active=new AbortController()
  const first=ocr.recognize(await img('hang'),{signal:active.signal})
  const rejected=assert.rejects(first,/abort/i)
  while (!children.length) await new Promise(resolve=>setTimeout(resolve,5))
  const queued=ocr.recognize(await img('good'),{signal:canceled.signal})
  canceled.abort()
  try {
    const outcome=await Promise.race([queued.then(()=>'resolved',()=>'canceled'),new Promise(resolve=>setTimeout(()=>resolve('still waiting'),300))])
    assert.equal(outcome,'canceled')
  } finally {active.abort(); await rejected}
})

test('重新安装前验证缓存文件的真实字节，损坏不重用，普通Git文件另算SHA-256',async t=>{
  const {verifyCachedFile}=await import('../../scripts/install-ocr.mjs')
  const dir=await mkdtemp(join(tmpdir(),'ocr-digest-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'inference.yml')
  await writeFile(path,'hello\n')
  const e={filename:'inference.yml',bytes:6,gitBlobSha1:'ce013625030ba8dba906f756967f9e9ca394464a'}
  assert.deepEqual(await verifyCachedFile(path,e),{bytes:6,sha256:'5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03'})
  await writeFile(path,'other\n')
  await assert.rejects(verifyCachedFile(path,e),/哈希/)
  await writeFile(path,'hello\nx')
  await assert.rejects(verifyCachedFile(path,e),/大小/)
})

test('grounding 门槛只接受有面积、在页面内的框',async()=>{
  const {hasGrounding}=await import('../../scripts/ocr-smoke.mjs')
  assert.equal(hasGrounding('![text](10,20,900,300)\nApril rain'),true)
  for(const text of ['April rain','![1](30,30,10,60)','![text](10,30,10,60)','![text](10,20,1200,300)']) assert.equal(hasGrounding(text),false)
})

test('Python worker 拒绝远程输入，在逐行报错后继续响应并在 stdin 关闭时退出',async()=>{
  const child=spawn('python3',['-I',new URL('../../lib/look/ocr/paddle_worker.py',import.meta.url).pathname],{stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin'}})
  let output=''
  child.stdout.on('data',chunk=>{output+=chunk})
  const closed=once(child,'close')
  child.stdin.end('not json\n'+JSON.stringify({id:'url',image:'https://example.invalid/no.png',lang:'en',model:'small'})+'\n')
  assert.equal((await closed)[0],0)
  const [bad,remote]=output.trim().split('\n').map(JSON.parse)
  assert.equal(bad.id,null)
  assert.equal(remote.id,'url')
  assert.match(remote.error,/本地 PNG/)
})
