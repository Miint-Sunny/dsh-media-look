/** 使用可移植样张验证 Windows PDF 读取，并记录解析耗时及子进程峰值 RSS。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createPdf } from '../lib/look/doc/pdf.js'
import { runProcess } from '../lib/process.js'
import { existingFile, windowsPrograms } from '../lib/windows.js'

const { values } = parseArgs({ options: { kit: { type: 'string' }, 'text-only': { type: 'boolean' },
  'compare-pdfkit': { type: 'boolean' }, 'save-preview': { type: 'string' } } })
assert.ok(!values['compare-pdfkit'] || process.platform === 'darwin', '--compare-pdfkit 需要 macOS')
assert.ok(!(values.kit && values['text-only']), '--kit 和 --text-only 只能指定一个')
assert.ok(!values.kit || isAbsolute(values.kit), '--kit 必须是套件入口的绝对路径')

const scratch = await realpath(await mkdtemp(join(tmpdir(), 'media look PDF 中文 ')))
const input = join(scratch, '合成 PDF 样张'), pdfjsDir = join(scratch, '插件 PDF.js #资源')
const suite = fileURLToPath(new URL('../mcp/test/fixtures/doc/windows-pdf/', import.meta.url))
const assets = fileURLToPath(new URL('../lib/vendor/pdfjs/', import.meta.url))
const kit = values['text-only'] ? '' : values.kit ?? (process.platform === 'win32' ? windowsPrograms({
  env: process.env, execPath: process.execPath, resourcesPath: process.resourcesPath, exists: existingFile,
}).kit : '')
const config = {
  doc: { maxPages: 1000, renderDpi: 72, office: { kit, timeoutSeconds: 45 } },
  look: { image: { maxInputPixels: 2_000_000 } },
  process: { timeoutSeconds: 20, maxOutputMB: 16, killGraceMs: 1000 },
}
const store = {
  async get(key) {
    try { return JSON.parse(await readFile(join(scratch, key + '.json'), 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  },
  put: (key, value) => writeFile(join(scratch, key + '.json'), JSON.stringify(value), { mode: 0o600 }),
}

async function benchmark(name, platform) {
  const realPath = join(input, name + '.pdf')
  const identity = createHash('sha256').update(await readFile(realPath)).digest('hex')
  let peak, calls, doc
  const run = async (command, args, options) => {
    calls++
    const result = platform === 'darwin'
      ? await runProcess('/usr/bin/time', ['-l', command, ...args], options)
      : await runProcess(command, args, options)
    const bytes = platform === 'darwin'
      ? Number(/(\d+)\s+maximum resident set size/.exec(result.stderr)?.[1])
      : JSON.parse(result.stdout).peakRssBytes
    assert.ok(bytes > 0)
    peak = Math.max(peak ?? 0, bytes)
    return result
  }
  const samples = []
  for (const mode of ['first', 'uncached', 'cached']) {
    peak = null
    calls = 0
    const reader = createPdf({ config, platform, tmpDir: scratch, pdfjsDir, store: mode === 'uncached' ? undefined : store, run })
    const start = performance.now()
    doc = await reader.open({ realPath, identity })
    samples.push({ mode, ms: Number((performance.now() - start).toFixed(2)), peakRssBytes: peak, parserCalls: calls })
  }
  assert.equal(samples[2].parserCalls, 0)
  assert.ok(samples[0].parserCalls > 0 && samples[1].parserCalls > 0)
  return { name, platform, pages: doc.meta.pages, doc, samples }
}

async function pngInfo(path) {
  const bytes = await readFile(path)
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length }
}

const renders = []
const runOffice = (command, args, options) => {
  if (args[2] === 'images') {
    const { pages, dpi } = JSON.parse(args[3])
    renders.push({ pages, dpi })
  }
  return runProcess(command, args, options)
}

/** 一页空白加一个没有引用的大流对象，用来试超过 Kit 默认 64 MiB 的文件。 */
function paddedPdf(bytes) {
  const chunks = [], offsets = []
  let length = 0
  const push = chunk => { chunks.push(chunk); length += chunk.length }
  push(Buffer.from('%PDF-1.7\n'))
  for (const [number, body] of [[1, '<</Type/Catalog/Pages 2 0 R>>'], [2, '<</Type/Pages/Count 1/Kids[3 0 R]>>'], [3, '<</Type/Page/Parent 2 0 R/MediaBox[0 0 150 90]>>']]) {
    offsets.push(length)
    push(Buffer.from(number + ' 0 obj\n' + body + '\nendobj\n'))
  }
  offsets.push(length)
  push(Buffer.from('4 0 obj\n<</Length ' + bytes + '>>\nstream\n'))
  push(Buffer.alloc(bytes, 0x20))
  push(Buffer.from('\nendstream\nendobj\n'))
  const xref = length, rows = offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')
  push(Buffer.from('xref\n0 5\n0000000000 65535 f \n' + rows + 'trailer\n<</Size 5/Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF\n'))
  return Buffer.concat(chunks)
}

