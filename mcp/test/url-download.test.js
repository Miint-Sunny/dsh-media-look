import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { downloadCacheFixture } from './fixtures/download-cache.js'
import { DownloadManager } from '../../lib/download.js'
import { createLookService } from '../../lib/look/service.js'
import { createAv } from '../../lib/look/av.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createConfig } from '../../lib/config.js'
import Schema from '@deepseek-ai/schemastery'
import { MemoryStore } from '../../test/support/memory-store.js'
import { nextCall } from './fixtures/tool-call.js'

const options = { timeout: 180000, skip: !existsSync('/opt/homebrew/bin/ffmpeg') }
const url = 'https://www.bilibili.com/video/BVsynthetic/?p=1&spm_id_from=fixture'
const zoom = target => ({ target, at: '0:00-0:01' })
const find = target => ({ target, query: '0:00' })
const succeeds = result => assert.equal(result.kind, 'media', result.lines?.join('\n'))
function missing(result) {
  assert.equal(result.kind, 'error')
  assert.match(result.lines.join('\n'), /先用 look.*链接/)
  assert.doesNotMatch(result.lines.join('\n'), /本地文件|本地路径/)
}

test('K-O01 视频 look 的下一步保留原链接，缓存 zoom/find 和本地流程均可用且不重下载', options, async t => {
  const f = await downloadCacheFixture(t)
  const looked = await f.service.look({ target: url })
  succeeds(looked)
  const step = looked.next.map(nextCall).find(call => call?.name === 'look_zoom')
  assert.equal(step?.target, url)
  assert.deepEqual(f.calls, ['metadata', 'download'])
  f.forbidDownload()
  // A new service has no prior in-memory URL job: the persisted download index supplies the mapping.
  const service = f.makeService()
  const detail = await service.zoom(step)
  succeeds(detail)
  assert.ok(detail.images.length)
  const hit = await service.find(find(url))
  succeeds(hit)
  assert.ok(hit.ui.hits.items.length)
  assert.ok(hit.next.map(nextCall).every(call => !call || call.target === url))
  for (const other of ['https://www.bilibili.com/video/BVother/', 'https://www.bilibili.com/video/BVsynthetic/?p=2']) {
    missing(await service.zoom(zoom(other)))
    missing(await service.find(find(other)))
  }
  succeeds(await service.zoom(zoom(f.input)))
  succeeds(await service.find(find(f.input)))
  assert.deepEqual(f.calls, ['metadata', 'download'])
})

test('K-O01 未下载的 URL 只提示先 look，不发元信息请求或下载', options, async t => {
  const f = await downloadCacheFixture(t)
  f.forbidDownload()
  missing(await f.service.zoom(zoom(url)))
  missing(await f.service.find(find(url)))
  assert.deepEqual(f.calls, [])
})

test('K-O01 已下载短链接和规范链接对应同一缓存，旧登记仍按 url 可读', options, async t => {
  const f = await downloadCacheFixture(t), short = 'https://b23.tv/fixture'
  succeeds(await f.service.look({ target: short }))
  f.forbidDownload()
  const canonical = (await f.downloads.read()).records[0].url
  for (const target of [short, canonical]) {
    succeeds(await f.service.zoom(zoom(target)))
    succeeds(await f.service.find(find(target)))
  }
  await f.downloads.change(records => { for (const record of records) delete record.sourceUrl })
  succeeds(await f.service.find({ target: canonical, query: '0:01' }))
  missing(await f.service.find({ target: 'https://b23.tv/other', query: '0:00' }))
  assert.deepEqual(f.calls, ['metadata', 'download'])
})

for (const state of ['missing', 'changed', 'expired', 'downloading']) {
  test(`K-O01 URL 缓存 ${state} 后不复用先前 zoom/find 的结果`, options, async t => {
    const f = await downloadCacheFixture(t)
    succeeds(await f.service.look({ target: url }))
    succeeds(await f.service.zoom(zoom(url)))
    succeeds(await f.service.find(find(url)))
    f.forbidDownload()
    const record = (await f.downloads.read()).records[0]
    if (state === 'missing') await rm(record.path)
    if (state === 'changed') await writeFile(record.path, 'changed synthetic media')
    if (state === 'expired') f.setNow(record.expiresAt)
    if (state === 'downloading') await f.downloads.change(records => { records[0].status = 'downloading' })
    missing(await f.service.zoom(zoom(url)))
    missing(await f.service.find(find(url)))
    assert.deepEqual(f.calls, ['metadata', 'download'])
  })
}

