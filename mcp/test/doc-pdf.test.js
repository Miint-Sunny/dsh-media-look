import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { cacheKey } from '../../lib/cache.js'
import { createPdf } from '../../lib/look/doc/pdf.js'

const config = { doc:{ maxPages:20, renderDpi:72 }, look:{ image:{maxInputPixels:2000000} }, process:{timeoutSeconds:120,killGraceMs:250,maxOutputMB:2} }
test('PDFKit 读中英文与书签，空文字页单独标记，并按 DPI 生成白底页图', {skip:process.platform!=='darwin'}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'look-test-pdf-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const txt=join(dir,'source.txt'), source=join(dir,'文字.pdf'), png=join(dir,'scan.png'), file=join(dir,'mixed.pdf'), encrypted=join(dir,'locked.pdf'), restricted=join(dir,'owner-only.pdf')
  await writeFile(txt,'文字标记 alpine 45\n')
  await writeFile(source, execFileSync('/usr/sbin/cupsfilter',[txt],{stdio:['ignore','pipe','pipe']}))
  await sharp(Buffer.from('<svg width="150" height="90"><text x="12" y="40">SCAN 9876</text><rect x="20" y="55" width="42" height="14" fill="red"/></svg>')).png().toFile(png)
  execFileSync('/usr/bin/osascript',['-l','JavaScript',fileURLToPath(new URL('./fixtures/doc/pdf-fixture.jxa.js',import.meta.url)),source,png,file,encrypted,restricted])
  const pdf=createPdf({config,tmpDir:dir})
  const doc=await pdf.open(file)
  assert.equal(doc.meta.pages,2); assert.deepEqual(doc.meta.needsOcr,[2]); assert.match(doc.parts[0].text,/alpine 45/); assert.match(doc.parts[0].text,/文字标记/); assert.equal(doc.parts[1].text,'')
  assert.deepEqual(doc.outline,[{anchor:'p2',label:'扫描附录',level:1}])
  const rendered=await pdf.renderPage(file,2)
  const {data,info}=await sharp(rendered).removeAlpha().raw().toBuffer({resolveWithObject:true})
  assert.deepEqual([info.width,info.height],doc.meta.sizes[1])
  assert.equal(info.channels,3)
  for(const offset of [0,(info.width-1)*3,(info.height-1)*info.width*3,data.length-3]) assert.deepEqual([...data.subarray(offset,offset+3)],[255,255,255])
  assert.ok(data.some(n=>n<100))
  await assert.rejects(pdf.open(encrypted),{code:'encrypted'})
  await assert.rejects(pdf.open(restricted),error=>error.code==='encrypted' && /复制|提取/.test(error.message))
  const identity='a'.repeat(64), old=cacheKey(identity,'pdf-text-v1',{maxPages:config.doc.maxPages})
  const store={get:async key=>key===old ? {parts:[{text:'旧缓存'}]} : undefined}
  const fresh=createPdf({config,tmpDir:dir,store})
  await assert.rejects(fresh.open({realPath:restricted,identity}),{code:'encrypted'})
  await assert.rejects(pdf.renderPage(restricted,1),{code:'encrypted'})

  await assert.rejects(pdf.renderPage(file,3),{code:'bad_anchor'})
  const limited=await createPdf({config:{...config,doc:{...config.doc,maxPages:1}},tmpDir:dir}).open(file)
  assert.equal(limited.parts.length,1); assert.equal(limited.meta.pages,2); assert.match(limited.warnings.join(' '),/1/)
})

test('不可用文字层不进入正文；公式页只标出、正文照留，代码、表格和希腊文不算公式；缓存随文件变化失效', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'look-pdf-text-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'test.pdf'); await writeFile(file,'a')
  let available=true
  const run=async(cmd,args)=>{
    if(!available) throw Error('cache missed')
    const info={pages:3,outline:[],sizes:[[10,10],[10,10],[10,10]]}
    const text={pages:[{page:1,text:'\uFFFD\uE000a'},{page:2,text:'Explanation\n∫α² + ∑β → ∞'},{page:3,text:code}]}
    const result=args[3]==='inspect'?{info,text}:args[3]==='info'?info:text
    return {stdout:JSON.stringify(result)}
  }
  const code='if (a <= b && c >= d) x = y + 1;\n| Name | Qty | Price |\nΗ γλώσσα είναι ελληνική, −40 ~ +85 °C ±0.5'
  const pdf=createPdf({config,tmpDir:dir,run})
  const first=await pdf.open(file)
  assert.deepEqual(first.meta.needsOcr,[1]); assert.equal(first.parts[0].text,'')
  assert.deepEqual(first.meta.mathPages,[2]); assert.match(first.warnings.join(''),/公式/); assert.match(first.parts[1].text,/Explanation\n∫α² \+ ∑β/); assert.equal(first.parts[2].text,code)
  available=false
  assert.deepEqual(await pdf.open(file),first)
  await writeFile(file,'changed'); await assert.rejects(pdf.open(file),/cache missed/)
})

test('带内容哈希的 PDF 把文字层和目录存进持久缓存，换一个读取器也不重读', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'look-pdf-store-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'input.pdf'); await writeFile(path,'a')
  const saved=new Map(), store={get:async k=>saved.get(k),put:async(k,v)=>{saved.set(k,v)}}
  let calls=0
  const run=async(cmd,args)=>{
    calls++
    const info={pages:1,outline:[],sizes:[[10,10]]}, text={pages:[{page:1,text:'cached text'}]}
    return {stdout:JSON.stringify(args[3]==='inspect'?{info,text}:args[3]==='info'?info:text)}
  }
  const file={realPath:path,identity:'f'.repeat(64)}
  const first=await createPdf({config,tmpDir:dir,run,store}).open(file)
  assert.equal(calls,1); assert.equal(saved.size,1)
  const again=await createPdf({config,tmpDir:dir,run,store}).open({...file})
  assert.equal(calls,1); assert.deepEqual(again,first)
  await createPdf({config,tmpDir:dir,run,store}).open({...file,identity:'e'.repeat(64)}); assert.equal(calls,2)
})

test('PDF 合并输出超限时分别按原上限读取，取消和禁止提取不重试', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'look-pdf-limit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'large.pdf')
  await writeFile(path, 'fixture')
  const info = { pages: 1, sizes: [[10, 10]], outline: [], title: 'x'.repeat(60000) }
  const text = { pages: [{ page: 1, text: 'y'.repeat(960000) }] }
  const options = { ...config, process: { ...config.process, maxOutputMB: 1 } }
  const read = async (run, signal) => createPdf({ config: options, tmpDir: dir, run, platform: 'darwin' }).open(path, { signal })
  const limit = () => Object.assign(Error('超过上限'), { interruption: 'output_limit' })
  const doc = await read(async (_, args, { maxBytes }) => {
    assert.equal(maxBytes, 1000000)
    const stdout = JSON.stringify({ inspect: { info, text }, info, text }[args[3]])
    if (Buffer.byteLength(stdout) > maxBytes) throw limit()
    return { stdout }
  })
  assert.equal(doc.parts[0].text.length, 960000)
  const ctrl = new AbortController()
  await assert.rejects(read(async (_, args) => {
    assert.equal(args[3], 'inspect')
    ctrl.abort()
    throw limit()
  }, ctrl.signal), { name: 'AbortError' })
  await assert.rejects(read(async (_, args) => {
    assert.equal(args[3], 'inspect')
    return { stdout: JSON.stringify({ error: 'encrypted', message: '禁止提取' }) }
  }), { code: 'encrypted' })
})
