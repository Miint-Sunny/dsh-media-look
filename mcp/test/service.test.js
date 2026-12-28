import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createPathGuard } from '../../lib/look/paths.js'
import { createLookService } from '../../lib/look/service.js'
import { LookError } from '../../lib/look/errors.js'

async function setup({ waitSeconds = 40, testDelayMs = 0, av = fakeAv(), web = fakeWeb(), docs = fakeDocs(), run = async () => { throw Error('sips not expected') }, probe, settings = {} } = {}) {
  const dir = await realpath(await tempDir('media-look-service-'))
  const config = createConfig(Schema).resolveConfig({ deniedPaths: [], ...settings })
  const guard = createPathGuard({ allowedRoots: [dir], deniedPaths: [], cwd: dir, home: dir, configFile: join(dir, 'config.json') })
  const jobs = createJobs({ keepMs: 60000 })
  const service = createLookService({ config, guard, sharp, run, probe, jobs, tmpDir: dir, waitMs: waitSeconds * 1000, testDelayMs, av, web, docs, guardWrite: target => guard.resolveWritable(target) })
  const png = (width, height) => sharp({ create: { width, height, channels: 3, background: '#88aacc' } }).png().toBuffer()
  return { dir, service, png, av, jobs }
}

function fakeDocs() {
  const result = title => ({kind:'doc',title,material:[],lines:[],images:[],next:[]})
  return {look: async file=>result('文档 '+file.realPath), imageFind:async (_file,query)=>result('图片查找 '+query)}
}

/** 假的音视频层：记下调用，返回最小的结果。 */
function fakeAv() {
  const calls = []
  const result = name => ({ kind: 'media', title: `【${name}】`, lines: [], material: [], images: [], next: [] })
  return {
    calls,
    look: async (file, args) => { calls.push(['look', file, args]); return result('look') },
    zoom: async (file, anchor, args) => { calls.push(['zoom', file, anchor, args]); return result('zoom') },
    find: async (file, query, args) => { calls.push(['find', file, query, args]); return result('find') },
    planDownload: async (url, args) => { calls.push(['planDownload', url, args]); return { ...result('plan'), kind: 'probe' } },
    fetch: async (url, args) => { calls.push(['fetch', url, args]); return { ...result('fetch'), lines: ['下载好了'], material: ['标题：x'], file: { realPath: '/cache/dl.mp4', size: 3 } } },
  }
}

function fakeWeb() {
  const result = value => ({ kind: 'web', title: value, lines: [], material: [], images: [], next: [] })
  return { look: async url => result(`网页 ${url}`), zoom: async (_url, anchor) => result(`小节 ${anchor.path.join('.')}`), find: async (_url, query) => result(`找到 ${query}`), fetch: async (_url, args) => result(`保存 ${await args.guardWrite(args.saveTo)}`) }
}

test('普通网址分派给网页的四个操作，保存位置经过调用方检查', async () => {
  const { service } = await setup()
  const target = 'https://example.com/article'
  assert.equal((await service.look({ target })).title, `网页 ${target}`)
  assert.equal((await service.zoom({ target, at: 'sec2.1' })).title, '小节 2.1')
  assert.equal((await service.find({ target, query: '延期' })).title, '找到 延期')
  assert.equal((await service.fetch({ target, saveTo: '/tmp/a.md' }, { guardWrite: async path => path.endsWith('.checked') ? path : `${path}.checked` })).title, '保存 /tmp/a.md.checked')
})

test('网页后台进度写明正在用无头 Chrome', async () => {
  let finish
  const keepAlive = setInterval(() => {}, 1000)
  const web = { look: async (_url, _args, scope) => { scope.progress({ stage: 'web', rung: 'chrome' }); await new Promise(resolve => { finish = resolve }); return { kind: 'web', title: '文章', lines: [], images: [], next: [] } } }
  const { service } = await setup({ waitSeconds: 0.01, web })
  try { const value = await service.look({ target: 'https://example.com/a' }); assert.equal(value.kind, 'pending'); assert.match(value.lines.join(''), /无头 Chrome/) }
  finally { finish?.(); clearInterval(keepAlive) }
})