for (const state of ['missing', 'expired']) {
  test(`K-O01 URL 缓存 ${state} 后按提示再次 look 会重新下载并恢复下一步`, options, async t => {
    const f = await downloadCacheFixture(t)
    succeeds(await f.service.look({ target: url }))
    const record = (await f.downloads.read()).records[0]
    if (state === 'missing') await rm(record.path)
    else f.setNow(record.expiresAt)
    missing(await f.service.zoom(zoom(url)))
    missing(await f.service.find(find(url)))
    const recovered = await f.service.look({ target: url })
    succeeds(recovered)
    assert.deepEqual(f.calls, ['metadata', 'download', 'metadata', 'download'])
    const step = recovered.next.map(nextCall).find(call => call?.name === 'look_zoom')
    assert.equal(step?.target, url)
    f.forbidDownload()
    succeeds(await f.service.zoom(step))
    succeeds(await f.service.find(find(url)))
  })
}

test('fix#172 同一视频链接缓存有效时再次 look 直接复用缓存，不调用下载器，下一步仍保留原链接', options, async t => {
  const f = await downloadCacheFixture(t)
  const first = await f.service.look({ target: url })
  succeeds(first)
  assert.deepEqual(f.calls, ['metadata', 'download'])
  f.forbidDownload()
  const canonical = (await f.downloads.read()).records[0].url
  for (const [label, target, service] of [
    ['same service & URL', url, f.service],
    ['fresh service & URL', url, f.makeService()],
    ['fresh service & canonical URL', canonical, f.makeService()],
  ]) {
    const again = await service.look({ target })
    succeeds(again)
    const step = again.next.map(nextCall).find(call => call?.name === 'look_zoom')
    assert.equal(step?.target, target, label)
  }
  assert.deepEqual(f.calls, ['metadata', 'download'])
})

test('fix#172 短链接下载后，同一短链接和规范链接再次 look 均直接复用缓存', options, async t => {
  const f = await downloadCacheFixture(t), short = 'https://b23.tv/fixture'
  succeeds(await f.service.look({ target: short }))
  assert.deepEqual(f.calls, ['metadata', 'download'])
  f.forbidDownload()
  const canonical = (await f.downloads.read()).records[0].url
  for (const target of [short, canonical]) {
    const again = await f.service.look({ target })
    succeeds(again)
    const step = again.next.map(nextCall).find(call => call?.name === 'look_zoom')
    assert.equal(step?.target, target)
  }
  assert.deepEqual(f.calls, ['metadata', 'download'])
})

for (const state of ['changed', 'downloading']) {
  test(`fix#172 URL 缓存 ${state} 后再次 look 会重新下载并恢复下一步`, options, async t => {
    const f = await downloadCacheFixture(t)
    succeeds(await f.service.look({ target: url }))
    const record = (await f.downloads.read()).records[0]
    if (state === 'changed') await writeFile(record.path, 'changed synthetic media')
    else await f.downloads.change(records => { records[0].status = 'downloading' })
    missing(await f.service.zoom(zoom(url)))
    missing(await f.service.find(find(url)))
    const recovered = await f.service.look({ target: url })
    succeeds(recovered)
    assert.deepEqual(f.calls, ['metadata', 'download', 'metadata', 'download'])
    const step = recovered.next.map(nextCall).find(call => call?.name === 'look_zoom')
    assert.equal(step?.target, url)
    f.forbidDownload()
    succeeds(await f.service.zoom(step))
    succeeds(await f.service.find(find(url)))
  })
}

/** 按条件重复 look 直到不再是后台运行中，期限按时间算，不按次数赌。 */
async function lookUntilSettled(service, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await service.look({ target: url })
    if (result.kind !== 'pending' || Date.now() > deadline) return result
    await sleep(25)
  }
}