const checks = []
let office
try {
  await cp(suite, input, { recursive: true })
  await cp(assets, pdfjsDir, { recursive: true })
  const require = createRequire(pathToFileURL(join(pdfjsDir, 'pdf.min.mjs')))
  let canvasAvailable
  try { canvasAvailable = Boolean(require.resolve('@napi-rs/canvas')) }
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; canvasAvailable = false }

  const mixed = await benchmark('mixed', 'win32')
  const many = await benchmark('many', 'win32')
  checks.push(mixed, many)
  assert.equal(mixed.pages, 3)
  assert.deepEqual(mixed.doc.parts.map(p => p.text), ['alpine 45\n文字标记', '', '∫∑∞'])
  assert.equal(mixed.doc.meta.author, 'Media Look Fixture')
  assert.deepEqual(mixed.doc.meta.sizes, [[612,792],[150,90],[120,180]])
  assert.deepEqual(mixed.doc.meta.needsOcr, [2])
  assert.deepEqual(mixed.doc.meta.mathPages, [3])
  assert.deepEqual(mixed.doc.outline, [{anchor:'p1',label:'正文',level:1},{anchor:'p2',label:'扫描附录',level:2}])
  assert.equal(many.pages, 500)
  assert.equal(many.doc.parts.length, 500)
  assert.match(many.doc.parts.at(-1).text, /Synthetic page 0500/)
  if (values['compare-pdfkit']) {
    const mac = await benchmark('mixed', 'darwin'), macMany = await benchmark('many', 'darwin')
    assert.deepEqual(mac.doc, mixed.doc)
    assert.deepEqual(macMany.doc, many.doc)
    checks.push(mac, macMany)
  }

  if (kit) {
    const { createOffice } = await import('../lib/look/doc/office.js')
    office = createOffice({ config, run: runOffice, tmpDir: scratch, platform: 'win32', windowsTempRoot: scratch })
  }
  const pdf = createPdf({ config, platform: 'win32', tmpDir: scratch, pdfjsDir, office })
  for (const [name, code, message] of [
    ['locked','encrypted',/PDF 已加密/], ['owner-only','encrypted',/禁止复制/],
    ['truncated','unsupported',/无法读取/], ['zero','unsupported',/没有可读取的页面/],
  ]) await assert.rejects(pdf.open(join(input, name + '.pdf')), { code, message })
  await assert.rejects(pdf.renderPage(join(input, 'large-page.pdf'), 1), { code: 'too_large' })
  const mixedPath = join(input, 'mixed.pdf')
  let rendered, poster
  if (office) {
    const png = await pdf.renderPage(mixedPath, 2)
    rendered = await pngInfo(png)
    assert.deepEqual([rendered.width, rendered.height], [150,90])
    if (values['save-preview']) await cp(png, resolve(values['save-preview']), { force: false, errorOnExist: true })

    const posterPath = join(input, 'poster.pdf'), start = renders.length
    await pdf.prefetch(posterPath, [1,2,3])
    for (const page of [2,3]) {
      const { width, height } = await pngInfo(await pdf.renderPage(posterPath, page))
      assert.deepEqual([width,height], [150,90])
    }
    assert.deepEqual(renders.slice(start), [{ pages: [2,3], dpi: 72 }])
    poster = await pngInfo(await pdf.renderPage(posterPath, 1))
    assert.deepEqual(renders.at(-1), { pages: [1], dpi: 35 })
    assert.ok(poster.width * poster.height <= config.look.image.maxInputPixels)

    const overKitDefault = join(input, 'over-64mib.pdf')
    await writeFile(overKitDefault, paddedPdf(70 * 1024 ** 2))
    const padded = await pngInfo(await pdf.renderPage(overKitDefault, 1))
    assert.deepEqual([padded.width, padded.height], [150,90])
  } else {
    await assert.rejects(pdf.renderPage(mixedPath, 2), { code: 'unavailable', message: /doc\.office\.kit.*页面图片/ })
  }
  const offline = createPdf({ config: { ...config, offlineOnly: true }, platform: 'win32', tmpDir: scratch, pdfjsDir, office })
  assert.match((await offline.open(mixedPath)).parts[0].text, /文字标记/)
  await assert.rejects(offline.renderPage(mixedPath, 2), { code: 'unavailable', message: /仅本地处理/ })

  console.log(JSON.stringify({ ok: true, runtime: process.versions.electron ? 'Electron ' + process.versions.electron : 'Node',
    node: process.versions.node, canvasAvailable, rendered: rendered ?? null, poster: poster ?? null, renders,
    benchmarks: checks.map(({ doc: _doc, ...item }) => item),
  }, null, 2))
} finally {
  await office?.close()
  await rm(scratch, { recursive: true, force: true })
}