test('网页完成结果交回网页缓存决定时效，不被任务表多保留十分钟', async () => {
  let version = 0
  const web = { look: async () => ({kind:'web',title:`版本 ${++version}`,lines:[],images:[],next:[]}) }
  const {service} = await setup({web})
  assert.equal((await service.look({target:'https://example.com/a'})).title,'版本 1')
  assert.equal((await service.look({target:'https://example.com/a'})).title,'版本 2')
})

test('并发会话的相对导出位置各自授权，规范目标不同就分别保存', async () => {
  let release; const gate=new Promise(resolve=>{release=resolve}), guards=[]
  const web={ fetch:async (_url,args)=>{await gate; const path=await args.guardWrite(args.saveTo);return {kind:'web',title:path,lines:[],images:[],next:[]}} }
  const {service}=await setup({web})
  const context=name=>({guardWrite:async path=>{guards.push(name);return `/exports/${name}/${path.split('/').at(-1)}`}})
  const a=service.fetch({target:'https://example.com/a.pdf',saveTo:'out.pdf'},context('A'))
  const b=service.fetch({target:'https://example.com/a.pdf',saveTo:'out.pdf'},context('B'))
  await new Promise(setImmediate); release()
  assert.deepEqual((await Promise.all([a,b])).map(r=>r.title),['/exports/A/out.pdf','/exports/B/out.pdf'])
  assert.ok(guards.includes('A') && guards.includes('B'))
})

test('同一会话接续同一后台任务，不同会话保持独立取消作用域', async () => {
  let release;const gate=new Promise(resolve=>{release=resolve}),signals=[]
  const web={ look:async (_url,_args,scope)=>{signals.push(scope.signal);await gate;return {kind:'web',title:'文章',lines:[],images:[],next:[]}} }
  const {service}=await setup({web}), a=new AbortController(),b=new AbortController()
  const ca={scope:{agent:{},cwd:'/A',signal:a.signal}}, cb={scope:{agent:{},cwd:'/B',signal:b.signal}}
  const calls=[service.look({target:'https://example.com/a'},ca),service.look({target:'https://example.com/a'},ca),service.look({target:'https://example.com/a'},cb)]
  await new Promise(setImmediate)
  a.abort()
  assert.equal(signals.length,2)
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false])
  release()
  assert.deepEqual((await Promise.all(calls)).map(result => result.kind), ['error','error','web'])
})

test('视频交给音视频层，PDF 交给文档层', async () => {
  const { dir, service, av } = await setup()
  await writeFile(join(dir, 'clip.mp4'), 'x')
  await writeFile(join(dir, 'doc.pdf'), 'x')
  const video = await service.look({ target: 'clip.mp4', about: '延期' })
  assert.equal(video.title, '【look】')
  assert.equal(av.calls[0][1].realPath, join(dir, 'clip.mp4'))
  assert.equal(av.calls[0][2].about, '延期')
  assert.equal((await service.look({ target: 'doc.pdf' })).title,'文档 '+join(dir,'doc.pdf'))
})

test('允许下载的视频网站链接先下载再看，试探只看计划', async () => {
  const { service, av } = await setup()
  const url = 'https://www.bilibili.com/video/BV1AbCdEf123'
  const result = await service.look({ target: url })
  assert.deepEqual(av.calls.map(call => call[0]), ['fetch', 'look'])
  assert.equal(av.calls[1][1].realPath, '/cache/dl.mp4')
  assert.ok(result.lines.includes('下载好了'))
  await service.look({ target: url, dryRun: true })
  assert.equal(av.calls.at(-1)[0], 'planDownload')
})

