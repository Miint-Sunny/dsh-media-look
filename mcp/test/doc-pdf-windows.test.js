import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, rm, readFile, stat, truncate, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { basename, join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import sharp from 'sharp'
import { LookError } from '../../lib/look/errors.js'
import { createConfig } from '../../lib/config.js'
import { parseAnchor } from '../../lib/look/anchor.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { createPdf } from '../../lib/look/doc/pdf.js'
import { runProcess } from '../../lib/process.js'

const sample = name => fileURLToPath(new URL('./fixtures/doc/windows-pdf/' + name + '.pdf', import.meta.url))
const platform = 'win32'
async function setup(t, raw = {}) {
  const tmpDir = await mkdtemp(join(tmpdir(), 'look PDF 中文 '))
  t.after(() => rm(tmpDir, { recursive: true, force: true }))
  const config = createConfig(Schema).resolveConfig({
    doc: { office: { kit: join(tmpDir, 'missing-kit.mjs') }, renderDpi: 72 },
    look: { image: { maxInputPixels: 2_000_000 } }, ...raw,
  })
  return { tmpDir, config, platform, windowsTempRoot: tmpDir }
}

test('Windows PDF 文字和书签使用本机资源，和 PDFKit 共用页面与公式标记', async t => {
  const options = await setup(t), file = sample('mixed')
  const pdfjsDir = join(options.tmpDir, '插件 PDF #资源')
  await cp(fileURLToPath(new URL('../../lib/vendor/pdfjs/', import.meta.url)), pdfjsDir, { recursive: true })
  const input = join(options.tmpDir, '样张 #1.pdf')
  await cp(file, input)
  const pdf = createPdf({ ...options, pdfjsDir }), doc = await pdf.open(input)
  assert.equal(doc.title, '合成 PDF')
  assert.deepEqual(doc.meta, {
    pages: 3, sizes: [[612,792],[150,90],[120,180]], author: 'Media Look Fixture', needsOcr: [2], mathPages: [3],
  })
  assert.deepEqual(doc.parts.map(part => [part.anchor, part.text.trim()]), [['p1','alpine 45\n文字标记'],['p2',''],['p3','∫∑∞']])
  assert.deepEqual(doc.outline, [{anchor:'p1',label:'正文',level:1},{anchor:'p2',label:'扫描附录',level:2}])
  if (process.platform === 'darwin') assert.deepEqual(doc, await createPdf({ ...options, platform: 'darwin' }).open(file))

  const limited = await createPdf({ ...options, config: { ...options.config, doc: { ...options.config.doc, maxPages: 1 } } }).open(file)
  assert.equal(limited.meta.pages, 3)
  assert.deepEqual(limited.parts.map(part => part.anchor), ['p1'])
  assert.deepEqual(limited.outline.map(item => item.anchor), ['p1'])
  assert.match(limited.warnings.join(' '), /另有 2 页/)
})

test('Windows 概览、定位与搜索使用 PDF.js，缺 Kit 或仅本地时文字照常返回', async t => {
  const options = await setup(t), path = sample('mixed'), file = { realPath: path }
  for (const offlineOnly of [false,true]) {
    const docs = createDocs({ ...options, config: { ...options.config, offlineOnly } })
    const peek = await docs.look(file, { target: path, images: false }, {})
    assert.match(peek.material.join(' '), /文字标记/)
    assert.equal(peek.ui.read[0].route, 'pdfjs')
    const zoom = await docs.zoom(file, parseAnchor('p1'), { target: path, images: true }, {})
    assert.match(zoom.material.join(' '), /文字标记/)
    assert.match(zoom.lines.join(' '), offlineOnly ? /仅本地处理/ : /doc\.office\.kit.*页面图片/)
    const find = await docs.find(file, '文字标记', { target: path, images: false }, {})
    assert.match(find.material.join(' '), /p1.*文字标记/s)
  }
})

test('Windows PDF 拒绝加密、限制复制、损坏、零页和最低 DPI 仍超限的渲染', async t => {
  const options = await setup(t)
  const pdf = createPdf({ ...options, office: { renderImages() { assert.fail('不可渲染超大页面') } } })
  for (const [name, code, message] of [
    ['locked','encrypted',/PDF 已加密/], ['owner-only','encrypted',/禁止复制/],
    ['truncated','unsupported',/无法读取/], ['zero','unsupported',/没有可读取的页面/],
  ]) await assert.rejects(pdf.open(sample(name)), { code, message }, name)
  assert.match((await pdf.open(sample('large-page'))).parts[0].text, /alpine 45/)
  await assert.rejects(pdf.renderPage(sample('large-page'), 1), { code: 'too_large', message: /24 DPI.*渲染像素上限/ })
})

test('Windows PDF 页面图把已验证页和像素上限交给 LibreOffice', async t => {
  const options = await setup(t), path = sample('mixed'), expected = join(options.tmpDir, 'test.png')
  let requests = 0
  const office = { async renderImages(file, request) {
    assert.equal(file, path)
    assert.deepEqual(request.pages, [2])
    assert.equal(request.maxPixels, options.config.look.image.maxInputPixels)
    requests++
    return { images: [{ page: 2, path: expected }] }
  } }
  const pdf = createPdf({ ...options, office })
  assert.equal(await pdf.renderPage(path, 2), expected)
  await assert.rejects(pdf.renderPage(path, 4), { code: 'bad_anchor' })
  assert.equal(requests, 1)
})

async function stalledParser(tmpDir) {
  const pdfjsDir = join(tmpDir, '停顿解析器')
  await mkdir(pdfjsDir)
  await writeFile(join(pdfjsDir, 'pdf.min.mjs'), [
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync(new URL('./started', import.meta.url), '')",
    'for (;;) {}',
  ].join('\n'))
  return pdfjsDir
}

function trackParser() {
  let child
  return {
    get child() { return child },
    run: (cmd, args, options) => runProcess(cmd, args, { ...options, spawn: (...params) => (child = spawn(...params)) }),
  }
}

test('Windows 取消正在解析的 PDF 后等待解析进程退出', async t => {
  const options = await setup(t), pdfjsDir = await stalledParser(options.tmpDir), tracked = trackParser()
  const controller = new AbortController(), reason = Error('取消样张')
  t.after(() => controller.abort(reason))
  const deadline = AbortSignal.timeout(60000)
  const parsed = createPdf({ ...options, pdfjsDir, run: tracked.run }).open(sample('mixed'), { signal: controller.signal })
  const rejected = assert.rejects(parsed, error => error === reason)
  while (!await stat(join(pdfjsDir, 'started')).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })) await delay(10, undefined, { signal: deadline })
  controller.abort(reason)
  await rejected
  assert.ok(tracked.child.exitCode !== null || tracked.child.signalCode !== null)
})

