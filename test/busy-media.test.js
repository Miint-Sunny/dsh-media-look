/** 同一份媒体正在转写时，其他调用不排队：探测、抽帧和定位照常进行，写回清单时不丢另一方的结果。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { Cache } from '../lib/cache.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { createIo } from '../lib/io.js'
import { createAv } from '../lib/look/av.js'
import { MediaLens } from '../lib/service.js'
import { MemoryStore } from './support/memory-store.js'
import { tempDir } from './support/temp-dir.js'

/** 60 秒的视频，锁用真的 SQLite 文件锁。转写要等 release()，started 在引擎收到第一段时完成。 */
async function fixture({ hasVideo = true, online = false, config: raw = {} } = {}) {
  const config = resolveConfig({ ...raw, cache: { dir: await tempDir('look-busy-') } })
  const real = createIo(config)
  await real.initialize()
  const calls = [], saved = []
  const io = {
    ...real, withLock: real.withLock,
    withSource: async (path, _scope, work) => work({ path, localPath: path, sha256: 'a'.repeat(64), sizeBytes: 9 }),
    probe: async () => ({ durationSec: 60, hasAudio: true, hasVideo, audioStreams: [{ index: 0 }], videoStreams: hasVideo ? [{ index: 1, width: 640, height: 360, fps: 30, durationSec: 60 }] : [], subtitleStreams: [] }),
    silence: async () => [], withAudio: async (_path, _chunk, work) => work('/a.wav'),
    scenes: async () => ({ scenes: [], keyframes: [0, 30], warnings: [] }),
    frame: async (_path, time) => ({ base64: 'ZnJhbWU=', width: 320, height: 180, bytes: 5, hash: '0000000000000000', thumb: Buffer.from([time]).toString('base64') }),
    grid: async () => ({ base64: 'Z3JpZA==', width: 960, height: 636, bytes: 4 }),
    saveImage: async (_hash, key) => `/cache/${key}.jpg`,
    export: async (_hash, data) => { saved.push(data); return { markdown: '/cache/timeline.md', srt: '/cache/transcript.srt', transcript: '/cache/transcript.md' } },
  }
  const host = { assertAttach: async () => {}, attachImages: async images => images.map(() => ({ base64: 'eA==', mediaType: 'image/jpeg', width: 1, height: 1 })) }
  const lens = new MediaLens({ config, io, host, cache: new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e9, maxBytes: 1e9 }) })
  const gate = Promise.withResolvers(), started = Promise.withResolvers()
  lens.registerAsr({ id: 'moss', location: 'local', async transcribe({ chunk, signal }) {
    calls.push([chunk.start, chunk.end])
    started.resolve()
    await Promise.race([gate.promise, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))])
    return { timing: 'model', segments: [{ start: 1, end: 59, text: '预算推迟到下个月' }] }
  } })
  const av = createAv({ media: lens, config, platform: 'darwin', environment: { power: async () => 'ac', online: async () => online } })
  const file = { realPath: '/work/a.mp4', size: 9 }, target = file.realPath
  return { lens, av, file, target, calls, saved, release: gate.resolve, started: started.promise,
    look: (args = {}, scope = {}) => av.look(file, { target, ...args }, scope),
    zoom: (start, end) => av.zoom(file, { kind: 'time', start, end }, { target }, {}),
    find: query => av.find(file, query, { target }, {}) }
}
// 转写在 release() 之前不结束，等它的调用不会返回；期限只用于不一直等下去。
const within = work => Promise.race([work, sleep(20000, undefined, { ref: false }).then(() => assert.fail('20 秒内没有返回'))])

test('转写进行中，探测、放大画面和按时间定位都立即返回，并写明转写进度', async () => {
  const f = await fixture()
  const first = f.look()
  await f.started
  await within(f.look({ dryRun: true }))
  const at = await within(f.find('0:20'))
  assert.equal(at.ui.hits.items[0].anchor, '0:20-0:30')
  const zoomed = await within(f.zoom(10, 20))
  assert.ok(zoomed.images.length > 0, '画面照常返回')
  assert.match(zoomed.lines.join('\n'), /另一次调用正在转写此文件（已完成 0\/1 段）.*再次调用/)
  assert.doesNotMatch(zoomed.lines.join('\n'), /再次调用可继续转写/)
  assert.equal(zoomed.partial, true)
  f.release()
  const result = await first
  assert.match(result.material.join('\n'), /预算推迟到下个月/)
  assert.deepEqual(f.calls, [[0, 60]], '同一份内容只转写一次')
  const again = await f.zoom(10, 20)
  assert.match(again.material.join('\n'), /预算推迟到下个月/)
  assert.doesNotMatch(again.lines.join('\n'), /正在转写/)
})