test('视频按时间放大、图片查找走文字识别', async () => {
  const { dir, service, av, png } = await setup()
  await writeFile(join(dir, 'clip.mp4'), 'x')
  await writeFile(join(dir, 'a.png'), await png(80, 60))
  await service.zoom({ target: 'clip.mp4', at: '1:00-1:10' })
  assert.deepEqual(av.calls.at(-1)[2], { kind: 'time', start: 60, end: 70 })
  const find = await service.find({ target: 'a.png', query: '标题' })
  assert.equal(find.title, '图片查找 标题')
  assert.equal((await service.fetch({ target: 'a.png' })).code, 'not_yet')
  const imageTime = await service.zoom({ target: 'a.png', at: '1:00' })
  assert.equal(imageTime.code, 'bad_anchor')
})

test('进行中时写明到了哪一步', async () => {
  const slowAv = { ...fakeAv(), look: async (_file, _args, scope) => { scope.progress({ stage: 'transcribe', done: 2, total: 5 }); await sleep(300); return { kind: 'media', title: 't', lines: [], material: [], images: [], next: [] } } }
  const { dir, service } = await setup({ waitSeconds: 0.05, av: slowAv })
  await writeFile(join(dir, 'clip.mp4'), 'x')
  const first = await service.look({ target: 'clip.mp4' })
  assert.equal(first.kind, 'pending')
  assert.match(first.lines.join('\n'), /转写 2\/5 段/)
})

test('dryRun 只给尺寸不给图', async () => {
  const { dir, service, png } = await setup()
  await writeFile(join(dir, 'a.png'), await png(800, 600))
  const result = await service.look({ target: 'a.png', dryRun: true })
  assert.equal(result.kind, 'probe')
  assert.equal(result.images.length, 0)
  assert.match(result.title, /800×600/)
})

test('看图返回图片和下一步的照抄写法', async () => {
  const { dir, service, png } = await setup()
  await writeFile(join(dir, 'a.png'), await png(800, 600))
  const result = await service.look({ target: 'a.png' })
  assert.equal(result.kind, 'image')
  assert.equal(result.images.length, 1)
  assert.ok(result.next.some(step => step.includes('look_zoom(') && step.includes('@')))
  assert.ok(result.material.some(line => line.includes('a.png')))
})

test('超过等待时间先返回进行中，再调一次拿到结果', async () => {
  const { dir, service, png, jobs } = await setup({ waitSeconds: 0.05, testDelayMs: 200 })
  await writeFile(join(dir, 'a.png'), await png(80, 60))
  const first = await service.look({ target: 'a.png' })
  assert.equal(first.kind, 'pending')
  assert.match(first.lines.join('\n'), /再次调用/)
  const deadline = Date.now() + 20000
  while (jobs.busy()) { assert.ok(Date.now() < deadline, '后台任务应已做完'); await sleep(5) }
  const second = await service.look({ target: 'a.png' })
  assert.equal(second.kind, 'image')
})

test('文件改过就重新导出', async () => {
  const { dir, service, png } = await setup()
  const file = join(dir, 'a.png')
  await writeFile(file, await png(80, 60))
  assert.match((await service.look({ target: 'a.png' })).title, /80×60/)
  await writeFile(file, await png(120, 90))
  const later = new Date(Date.now() + 5000)
  await utimes(file, later, later)
  assert.match((await service.look({ target: 'a.png' })).title, /120×90/)
})

test('坏的位置写法和图片用不上的位置都报错', async () => {
  const { dir, service, png } = await setup()
  await writeFile(join(dir, 'a.png'), await png(80, 60))
  const bad = await service.zoom({ target: 'a.png', at: '@2,0,1,1' })
  assert.equal(bad.kind, 'error')
  assert.equal(bad.code, 'bad_anchor')
  assert.equal((await service.zoom({ target: 'a.png', at: 'p3' })).code, 'bad_anchor')
})

test('放大返回一张原始清晰度的图', async () => {
  const { dir, service, png } = await setup()
  await writeFile(join(dir, 'a.png'), await png(800, 600))
  const result = await service.zoom({ target: 'a.png', at: '@0.5,0.5,0.5,0.5' })
  assert.equal(result.kind, 'image')
  assert.equal(result.detail, 'original')
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].anchor, '@0.5,0.5,0.5,0.5')
})