test('Windows PDF 超时后解析进程已经退出', async t => {
  const options = await setup(t), pdfjsDir = await stalledParser(options.tmpDir), tracked = trackParser()
  const config = { ...options.config, process: { ...options.config.process, timeoutSeconds: 1 } }
  await assert.rejects(createPdf({ ...options, config, pdfjsDir, run: tracked.run }).open(sample('mixed')),
    { code: 'unavailable', message: /PDF 文字层解析超时/ })
  assert.ok(tracked.child.exitCode !== null || tracked.child.signalCode !== null)
})

test('Windows PDF 解析线程超过 RSS 上限后退出并报告内存错误', async t => {
  const options = await setup(t), pdfjsDir = await stalledParser(options.tmpDir), tracked = trackParser()
  const run = (cmd, args, opts) => tracked.run(cmd, [...args.slice(0, -1), '1'], opts)
  await assert.rejects(createPdf({ ...options, pdfjsDir, run }).open(sample('mixed')), { code: 'too_large', message: /内存上限/ })
  assert.ok(tracked.child.exitCode !== null || tracked.child.signalCode !== null)
})

test('Windows PDF 超过文字层输出上限时不缓存截断正文', async t => {
  const options = await setup(t), saved = new Map()
  const config = { ...options.config, process: { ...options.config.process, maxOutputMB: 0.001 } }
  const store = { get: key => saved.get(key), put: (key, value) => saved.set(key, value) }
  const pdf = createPdf({ ...options, config, store })
  await assert.rejects(pdf.open({ realPath: sample('many'), identity: 'fixture' }), { code: 'too_large', message: /输出超过上限/ })
  assert.equal(saved.size, 0)
})

test('Windows PDF 宫格批量缓存常规页，A0 和超宽页单独降 DPI', async t => {
  const options = await setup(t, { look: { image: { maxInputPixels: 100_000_000 } } })
  options.config.doc.renderDpi = 144
  const file = sample('poster'), calls = []
  const office = { async renderImages(_path, { pages, dpi, maxPixels }) {
    calls.push({ pages, dpi, maxPixels })
    return { images: pages.map(page => ({ page, path: join(options.tmpDir, page + '.png') })) }
  } }
  const pdf = createPdf({ ...options, office })
  await pdf.prefetch(file, [1,2,3,4,3])
  assert.deepEqual(calls, [{ pages: [2,3], dpi: 144, maxPixels: 16_777_216 }])
  assert.equal(await pdf.renderPage(file, 3), join(options.tmpDir, '3.png'))
  await pdf.renderPage(file, 1)
  await pdf.renderPage(file, 4)
  await pdf.prefetch(file, [1,2,3,4])
  assert.deepEqual(calls, [
    { pages: [2,3], dpi: 144, maxPixels: 16_777_216 },
    { pages: [1], dpi: 104, maxPixels: 16_777_216 },
    { pages: [4], dpi: 29, maxPixels: 16_777_216 },
  ])
})

test('Windows PDF 钳制 DPI 并可渲染文字读取上限外的真实页', async t => {
  const options = await setup(t), file = sample('mixed')
  for (const [renderDpi, expected] of [[12,24],[900,600]]) {
    const config = { ...options.config, doc: { ...options.config.doc, maxPages: 1, renderDpi } }
    const office = { async renderImages(_path, { pages, dpi }) {
      assert.equal(dpi, expected)
      if (pages[0] === 3) throw new LookError('too_large', 'Kit 像素超限')
      return { images: [{ page: 2, path: 'page-2.png' }] }
    } }
    const pdf = createPdf({ ...options, config, office })
    assert.equal(await pdf.renderPage(file, 2), 'page-2.png')
    await assert.rejects(pdf.renderPage(file, 3), { code: 'too_large' })
  }
})

