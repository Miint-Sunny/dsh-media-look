import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { createOcrRuntime } from '../../lib/look/ocr/runtime.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createWeb } from '../../lib/look/web/index.js'
import { stepsOf } from '../../lib/look/web/sites.js'

const url = 'https://example.com/a'
const readable = '<!doctype html><html><head><title>示例文章</title></head><body><article><p>' + '潮汐记录。'.repeat(80) + '</p></article></body></html>'
const page = () => ({
  title: '示例文章', site: 'example.com', chars: 900, markdown: '## 小节一\n\n正文。', text: '正文。',
  sections: [{ id: 'sec1', level: 2, heading: '小节一', text: '第一节记录海风和 Coast。', images: ['img1'] }, { id: 'sec2', level: 2, heading: '小节二', text: '第二节记录 coast 潮汐。', images: [] }],
  images: [{ id: 'img1', src: 'https://example.com/one.png', alt: '海边照片', section: 'sec1' }],
})

async function web(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-card-web-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = createConfig(Schema).resolveConfig({ deniedPaths: [] })
  const records = new Map()
  const ladder = { read: async () => ({ kind: 'page', page: page(), rung: 'chrome', url, fetchedAt: 1000, attempts: [
    { rung: 'direct', purpose: 'type', ok: true, ms: 1 },
    { rung: 'direct', ok: false, reason: 'challenge', status: 200, ms: 5 },
    { rung: 'cookie', ok: false, skipped: true, reason: 'no_cookie', ms: 0 },
    { rung: 'chrome', ok: true, ms: 9 },
  ] }) }
  const shot = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#fff' } }).png().toBuffer()
  const chrome = { render: async () => ({ status: 200, url, html: readable, screenshot: shot }) }
  const cache = { get: async key => records.get(key), put: async (key, value) => { records.set(key, structuredClone(value)) } }
  const io = { root: dir, saveArtifact: async (hash, name, bytes) => { await mkdir(join(dir, hash), { recursive: true }); const path = join(dir, hash, name); await writeFile(path, bytes); return path } }
  return { dir, web: createWeb({ config, ladder, fetcher: { get: async () => ({ status: 404 }) }, chrome, cache, io, sharp, run: async () => { throw Error('不应运行') }, tmpDir: join(dir, 'tmp'), now: () => 2000 }) }
}

test('读取记录给卡片时去掉文件类型探测，各级的状态、原因和状态码照实给出', () => {
  assert.deepEqual(stepsOf([
    { rung: 'direct', purpose: 'type', ok: false, reason: 'http_403', ms: 1 },
    { rung: 'direct', ok: false, reason: 'http_403', status: 403, ms: 2 },
    { rung: 'ego', ok: false, skipped: true, reason: 'ego_disabled', ms: 0 },
    { rung: 'chrome', ok: true, ms: 3 },
  ]), [{ rung: 'direct', state: 'failed', reason: 'http_403', status: 403, ms: 2 }, { rung: 'ego', state: 'skipped', reason: 'ego_disabled', ms: 0 }, { rung: 'chrome', state: 'ok', ms: 3 }])
})

test('网页结果给卡片读取方式、目录、文中图片、抓取时间和缓存；第二次读走缓存时标出来', async t => {
  const { web: reader } = await web(t)
  const first = await reader.look(url, { target: url })
  assert.deepEqual(first.ui.steps.map(step => [step.rung, step.state, step.reason]), [['direct', 'failed', 'challenge'], ['cookie', 'skipped', 'no_cookie'], ['chrome', 'ok', undefined]])
  assert.deepEqual(first.ui.toc, [{ anchor: 'sec1', label: '小节一' }, { anchor: 'sec2', label: '小节二' }])
  assert.deepEqual(first.ui.figures, [{ anchor: 'img1', where: 'sec1', label: '海边照片' }])
  assert.equal(first.ui.fetchedAt, 1000); assert.deepEqual(first.ui.cache, { minutes: 60, hit: false })
  assert.ok(first.lines.some(line => line.includes('读取方式')), '给模型的文字照旧')
  const again = await reader.find(url, 'coast', { target: url })
  assert.equal(again.ui.cache.hit, true)
  assert.deepEqual(again.ui.hits.items.map(item => item.anchor), ['sec1', 'sec2'])
  assert.equal(again.ui.hits.query, 'coast')
})

