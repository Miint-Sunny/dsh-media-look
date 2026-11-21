import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../lib/dsh-config.js'
import { MediaLens } from '../lib/service.js'
import { DownloadManager } from '../lib/download.js'
import { Cache } from '../lib/cache.js'
import { MemoryStore } from './support/memory-store.js'
import { cacheFiles } from './support/cache-files.js'
import { createIo } from '../lib/io.js'

test('全失败的识别不顺延下载视频的保留时间，成功重试才顺延',async()=>{
  let now=0
  const hour=3600000
  const config=resolveConfig({})
  const downloads=new DownloadManager({config,store:new MemoryStore(),now:()=>now,makeId:()=> 'sample',io:{withLock:async(_k,_s,fn)=>fn(),metadata:async url=>({url,title:'访谈',durationSec:10,estimatedBytes:100}),download:async()=>({path:'/owned/sample/media.mp4',sizeBytes:100,identity:{dev:1,ino:1,size:100,mtimeMs:0}}),sameFile:async()=>true,missing:async()=>false,remove:async()=>{throw Error('未到期的素材不能被删除')}}})
  const file=await downloads.download({url:'https://www.bilibili.com/video/BV123/'})
  assert.equal((await downloads.lookup(file.path)).expiresAt,24*hour)
  const io={withSource:async(path,_scope,fn)=>fn({path,localPath:'/private/a',sha256:'abc'}),withLock:async(_k,_s,fn)=>fn(),probe:async()=>({durationSec:10,hasAudio:true,hasVideo:false,audioStreams:[{index:0}],videoStreams:[]}),silence:async()=>[],withAudio:async(_p,_c,fn)=>fn('/private/audio'),export:async()=>({})}
  const cache=new Cache({store:new MemoryStore(),now:()=>now,ttlMs:1e9,maxBytes:1e6})
  const lens=new MediaLens({config,io,cache,downloads})
  const off=lens.registerAsr({id:'moss',location:'local',transcribe:async()=>{throw Error('模型尚未安装')}})
  now=2*hour
  const failed=await lens.transcribe({path:file.path})
  assert.equal(failed.manifest.transcript.chunks[0].status,'failed')
  assert.equal((await downloads.lookup(file.path)).expiresAt,24*hour)
  now=13*hour
  await downloads.cleanup()
  off()
  lens.registerAsr({id:'moss',location:'local',transcribe:async()=>({timing:'model',segments:[{start:0,end:9,text:'成功识别'}]})})
  await lens.transcribe({path:file.path})
  assert.equal((await downloads.lookup(file.path)).expiresAt,now+24*hour)
})

test('导出越过容量上限时不会回收其他活动媒体的图片',async t=>{
  const files=await cacheFiles(t)
  await files.write('media/b/image.jpg','x'.repeat(700000))
  const io=createIo(resolveConfig({cache:{dir:files.root,maxGB:0.001}}),{env:{},protectedMedia:()=>['b'],lock:async(_key,_signal,work)=>work()})
  await assert.rejects(io.export('a',{json:'x'.repeat(250000),markdown:'x'.repeat(250000),srt:'x'.repeat(250000)}),/容量|占用/)
  assert.equal(await files.exists('media/b/image.jpg'),true)
})

test('回收先尝试跨进程媒体锁，忙碌时保留，空闲时释放容量',async t=>{
  const files=await cacheFiles(t);await files.write('media/b/image.jpg','x'.repeat(700000),Date.now()-1000)
  let busy=true;const locks=[]
  const io=createIo(resolveConfig({cache:{dir:files.root,maxGB:0.001,pruneIntervalSeconds:0}}),{env:{},lock:async(key,_signal,work)=>{locks.push(key);if(key==='b'&&busy)throw Object.assign(Error('等待超时'),{code:'MEDIA_LOCK_BUSY'});return work()}})
  const data={json:'x'.repeat(250000),markdown:'x'.repeat(250000),srt:'x'.repeat(250000)}
  await assert.rejects(io.export('a',data),/容量/)
  assert.equal(await files.exists('media/b/image.jpg'),true)
  assert.ok(locks.includes('b'))
  busy=false
  await io.export('a',data)
  assert.equal(await files.exists('media/b/image.jpg'),false)
})