test('Windows PDF 搜索按识别页数批量渲染，复用已识别页，解析与 Kit 的环境对齐', async t => {
  const options = await setup(t), file = { realPath: sample('poster') }, rendered = [], envs = []
  options.config.ocr.maxPagesPerCall = 2
  await writeFile(options.config.doc.office.kit, '')
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } }).png().toBuffer()
  let failBatch = false
  const run = async (command, args, opts) => {
    envs.push({ program: basename(args[0]), cwd: opts.cwd, env: opts.env })
    if (basename(args[0]) !== 'office-worker.mjs') return runProcess(command, args, opts)
    const { pages, outputDir } = JSON.parse(args[3])
    rendered.push(pages)
    if (failBatch && pages.length > 1) return { stdout: JSON.stringify({ error: 'output-too-large', message: 'PNG batch exceeds maxOutputBytes.' }) }
    await mkdir(outputDir)
    const images = []
    for (const page of pages) {
      const path = join(outputDir, page + '.png')
      await writeFile(path, png)
      images.push({ page, path })
    }
    return { stdout: JSON.stringify({ result: { images } }) }
  }
  const recognized = [], sorted = pages => [...pages].sort((a, b) => a - b) // 各页同时识别，先后不固定
  const ocr = { async readPage(path, { page }) {
    assert.deepEqual(await readFile(path), png)
    recognized.push(page)
    return { engine: 'fixture', width: 8, height: 8, complete: true, lines: [{ text: 'search marker' }] }
  } }
  const docs = createDocs({ ...options, sharp, run, ocr })
  const first = await docs.find(file, 'marker', { images: false }, {})
  assert.match(first.lines.join(' '), /尚有 1 页待识别/)
  assert.deepEqual(rendered, [[2,3]])
  assert.deepEqual(sorted(recognized), [2,3])
  const second = await docs.find(file, 'marker', { images: false }, {})
  assert.deepEqual(second.ui.hits.items.map(item => item.anchor), ['p2','p3','p4'])
  assert.deepEqual(rendered, [[2,3],[4]])
  assert.deepEqual(sorted(recognized), [2,3,4])
  assert.deepEqual(new Set(envs.map(({ program }) => program)), new Set(['pdfjs-worker.mjs','office-worker.mjs']))
  for (const { cwd, env } of envs) {
    assert.ok(env.SystemRoot)
    assert.equal(env.WINDIR, env.SystemRoot)
    assert.equal(env.PATH, win32.join(env.SystemRoot, 'System32'))
    assert.equal(env.HOME, cwd)
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  }
  failBatch = true
  rendered.length = 0
  recognized.length = 0
  const recovered = await createDocs({ ...options, sharp, run, ocr }).find(file, 'marker', { images: false }, {})
  assert.deepEqual(rendered[0], [2,3])
  assert.deepEqual(sorted(rendered.slice(1).flat()), [2,3])
  assert.deepEqual(sorted(recognized), [2,3])
  assert.deepEqual(recovered.ui.hits.items.map(item => item.anchor), ['p2','p3'])
})

test('Windows PDF 整批渲染失败时退回逐页，取消不算失败', async t => {
  const options = await setup(t), path = sample('mixed'), expected = join(options.tmpDir, 'page.png'), calls = []
  const office = { async renderImages(_path, { pages, maxInputBytes }) {
    calls.push(pages)
    assert.equal(maxInputBytes, 2 * 1024 ** 3)
    if (pages.length > 1) throw new LookError('too_large', 'PNG batch exceeds maxOutputBytes.')
    return { images: [{ page: pages[0], path: expected }] }
  } }
  const pdf = createPdf({ ...options, office })
  await pdf.prefetch(path, [1,2,3])
  assert.equal(await pdf.renderPage(path, 2), expected)
  assert.deepEqual(calls, [[1,2,3],[2]])
  const stopped = new AbortController(), reason = Error('取消样张')
  stopped.abort(reason)
  await assert.rejects(pdf.prefetch(path, [1,3], { signal: stopped.signal }), error => error === reason)
})

test('Windows PDF 的内存上限随文件大小放宽，总量不超过 2 GiB', async t => {
  const options = await setup(t), limits = []
  const run = async (command, args) => {
    limits.push(Number(args.at(-1)))
    return { stdout: JSON.stringify({ result: { error: 'unsupported', message: '只看上限' } }) }
  }
  const small = sample('mixed'), huge = join(options.tmpDir, 'sparse.pdf')
  await writeFile(huge, '')
  await truncate(huge, 3 * 1024 ** 3)
  for (const file of [small, huge]) await assert.rejects(createPdf({ ...options, run }).open(file), { code: 'unsupported' })
  assert.deepEqual(limits, [512 * 1024 ** 2 + (await stat(small)).size, 2 * 1024 ** 3])
})