test('不在允许目录里的文件报错并说明怎么放开', async () => {
  const { service } = await setup()
  const result = await service.look({ target: '/etc/hosts' })
  assert.equal(result.code, 'outside_roots')
  assert.match(result.lines.join('\n'), /allowedRoots/)
})

test('模型先拿原图，显式辅助的图片和文档调用分别传递模式', async () => {
  const calls = []
  const capture = (...args) => {
    calls.push(args.at(-2).assist)
    return {kind:'doc',title:'辅助',lines:[],images:[],next:[]}
  }
  const {service,dir,png} = await setup({docs:{look:capture,zoom:capture}})
  await writeFile(join(dir,'sheet.png'), await png(200,180))
  await writeFile(join(dir,'sheet.pdf'),'pdf')
  const original = await service.look({target:'sheet.png',about:'帮我读公式'})
  assert.equal(original.images.length,1)
  assert.deepEqual(calls,[])
  for (const target of ['sheet.png','sheet.pdf']) {
    await service.look({target,assist:'layout'})
    await service.zoom({target,at:target.endsWith('.png')?'@0,0,1,1':'p1',assist:'ocr'})
  }
  await service.zoom({target:'sheet.png', at:'img1'})
  assert.deepEqual(calls,['layout','ocr','layout','ocr',undefined])
})

test('普通图片的概览及放大会拒绝指向禁止目录的硬链接，也会重新检查已缓存的图片',async t=>{
  const {dir,service,png}=await setup(), barred=await mkdtemp(join(tmpdir(),'look-denied-'))
  t.after(()=>Promise.all([rm(dir,{recursive:true,force:true}),rm(barred,{recursive:true,force:true})]))
  const guard=createPathGuard({allowedRoots:[dir],deniedPaths:[barred],cwd:dir,home:dir,configFile:'fixture'})
  const target=join(dir,'sample.png'), denied=join(barred,'private.png')
  await writeFile(target,await png(60,40))
  const calls=[()=>service.look({target},{guard}),()=>service.zoom({target,at:'@0,0,1,1'},{guard})]
  for(const call of calls) assert.equal((await call()).kind,'image')
  await link(target,denied)
  for(const call of calls) {const result=await call();assert.equal(result.code,'denied');assert.deepEqual(result.images,[])}
  await rm(target);await link(denied,join(dir,'alias.zimage'))
  assert.equal((await service.look({target:'alias.zimage'},{guard})).code,'denied')
})

test('普通 look 和 zoom 的格式转换只读私有副本，对外保留原文件名',async t=>{
  let original,fixture,reads=0
  const {dir,service,png}=await setup({run:async(cmd,args)=>{
    assert.equal(cmd,'/usr/bin/sips')
    const source=args[args.indexOf('png')+1];assert.notEqual(source,original)
    assert.equal(await readFile(source,'utf8'),'synthetic-format')
    reads++;await writeFile(args.at(-1),fixture);return {stdout:'',stderr:''}
  }})
  t.after(()=>rm(dir,{recursive:true,force:true}))
  original=join(dir,'diagram.zimage');fixture=await png(45,20);await writeFile(original,'synthetic-format')
  for(const result of [await service.look({target:original}),await service.zoom({target:original,at:'@0,0,1,1'})]){
    assert.equal(result.kind,'image',result.lines.join(' '));assert.match(result.material.join(' '),/diagram\.zimage/)
    assert.doesNotMatch(result.material.join(' '),/document-|input\.zimage/)
  }
  assert.equal((await service.look({target:original})).kind,'image')
  assert.equal(reads,2)
})

