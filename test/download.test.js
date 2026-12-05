import test from 'node:test'
import assert from 'node:assert/strict'
import { DownloadManager, normalizeDownloadUrl, chooseDownloadHeight } from '../lib/download.js'
import { MemoryStore } from './support/memory-store.js'

function setup() {
  let now = 0, serial = 0
  const removed = [], store = new MemoryStore()
  const config = { offlineOnly: false, download: { allowedHosts: ['www.bilibili.com','bilibili.com','b23.tv'], speechHeight: 480, visualHeight: 720, retentionHours: 24, maxFileMB: 100, maxTotalGB: 1, maxDurationMinutes: 120, maxAudioMinutes: 600, timeoutSeconds: 600 } }
  const io = {
    metadata: async url => ({ url, title: '人物访谈', durationSec: 600, estimatedBytes: 10_000_000 }),
    download: async (record, height, _signal, { audio = false } = {}) => ({ path: `/owned/${record.id}/media.${audio ? 'm4a' : 'mp4'}`, sizeBytes: 10_000_000, identity: { ino: serial, dev: 1, size: 10_000_000, mtimeMs: 0 }, height }),
    withLock: async (_key,_signal,fn) => fn(),
    remove: async record => { removed.push(record.path) },
    removeIncomplete: async () => {},
    sameFile: async () => true,
    missing: async () => false,
    cookieSource: async () => ({ kind: 'none' }),
  }
  const manager = new DownloadManager({ config, io, store, now: () => now, makeId: () => 'item-' + ++serial })
  return { manager, io, removed, setNow: n => { now = n } }
}

test('下载地址限制为配置主机，禁止协议、用户信息和相似域名绕过', () => {
  assert.equal(normalizeDownloadUrl('https://www.bilibili.com/video/BV123/?spm_id_from=tracking',['www.bilibili.com']), 'https://www.bilibili.com/video/BV123/')
  for (const url of ['file:///etc/passwd','http://www.bilibili.com/video/BV123/','https://www.bilibili.com.evil/video/BV123/','https://secret' + '@' + 'www.bilibili.com/video/BV123/']) assert.throws(()=>normalizeDownloadUrl(url,['www.bilibili.com']))
})

test('访谈默认480p，画面演示720p，调用者可明确选择', () => {
  const config = {speechHeight:480,visualHeight:720}
  assert.equal(chooseDownloadHeight('auto',{title:'人物访谈'},config).height,480)
  assert.equal(chooseDownloadHeight('auto',{title:'猫咪地铁站通车啦'},config).height,720)
  assert.equal(chooseDownloadHeight('visual',{title:'人物访谈'},config).height,720)
})

const HOUR = 3_600_000

test('从未处理的下载也在24小时后删除；仅删除登记的视频', async () => {
  const { manager, removed, setNow } = setup()
  const result = await manager.download({url:'https://www.bilibili.com/video/BV123/'})
  assert.equal(result.height,480)
  assert.match(result.retention,/24 小时/)
  setNow(24 * HOUR - 1)
  await manager.cleanup()
  assert.deepEqual(removed,[])
  setNow(24 * HOUR)
  await manager.cleanup()
  assert.deepEqual(removed,[result.path])
  assert.equal(await manager.lookup(result.path),undefined)
})

test('完整处理后从处理时刻起顺延24小时，不会提前到期', async () => {
  const { manager, removed, setNow } = setup()
  const result = await manager.download({url:'https://www.bilibili.com/video/BV123/'})
  setNow(10 * HOUR)
  await manager.markViewed(result.path)
  setNow(34 * HOUR - 1)
  await manager.cleanup()
  assert.deepEqual(removed,[])
  setNow(34 * HOUR)
  await manager.cleanup()
  assert.deepEqual(removed,[result.path])
})

test('文件已经不在的登记在清理时去掉，不再占下载额度', async () => {
  const { manager, io, removed } = setup()
  manager.config.download.maxTotalGB = 0.105
  const first = await manager.download({url:'https://www.bilibili.com/video/BV123/'})
  await assert.rejects(manager.download({url:'https://www.bilibili.com/video/BV456/'}),/总容量/)
  io.missing = async record => record.path === first.path
  const cleanup = await manager.cleanup()
  assert.deepEqual(cleanup.removedUrls,['https://www.bilibili.com/video/BV123/'])
  assert.deepEqual(removed,[])
  assert.equal(await manager.lookup(first.path),undefined)
  io.missing = async () => false
  await manager.download({url:'https://www.bilibili.com/video/BV456/'})
})

test('活动视频和被用户替换的文件不被清理；未知本地文件不会登记', async () => {
  const { manager, io, removed, setNow } = setup()
  const result = await manager.download({url:'https://www.bilibili.com/video/BV123/'})
  await manager.markViewed(result.path)
  setNow(25 * HOUR)
  io.sameFile = async () => false
  const cleanup = await manager.cleanup()
  assert.deepEqual(removed,[])
  assert.match(cleanup.warnings.join(''),/变化/)
  await manager.markViewed('/user/original.mp4')
  assert.equal(await manager.lookup('/user/original.mp4'),undefined)
})