test('fix#172 下载进行中再次 look 仍是后台运行中且不重复下载，完成后再 look 直接复用缓存', options, async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers()
  const f = await downloadCacheFixture(t, { waitMs: 50, beforeDownload: () => { entered.resolve(); return gate.promise } })
  const first = await f.service.look({ target: url })
  assert.equal(first.kind, 'pending')
  assert.equal(first.title, '【后台运行中】')
  const second = await f.service.look({ target: url })
  assert.equal(second.kind, 'pending')
  assert.equal(second.title, '【后台运行中】')
  await entered.promise
  assert.deepEqual(f.calls, ['metadata', 'download'])
  gate.resolve()
  const finished = await lookUntilSettled(f.service)
  succeeds(finished)
  assert.deepEqual(f.calls, ['metadata', 'download'])
  f.forbidDownload()
  // URL 查看结果不进任务表保留，这次 look 会重新拼宫格，只是不再下载；等待窗口只有 50 毫秒，机器忙时要接着取。
  const reused = await lookUntilSettled(f.service)
  succeeds(reused)
  const step = reused.next.map(nextCall).find(call => call?.name === 'look_zoom')
  assert.equal(step?.target, url)
  assert.deepEqual(f.calls, ['metadata', 'download'])
})

test('两个查看参数并发读同一下载，各自得到结果，只取一次视频', options, async t => {
  const f = await downloadCacheFixture(t)
  const [first, second] = await Promise.all([
    f.service.look({ target: url }),
    f.makeService().look({ target: url, about: 'sample' }),
  ])
  succeeds(first)
  succeeds(second)
  assert.deepEqual(f.calls, ['metadata', 'download'])
  assert.notDeepEqual(first.lines, second.lines)
})

test('短链接和规范链接同时首次查看，只保存一份且都能继续放大', options, async t => {
  const f = await downloadCacheFixture(t)
  const short = 'https://b23.tv/fixture'
  const results = await Promise.all([url, short].map(target => f.makeService().look({ target })))
  for (const result of results) succeeds(result)
  assert.equal(f.calls.filter(call => call === 'download').length, 1)
  f.forbidDownload()
  for (const target of [url, short]) succeeds(await f.service.zoom(zoom(target)))
})

test('缓存命中保留标题和来源，完整查看会延长保留期', options, async t => {
  const f = await downloadCacheFixture(t)
  const first = await f.service.look({ target: url })
  succeeds(first)
  const [record] = (await f.downloads.read()).records
  f.forbidDownload()
  f.setNow(record.expiresAt - 1)
  const repeat = await f.service.look({ target: url })
  succeeds(repeat)
  assert.deepEqual(repeat.material, first.material)
  assert.ok((await f.downloads.read()).records[0].expiresAt > record.expiresAt)
})

test('当前模型不能看图时只下载音频，换成能看图的模型后再下载画面', options, async t => {
  const f = await downloadCacheFixture(t), text = { images: false }
  const plan = await f.service.look({ target: url, dryRun: true }, text)
  assert.match(plan.lines.join('\n'), /计划下载音频/)
  const heard = await f.service.look({ target: url }, text)
  succeeds(heard)
  assert.match(heard.title, /音频/)
  assert.match(heard.lines.join('\n'), /^当前会话模型不支持图片输入，只下载了音频，未下载画面/m)
  assert.deepEqual([...new Set(f.formats)], ['bestaudio'])
  assert.equal(f.calls.filter(call => call === 'download').length, 1)
  // 尚未取得画面时，放大和查找仍使用已有的音频。
  succeeds(await f.makeService().find(find(url)))
  succeeds(await f.makeService().look({ target: url }, text))
  assert.equal(f.calls.filter(call => call === 'download').length, 1)
  const seen = await f.makeService().look({ target: url })
  succeeds(seen)
  assert.match(seen.title, /视频/)
  assert.ok(seen.images.length)
  assert.equal(f.calls.filter(call => call === 'download').length, 2)
  // 已有画面时，两种模型都直接使用。
  f.forbidDownload()
  assert.ok((await f.makeService().zoom(zoom(url))).images.length)
  succeeds(await f.makeService().look({ target: url }))
  succeeds(await f.makeService().look({ target: url }, text))
})

test('视频没有单独的音频流时，不能看图的模型改为下载低清晰度视频', options, async t => {
  const f = await downloadCacheFixture(t, { audioFormat: false })
  const looked = await f.service.look({ target: url }, { images: false })
  succeeds(looked)
  assert.match(looked.title, /视频/)
  assert.doesNotMatch(looked.lines.join('\n'), /只下载了音频/)
  assert.match(f.formats.at(-1), new RegExp(`height<=${f.config.download.speechHeight}`))
  f.forbidDownload()
  assert.ok((await f.makeService().look({ target: url })).images.length)
})