test('同路径同大小同修改时间的新图片不会命中上一文件的像素缓存',async t=>{
  const {service,dir}=await setup()
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const target=join(dir,'preview.png'),next=join(dir,'next.png')
  const images=await Promise.all(['#ff0000','#0000ff'].map(background=>sharp({create:{width:8,height:8,channels:3,background}}).png().toBuffer()))
  const size=Math.max(...images.map(b=>b.length))
  for(const [i,path] of [target,next].entries()){
    await writeFile(path,Buffer.concat([images[i],Buffer.alloc(size-images[i].length)]))
    await utimes(path,1700000000,1700000000)
  }
  const color=async()=>{const out=await service.look({target});return [...(await sharp(out.images[0].data).raw().toBuffer()).subarray(0,3)]}
  assert.deepEqual(await color(),[255,0,0])
  await rename(next,target)
  assert.deepEqual(await color(),[0,0,255])
})

test('下一步中的特殊路径可解析并再次用于真实图片放大',async()=>{
  const {runInNewContext}=await import('node:vm')
  const {dir,service,png}=await setup()
  for(const name of ["owner's chart.png",'back\\slash.png','line\nbreak.png']) {
    const target=join(dir,name)
    await writeFile(target,await png(60,40))
    const result=await service.look({target})
    const next=result.next.find(step=>step.includes('look_zoom('))
    const expression=next.slice(next.indexOf('look_zoom('),next.lastIndexOf(')')+1)
    const values={look_zoom(){}}
    runInNewContext(expression,values)
    assert.equal(values.target,target)
    const zoom=await service.zoom({target:values.target,at:values.at})
    assert.equal(zoom.kind,'image',zoom.lines.join(' '))
    assert.equal(zoom.images.length,1)
  }
})

test('m4s 等音视频扩展名交给音视频层；不认识的扩展名先用 ffprobe 判断是不是音视频', async () => {
  const probed = []
  const probe = async path => {
    probed.push(path)
    if (path.endsWith('.bin')) return { hasAudio: true, hasVideo: false, container: 'mov,mp4,m4a,3gp,3g2,mj2', durationSec: 600 }
    if (path.endsWith('.still')) return { hasAudio: false, hasVideo: true, container: 'png_pipe', durationSec: null }
    throw Error('ffprobe 未返回媒体流')
  }
  const { dir, service, av, png } = await setup({ probe })
  await writeFile(join(dir, '30280.m4s'), 'x')
  await writeFile(join(dir, 'audio.bin'), 'x')
  await writeFile(join(dir, 'picture.still'), await png(8, 8))
  assert.equal((await service.look({ target: '30280.m4s' })).title, '【look】')
  assert.equal(av.calls[0][1].realPath, join(dir, '30280.m4s'))
  assert.deepEqual(probed, [])
  assert.equal((await service.look({ target: 'audio.bin' })).title, '【look】')
  assert.equal(av.calls[1][1].realPath, join(dir, 'audio.bin'))
  // ffprobe 把单张图片也读成画面，不算音视频，照旧按图片看。
  assert.match((await service.look({ target: 'picture.still' })).title, /^【图片】8×8/)
  assert.equal(av.calls.length, 2)
  assert.deepEqual(probed, [join(dir, 'audio.bin'), join(dir, 'picture.still')])
})

test('超过图片上限时只有图片提图片上限，不认识类型的大文件说明无法识别', async () => {
  const { dir, service } = await setup({ probe: async () => { throw Error('ffprobe 未返回媒体流') }, settings: { look: { image: { maxInputMB: 1 } } } })
  const bytes = Buffer.alloc(2 * 1024 * 1024)
  await writeFile(join(dir, 'huge.png'), bytes)
  await writeFile(join(dir, 'blob.dat'), bytes)
  const image = await service.look({ target: 'huge.png' })
  assert.equal(image.code, 'too_large')
  assert.equal(image.lines[0], '图片大小为 2.0 MB，超过上限 1 MB（配置项 look.image.maxInputMB）')
  const blob = await service.look({ target: 'blob.dat' })
  assert.equal(blob.code, 'unsupported')
  assert.equal(blob.lines[0], '无法识别 blob.dat 的类型（2.0 MB）：扩展名不是已知的图片、文档或音视频，ffprobe 未检测到音频或视频流')
})