test('网页保存给出已保存的文件：指定位置的不自动清理，没指定的存在缓存里', async t => {
  const { dir, web: reader } = await web(t)
  const saved = await reader.fetch(url, { target: url, saveTo: join(dir, 'a.md'), guardWrite: async path => path })
  assert.deepEqual(saved.ui.files.map(file => [file.role, file.path, file.cached]), [['markdown', join(dir, 'a.md'), false], ['screenshot', join(dir, 'a.png'), false]])
  const cached = await reader.fetch(url, { target: url, guardWrite: async path => path })
  assert.deepEqual(cached.ui.files.map(file => [file.role, file.cached]), [['markdown', true], ['screenshot', true]])
})

test('文档的目录、命中和导出的文件也交给卡片，给模型的素材不变', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-card-doc-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'work'))
  const config = createConfig(Schema).resolveConfig({})
  const io = { saveArtifact: async (hash, name, bytes) => { const path = join(dir, hash + name); await writeFile(path, bytes); return path } }
  const docs = createDocs({ config, sharp, tmpDir: join(dir, 'work'), io, entry: 'dsh' })
  const path = join(dir, 'notes.md')
  await writeFile(path, '# 合同\n任何一方违约的，应支付违约金。\n# 附则\n违约金另行约定。')
  const file = { realPath: path, originalPath: path, identity: path, size: (await stat(path)).size }
  const looked = await docs.look(file, { target: path, images: false }, {})
  assert.deepEqual(looked.ui.toc.map(item => item.anchor), ['sec1', 'sec2'])
  const found = await docs.find(file, '违约金', { target: path, images: false }, {})
  assert.deepEqual(found.ui.hits.items.map(item => item.anchor), ['sec1', 'sec2'])
  assert.equal(found.material.length, 2, '素材里一处命中一行')
  const saveTo = join(dir, 'out.md')
  const fetched = await docs.fetch(file, { target: path, saveTo, guardWrite: async target => target }, {})
  assert.deepEqual(fetched.ui.files.map(item => [item.path, item.role, item.cached]), [[saveTo, 'markdown', false]])
})

test('任务表能读出还在跑的任务的进度，做完后读不到，也说得出有没有任务在后台', async () => {
  const jobs = createJobs({ keepMs: 60000 })
  let release
  const task = async report => { report({ stage: 'ocr', done: 2, total: 9 }); await new Promise(resolve => { release = resolve }); return 'ok' }
  const pending = await jobs.run('k', task, { waitMs: 10 })
  assert.equal(pending.state, 'pending')
  assert.deepEqual(jobs.peek('k').progress, { stage: 'ocr', done: 2, total: 9 })
  assert.equal(jobs.busy(), true)
  release()
  await sleep(5)
  assert.equal(jobs.peek('k'), undefined)
  assert.equal(jobs.busy(), false)
})

test('文档给卡片读取路线、这次识别的引擎和页数，PDF 另给覆盖账；音视频给转写、抽帧和覆盖秒数；给模型的读取方式那句话不变', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-card-read-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'work'))
  const config = createConfig(Schema).resolveConfig({})
  // 识别运行时自己有缓存：同一张图第二次读时带 reused，卡片记成复用。
  let reads = 0
  const ocr = { readPage: async (_path, options) => { const reused = reads++ > 0; return { engine: options.kind === 'layout' ? 'LightOnOCR' : 'onnxruntime', kind: options.kind, complete: true, width: 10, height: 10, lines: [{ text: '识别', box: [1, 1, 9, 1, 9, 9, 1, 9] }], blocks: [], ...(reused ? { reused } : {}) } } }
  const docs = createDocs({ config, sharp, tmpDir: join(dir, 'work'), io: {}, ocr, entry: 'dsh' })
  const path = join(dir, 'notes.csv')
  await writeFile(path, 'a,b\n1,2\n')
  const file = { realPath: path, originalPath: path, identity: path, size: (await stat(path)).size }
  const sheet = await docs.look(file, { target: path, images: false }, {})
  assert.deepEqual(sheet.ui.read, [{ stage: 'source', route: 'delimited', encoding: 'utf-8' }])
  assert.equal(sheet.lines[0], '读取方式：分隔文本 utf-8')
  const image = join(dir, 'board.png')
  await sharp({ create: { width: 10, height: 10, channels: 3, background: 'white' } }).png().toFile(image)
  const picture = { realPath: image, originalPath: image, identity: image, size: (await stat(image)).size }
  const auto = await docs.look(picture, { target: image, images: false }, {})
  assert.deepEqual(auto.ui.read, [{ stage: 'source', route: 'image' }, { stage: 'layout', engines: [{ id: 'LightOnOCR', cloud: false }], pages: 1, reused: 0, auto: true }])
  assert.equal(auto.ui.subagent, true)
  const again = await docs.look(picture, { target: image, images: false }, {})
  assert.deepEqual(again.ui.read[1], { stage: 'layout', engines: [], pages: 0, reused: 1, auto: true })
  const { createAv } = await import('../../lib/look/av.js')
  const manifest = { transcript: { chunks: [{ start: 0, end: 60, status: 'ok', engine: 'mimo', destination: 'api.xiaomimimo.com' }, { start: 60, end: 90, status: 'failed' }], gaps: [{ start: 60, end: 90, reason: 'failed' }], segments: [{ start: 0, end: 30, text: '一' }, { start: 30, end: 60, text: '二' }] }, warnings: [] }
  const media = {
    probe: async () => ({ metadata: { hasAudio: true, hasVideo: true, durationSec: 90, videoStreams: [{ width: 640, height: 360 }] }, cached: { transcript: false, frames: 0 }, plans: [] }),
    overview: async () => ({ manifest, grids: [{ frames: [{ cell: 1, time: 0 }, { cell: 2, time: 40 }] }], attachments: [], uploadedAudioMinutes: 1, estimatedAsrCostYuan: 0.01, asrUploadDestinations: ['api.xiaomimimo.com'], processingComplete: true }),
  }
  const environment = { power: async () => 'ac', online: async () => true }
  const looked = await createAv({ media, config, environment, sources: { record: async () => {} } }).look({ realPath: '/a/talk.mp4', size: 1000 }, { target: 'talk.mp4', images: true }, {})
  assert.deepEqual(looked.ui.read, [{ stage: 'transcript', state: 'partial', engines: [{ id: 'mimo', cloud: true }], segments: 2, failed: 1, minutes: 1 }, { stage: 'frames', state: 'ok', frames: 2, grids: 1 }])
  assert.deepEqual(looked.ui.coverage, { unit: 'second', done: 60, total: 90 })
  assert.deepEqual(looked.ui.cost, { yuan: 0.01 })
})