test('换引擎重新转写期间查看，返回原来的文字，但标为未完成', async t => {
  const f = await fixture({ online: true })
  f.release()
  await f.look()
  const again = Promise.withResolvers(), started = Promise.withResolvers()
  // 中途断言失败时也要放行，否则转写锁的计时器让进程一直不退出。
  t.after(again.resolve)
  f.lens.registerAsr({ id: 'gemini', location: 'cloud', async transcribe() {
    started.resolve()
    await again.promise
    return { timing: 'model', destination: 'cloud.example', segments: [{ start: 1, end: 59, text: '预算推迟到明年' }] }
  } })
  const renewing = f.look({ engine: 'gemini' })
  await started.promise
  const file = [f.file, { kind: 'time', start: 10, end: 20 }, { target: f.target, engine: 'gemini' }, {}]
  for (const result of await within(Promise.all([f.av.zoom(...file), f.look({ engine: 'gemini', about: '预算' })]))) {
    const text = [...result.lines, ...result.material].join('\n')
    assert.match(text, /预算推迟到下个月/)
    assert.match(text, /另一次调用正在转写此文件/)
    assert.doesNotMatch(text, /还有未处理完的部分/, '进度已经说明，不重复')
    assert.equal(result.partial, true)
    assert.equal(result.ui.read.find(item => item.stage === 'transcript').state, 'partial')
  }
  again.resolve()
  assert.match((await renewing).material.join('\n'), /预算推迟到明年/)
  const done = await f.av.zoom(...file)
  assert.match(done.material.join('\n'), /预算推迟到明年/)
  assert.notEqual(done.partial, true)
})

test('转写期间放大的画面和转写结果都留在清单里', async () => {
  const f = await fixture()
  const first = f.look()
  await f.started
  await within(f.zoom(10, 20))
  f.release()
  await first
  const { manifest } = await f.lens.probe({ path: f.target, includeManifest: true })
  assert.equal(manifest.transcript.segments.length, 1)
  assert.ok(manifest.frames.some(frame => frame.source === 'zoom' && frame.time === 10), '放大的帧没有被转写的写回覆盖')
  assert.ok(manifest.frames.some(frame => frame.source !== 'zoom'), '概览的帧也在')
  const last = JSON.parse(f.saved.at(-1).json)
  assert.equal(last.transcript.segments.length, 1)
  assert.equal(last.frames.length, manifest.frames.length)
})

test('查找对白时等另一次调用转写完再搜索，等待期间报告它的进度', async () => {
  const f = await fixture()
  const first = f.look()
  await f.started
  const events = []
  const search = f.av.find(f.file, '预算', { target: f.target }, { progress: event => events.push(event) })
  const reported = () => events.some(event => event.stage === 'transcribe' && event.total === 1)
  for (const deadline = Date.now() + 20000; !reported() && Date.now() < deadline;) await sleep(20)
  assert.ok(reported(), JSON.stringify(events))
  f.release()
  const [found] = await Promise.all([search, first])
  assert.equal(found.ui.hits.total, 1)
  assert.deepEqual(f.calls, [[0, 60]])
})

test('没有画面可以先返回时，再次查看等转写完成，得到完整文字', async () => {
  const f = await fixture({ hasVideo: false })
  const first = f.look()
  await f.started
  const second = f.look({ about: '预算' })
  await sleep(200)
  f.release()
  const [, result] = await Promise.all([first, second])
  assert.match(result.material.join('\n'), /预算推迟到下个月/)
  assert.notEqual(result.partial, true)
  assert.deepEqual(f.calls, [[0, 60]])
})

test('转写的一方取消后，等待的一方接着转写，不返回空结果', async () => {
  const f = await fixture({ hasVideo: false })
  const controller = new AbortController()
  const first = f.look({}, { signal: controller.signal })
  await f.started
  const second = f.look({ about: '预算' })
  await sleep(200)
  controller.abort(Error('用户取消'))
  await assert.rejects(first, /用户取消/)
  f.release()
  assert.match((await second).material.join('\n'), /预算推迟到下个月/)
  assert.deepEqual(f.calls, [[0, 60], [0, 60]])
})