test('明确只下载音频后，对同一链接调用 look 转写该音频，不再下载画面', options, async t => {
  const f = await downloadCacheFixture(t)
  succeeds(await f.service.fetch({ target: url, focus: 'audio' }))
  f.forbidDownload()
  const looked = await f.makeService().look({ target: url })
  succeeds(looked)
  assert.match(looked.title, /音频/)
})

test('下载文件被普通目录替代后，重新下载并保留替代目录', options, async t => {
  const f = await downloadCacheFixture(t)
  succeeds(await f.service.look({ target: url }))
  const [old] = (await f.downloads.read()).records
  await rm(old.path)
  await mkdir(old.path)
  succeeds(await f.service.look({ target: url }))
  assert.equal(f.calls.filter(call => call === 'download').length, 2)
  assert.ok(existsSync(old.path))
})

test('同一链接切换下载格式或文件失效时不返回旧任务的下载结果', async () => {
  const config = createConfig(Schema).resolveConfig({})
  let count = 0, invalid = false
  const downloads = new DownloadManager({ config, now: () => 1, store: new MemoryStore(), io: {
    metadata: async () => ({ title: 'test', durationSec: 2, estimatedBytes: 12 }),
    withLock: async (_key, signal, work) => work(signal),
    sameFile: async () => !invalid,
    download: async (_record, height) => ({ path: '/cache/' + ++count + (height ? '.mp4' : '.m4a'),
      sizeBytes: 12, identity: { dev: 1, ino: count, size: 12, mtimeMs: 1 } }),
  } })
  const av = createAv({ config, media: { downloads, download: downloads.download.bind(downloads) }, sources: { record: async () => {} } })
  const service = createLookService({ config, tmpDir: '/fixture', av, jobs: createJobs({ keepMs: 60000 }), waitMs: 1000 })
  const fetch = focus => service.fetch({ target: url, focus })
  await fetch('audio')
  await fetch('audio')
  assert.equal(count, 1)
  await fetch('visual')
  const audio = await fetch('audio')
  const path = audio.ui.files[0].path
  assert.match(path, /\.m4a$/)
  assert.equal((await av.cachedFile(nextCall(audio.next[0]).target)).realPath, path)
  invalid = true
  assert.notEqual((await fetch('audio')).ui.files[0].path, path)
})

test('同链接反序完成时音频续读仍指向本次文件，失效也不改读视频', async () => {
  const config = createConfig(Schema).resolveConfig({})
  const paused = Promise.withResolvers(), resume = Promise.withResolvers()
  let serial = 0, changed
  const downloads = new DownloadManager({ config, store: new MemoryStore(), now: () => 1, makeId: () => String(++serial), io: {
    withLock: async (_key, signal, work) => work(signal),
    sameFile: async record => record.path !== changed,
    metadata: async () => ({ title: 'fixture', durationSec: 2, estimatedBytes: 12 }),
    async download(record, height) {
      if (record.id === '3') { paused.resolve(); await resume.promise }
      return { path: '/cache/' + record.id + (height ? '.mp4' : '.m4a'), sizeBytes: 12,
        identity: { dev: 1, ino: Number(record.id), size: 12, mtimeMs: 1 } }
    },
  } })
  const av = createAv({ config, media: { downloads, download: downloads.download.bind(downloads) }, sources: { record: async () => {} } })
  const service = createLookService({ config, tmpDir: '/fixture', av, jobs: createJobs({ keepMs: 60000 }), waitMs: 5000 })
  const fetch = focus => service.fetch({ target: url, focus })
  const earlier = await fetch('audio')
  await fetch('visual')
  const pending = fetch('audio')
  await paused.promise
  const waiting = fetch('audio')
  try { succeeds(await fetch('speech')) } finally { resume.resolve() }
  const audio = await pending
  assert.equal(audio.ui.files[0].path, '/cache/3.m4a')
  for (const result of [audio, await waiting, earlier]) {
    const target = nextCall(result.next[0]).target
    assert.equal((await av.cachedFile(target)).realPath, result.ui.files[0].path)
    assert.equal((await downloads.download({ url: target, reuse: true })).path, result.ui.files[0].path)
  }
  const target = nextCall(audio.next[0]).target
  changed = audio.ui.files[0].path
  await assert.rejects(av.cachedFile(target))
  await assert.rejects(downloads.download({ url: target, reuse: true }))
  assert.equal((await av.cachedFile(url)).realPath, '/cache/4.mp4')
  assert.equal(serial, 4)
})