test('下载 dryRun 只查计划；offlineOnly 和超过容量时不下载', async () => {
  const { manager, io } = setup(); let downloads = 0
  io.download = async () => { downloads++; throw Error('不应执行') }
  const preview = await manager.download({url:'https://www.bilibili.com/video/BV123/',dryRun:true})
  assert.equal(preview.plan.height,480)
  assert.deepEqual(preview.cookie,{ kind: 'none' })
  assert.equal(downloads,0)
  io.metadata = async url => ({url,title:'太大',durationSec:600,estimatedBytes:200_000_000})
  await assert.rejects(manager.download({url:'https://www.bilibili.com/video/BV123/'}),/大小/)
  manager.config.offlineOnly = true
  await assert.rejects(manager.download({url:'https://www.bilibili.com/video/BV123/'}),/offlineOnly/)
  assert.equal(downloads,0)
})

test('正在使用的视频跳过清理，释放后才删除', async () => {
  const { manager, removed, setNow } = setup()
  const result=await manager.download({url:'https://www.bilibili.com/video/BV123/'})
  await manager.markViewed(result.path)
  const record=await manager.lookup(result.path)
  setNow(25 * HOUR)
  await manager.use(record,undefined,async()=>{await manager.cleanup();assert.deepEqual(removed,[])})
  await manager.cleanup()
  assert.deepEqual(removed,[result.path])
})

test('超过下载时长和大小上限时写明数值、配置项和下一步，仅探测也一样', async () => {
  const { manager, io } = setup()
  const url = 'https://www.bilibili.com/video/BV123/'
  io.metadata = async link => ({ url: link, title: '三小时访谈', durationSec: 3 * 3600 + 17 * 60 + 30, estimatedBytes: 10_000_000 })
  await assert.rejects(manager.download({ url, dryRun: true }), { message: "视频时长 3:17:30，超过下载时长上限 120 分钟（配置项 download.maxDurationMinutes）；调高上限后重试；仅需语音内容时，调用 look_fetch 并设置 focus='audio'，只下载音频（上限 600 分钟）" })
  io.metadata = async link => ({ url: link, title: '画面演示', durationSec: 600, estimatedBytes: 200_000_000 })
  await assert.rejects(manager.download({ url, focus: 'visual' }), { message: "视频预计 200 MB，超过下载大小上限 100 MB（配置项 download.maxFileMB）；调高上限后重试；或调用 look_fetch 并设置 focus='speech'，下载 480p 版本" })
  await assert.rejects(manager.download({ url, focus: 'speech' }), { message: '视频预计 200 MB，超过下载大小上限 100 MB（配置项 download.maxFileMB）；调高上限后重试' })
})

test('只下载音频：时长上限另算，没有估算时按 128 kbps 估大小；登记和结果都标明是音频', async () => {
  assert.deepEqual(chooseDownloadHeight('audio', { title: '人物访谈' }, { speechHeight: 480, visualHeight: 720 }), { height: null, audio: true, reason: '调用者明确选择只下载音频' })
  const { manager, io } = setup()
  manager.config.download.maxFileMB = 512
  const url = 'https://www.bilibili.com/video/BV123/'
  const long = 3 * 3600 + 17 * 60 + 30
  io.metadata = async link => ({ url: link, title: '三小时访谈', durationSec: long, estimatedBytes: 900_000_000 })
  const preview = await manager.download({ url, focus: 'audio', dryRun: true })
  assert.deepEqual([preview.plan.audio, preview.plan.height, preview.plan.estimatedBytes], [true, null, long * 16000])
  const calls = []
  const download = io.download
  io.download = async (...args) => { calls.push(args); return download(...args) }
  const saved = await manager.download({ url, focus: 'audio' })
  assert.deepEqual(calls[0][3], { audio: true })
  assert.equal(saved.audio, true)
  assert.match(saved.path, /media\.m4a$/)
  assert.match(saved.retention, /^下载的音频保留 24 小时/)
  assert.equal((await manager.lookupUrl(url)).audio, true)
  io.metadata = async link => ({ url: link, title: '十一小时', durationSec: 11 * 3600, estimates: { audio: 50_000_000 } })
  await assert.rejects(manager.download({ url: 'https://www.bilibili.com/video/BV456/', focus: 'audio', dryRun: true }), { message: '视频时长 11:00:00，超过音频下载时长上限 600 分钟（配置项 download.maxAudioMinutes）；调高上限后重试' })
  // 超过视频上限、也超过音频上限时，报错不再提只下载音频。
  await assert.rejects(manager.download({ url: 'https://www.bilibili.com/video/BV456/', dryRun: true }), { message: '视频时长 11:00:00，超过下载时长上限 120 分钟（配置项 download.maxDurationMinutes）；调高上限后重试' })
})