for (const viaFolder of [false, true]) {
  test('未知后缀探测保留取消原因' + (viaFolder ? '（目录条目）' : '（直接打开）'), async () => {
    const controller = new AbortController()
    const reason = new Error('已取消探测')
    const { dir, service } = await setup({ probe: async (_file, { signal }) => {
      controller.abort(reason)
      assert.equal(signal.reason, reason)
      signal.throwIfAborted()
      throw Error('未检测到音频流')
    } })
    await writeFile(join(dir, 'record.bin'), 'unknown')
    const context = { scope: { signal: controller.signal } }
    const result = viaFolder ? service.zoom({ target: dir, at: 'item1' }, context) : service.look({ target: 'record.bin' }, context)
    const stopped = await result
    assert.equal(stopped.code, 'cancelled')
    assert.equal(stopped.lines[0], reason.message)
  })
}

test('音视频与探测识别出的文件等长同时间替换后使用新内容', async () => {
  const read = async file => ({ kind: 'media', title: await readFile(file.realPath, 'utf8'), images: [], lines: [], next: [] })
  const { dir, service } = await setup({ av: { look: read, zoom: read, find: read }, probe: async () => ({ hasAudio: true }) })
  for (const target of ['audio.wav', 'clip.bin']) {
    for (const value of ['one', 'two']) {
      const tmp = join(dir, 'new')
      await writeFile(tmp, value)
      await utimes(tmp, 1000, 1000)
      await rename(tmp, join(dir, target))
      for (const result of [await service.look({ target }), await service.zoom({ target, at: '0:00' }), await service.find({ target, query: 'q' })]) {
        assert.equal(result.title, value)
      }
    }
  }
})

test('音视频任务已领取后重新查看、放大和查找会读取最新稿件', async () => {
  let text = '转写失败'
  const current = async () => ({ kind: 'media', title: text, lines: [], images: [], next: [] })
  const { service, dir } = await setup({ av: { look: current, zoom: current, find: current } })
  await writeFile(join(dir, 'a.wav'), 'fixture')
  for (text of ['转写失败', '已补齐']) {
    const args = { target: 'a.wav', at: '0:00', query: '结尾' }
    for (const action of ['look', 'zoom', 'find']) assert.equal((await service[action](args)).title, text)
  }
})

for (const cancelled of [0, 1]) test('同一任务只取消第 ' + (cancelled + 1) + ' 个等待者', async () => {
  const controllers = [new AbortController(), new AbortController()]
  const started = Promise.withResolvers(), ready = Promise.withResolvers()
  let runs = 0
  const { service } = await setup({ web: { look: async (_, _args, scope) => {
    runs++
    started.resolve()
    await ready.promise
    scope.signal.throwIfAborted()
    return { kind: 'web', title: 'ok', lines: [], next: [], images: [] }
  } } })
  const calls = controllers.map(c => service.look({ target: 'https://example.com/a' }, { scope: { signal: c.signal } }))
  await started.promise
  controllers[cancelled].abort()
  ready.resolve()
  const results = await Promise.all(calls)
  assert.equal(results[cancelled].code, 'cancelled')
  assert.equal(results[1 - cancelled].title, 'ok')
  assert.equal(runs, 1)
})

test('显示坐标相同但实际像素不同的相邻裁剪不复用图片', async () => {
  const { service, dir } = await setup()
  const data = Buffer.alloc(10000 * 10 * 3)
  for (let y = 0; y < 10; y++) data.fill(255, (y * 10000 + 1001) * 3, (y * 10000 + 1004) * 3)
  await sharp(data, { raw: { width: 10000, height: 10, channels: 3 } }).png().toFile(join(dir, 'wide.png'))
  const crop = async x => (await service.zoom({ target: 'wide.png', at: '@' + x + ',0,.01,1' })).images[0].data
  const first = await crop('0.1001'), second = await crop('0.1004')
  assert.notDeepEqual(first, second)
  assert.equal((await sharp(second).stats()).channels[0].max, 0)
})