test('本机版面引擎换引擎时，给模型的说明和卡片的「说明」写同样的原因，「读取方式」写实际用的引擎；模型名不带路径', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-card-layout-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'work'))
  const config = createConfig(Schema).resolveConfig({ offlineOnly: true })
  const box = [0, 0, 10, 0, 10, 10, 0, 10]
  // 两个引擎都是假的：PaddleOCR-VL 启动失败，LightOnOCR-3 读出一条公式；运行时和文档层是真的。
  const ocr = createOcrRuntime({ config, sharp, tmpDir: join(dir, 'work'),
    cache: { get: async () => undefined, put: async () => {} },
    io: { withLock: async (key, signal, work) => work(signal), temp: async work => { const stage = await mkdtemp(join(dir, 'stage-')); try { return await work(stage) } finally { await rm(stage, { recursive: true, force: true }) } } },
    environment: { online: async () => assert.fail('仅本地处理时不应探测网络'), power: async () => 'ac' }, speed: { estimate: async () => ({}), record: async () => {} },
    local: { available: async () => ({ ok: false, reason: '未安装' }), close: async () => {}, recognize: async () => assert.fail('不应调用文字行识别') },
    makePaddleVl: () => ({ available: async () => ({ ok: true }), close: async () => {}, recognize: async () => { throw Error('服务启动失败（退出码 1）') } }),
    makeLightOn: () => ({ available: async () => ({ ok: true }), close: async () => {}, recognize: async () => ({ width: 10, height: 10, ms: 5, text: '$$x^2$$', blocks: [{ type: 'formula', latex: 'x^2', area: [0, 0, 1, 1], box }] }) }),
    platform: 'darwin', arch: 'arm64' })
  t.after(() => ocr.close())
  const docs = createDocs({ config, sharp, tmpDir: join(dir, 'work'), io: {}, ocr, entry: 'dsh' })
  const image = join(dir, 'formula.png')
  await sharp({ create: { width: 10, height: 10, channels: 3, background: 'white' } }).png().toFile(image)
  const looked = await docs.look({ realPath: image, originalPath: image, identity: image, size: (await stat(image)).size }, { target: image, assist: 'layout', images: false }, {})
  const why = 'PaddleOCR-VL 未完成：服务启动失败（退出码 1）。改用 LightOnOCR-3。'
  assert.ok(looked.lines.includes(why), looked.lines.join('\n'))
  assert.ok(looked.ui.notes.includes(why), looked.ui.notes.join('\n'))
  assert.ok(looked.lines.includes('第 1 页识别：LightOnOCR / LightOnOCR-3-0.8B'), looked.lines.join('\n'))
  assert.deepEqual(looked.ui.read.find(row => row.stage === 'layout').engines, [{ id: 'LightOnOCR', cloud: false }])
  assert.ok(looked.material.some(line => line.includes('$$x^2$$')))
})