for (const entry of ['目录项', '直接路径']) test('音频快照逐字使用带空格的文件名：' + entry, { skip: process.platform === 'win32' }, async () => {
  const { createIo } = await import('../../lib/io.js')
  const inspect = async file => io.withSource(file.realPath, { allowedRoots: [parent] }, async source => ({
    kind: 'media', title: await readFile(source.localPath, 'utf8'), lines: [], images: [], next: [],
  }))
  const { dir, service } = await setup({ av: { look: inspect, find: inspect, zoom: inspect }, probe: async () => ({ hasAudio: true }) })
  const parent = join(dir, 'pair')
  await mkdir(parent)
  const io = createIo(createConfig(Schema).resolveConfig({ cache: { dir: join(dir, 'cache') }, deniedPaths: [] }))
  await io.initialize()
  const target = join(parent, 'f.wav ')
  await writeFile(join(parent, 'f.wav'), 'first')
  await writeFile(target, 'second')
  if (entry === '目录项') {
    const listing = await service.look({ target: parent })
    assert.match(listing.material.join('\n'), /item2｜f\.wav /)
    assert.equal((await service.zoom({ target: parent, at: 'item2' })).title, 'second')
  } else {
    assert.equal((await service.look({ target })).title, 'second')
    assert.equal((await service.zoom({ target, at: '0:00' })).title, 'second')
    assert.equal((await service.find({ target, query: 'q' })).title, 'second')
    await writeFile(join(parent, ' f.wav'), 'third')
    assert.equal((await service.look({ target: 'pair/ f.wav' })).title, 'third')
  }
})

test('needs_permission 错误的 permission 标记经服务层进入界面数据', async () => {
  const permission = Object.assign(new LookError('needs_permission', '请在“系统设置 → 隐私与安全性 → 自动化”中允许控制对应的 iWork App'), { permission: 'automation' })
  const { service } = await setup({ web: { look: async () => { throw permission } } })
  const result = await service.look({ target: 'https://example.com/a' })
  assert.equal(result.code, 'needs_permission')
  assert.equal(result.ui?.permission, 'automation')
  const plain = await setup({ web: { look: async () => { throw new LookError('needs_permission', '没有权限') } } })
  const failed = await plain.service.look({ target: 'https://example.com/a' })
  assert.equal(failed.ui?.permission, undefined)
})

for (const target of ['audio.wav', 'clip.bin']) {
  test('后台结果已完成但未领取时等长同时间换入新文件：' + target, { timeout: 60000 }, async () => {
    let release
    const read = async file => {
      const title = await readFile(file.realPath, 'utf8')
      if (title === 'one') await release.promise
      return { kind: 'media', title, images: [], lines: [], next: [] }
    }
    const { dir, service, jobs } = await setup({
      av: { look: read, zoom: read, find: read }, probe: async () => ({ hasAudio: true }), waitSeconds: 0.03,
    })
    const replace = async text => {
      const tmp = join(dir, 'new')
      await writeFile(tmp, text)
      await utimes(tmp, 1000, 1000)
      await rename(tmp, join(dir, target))
    }
    for (const method of ['look', 'zoom', 'find']) {
      const args = { target, at: '0:00', query: 'speech' }
      await replace('one')
      release = Promise.withResolvers()
      const deadline = setTimeout(release.resolve, 20000)
      try { assert.equal((await service[method](args)).kind, 'pending') }
      finally { clearTimeout(deadline); release.resolve() }
      while (jobs.busy()) await sleep(2)
      await replace('two')
      let result = await service[method](args)
      if (result.kind === 'pending') {
        while (jobs.busy()) await sleep(2)
        result = await service[method](args)
      }
      assert.equal(result.title, 'two', method)
    }
  })
}
