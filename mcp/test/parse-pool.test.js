import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createParsePool } from '../../lib/look/parse-pool.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { createSheets } from '../../lib/look/doc/sheets.js'
import { createWord } from '../../lib/look/doc/word.js'
import { readPage } from '../../lib/look/web/extract.js'
import { createLadder } from '../../lib/look/web/ladder.js'
import { windowsZip } from './fixtures/doc/windows-zip.js'

/** 只在测试里用的任务脚本：busy 一直占用线程，text 返回收到的内容和线程编号。 */
const script = new URL('data:text/javascript,' + encodeURIComponent(`
  import { parentPort, threadId } from 'node:worker_threads'
  parentPort.on('message', ({ task, input }) => {
    if (task === 'busy') for (;;);
    if (task === 'crash') process.exit(1)
    parentPort.postMessage({ value: { input, thread: threadId } })
  })`))

/** work 进行期间每 5 毫秒一次的计时最多晚了多少毫秒。 */
/** 运行 work，返回主线程最长停顿和总用时。在主线程解析时，最长停顿接近总用时，因此用总用时的四分之一作上限，机器快慢不影响结果。 */
async function longestPause(work) {
  const started = performance.now()
  let last = started, longest = 0
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last - 5); last = now }, 5)
  try {
    const value = await work(), total = performance.now() - started
    return { value, longest, total }
  } finally { clearInterval(timer) }
}
const assertResponsive = ({ longest, total }) => assert.ok(longest < Math.max(250, total / 4), `主线程最长停顿 ${Math.round(longest)} 毫秒，总用时 ${Math.round(total)} 毫秒`)

async function folder(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-parse-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('取消和超时立即终止正在解析的线程，之后的任务用新线程；空闲线程先复用再退出', async () => {
  const pool = createParsePool({ workers: 1, idleMs: 200, script })
  const controller = new AbortController(), started = performance.now()
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(pool('busy', {}, { signal: controller.signal }), { name: 'AbortError' })
  await assert.rejects(pool('busy', {}, { timeoutMs: 50 }), error => error.parseTimeout === true && /0\.05 秒/.test(error.message))
  assert.ok(performance.now() - started < 20000)
  const first = await pool('text', { a: 1 }), second = await pool('text', { a: 2 })
  assert.deepEqual([first.input, second.input], [{ a: 1 }, { a: 2 }])
  assert.equal(second.thread, first.thread)
  await delay(600)
  assert.notEqual((await pool('text', {})).thread, first.thread)
  await assert.rejects(pool('crash', {}), { code: 'unsupported' })
  assert.deepEqual((await pool('text', { a: 3 })).input, { a: 3 })
})

test('线程都在使用时排队，排队期间取消的不再执行', async () => {
  const pool = createParsePool({ workers: 1, script })
  const busy = new AbortController(), waiting = new AbortController()
  const running = pool('busy', {}, { signal: busy.signal }), cancelled = pool('text', {}, { signal: waiting.signal }), next = pool('text', { a: 1 })
  waiting.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  busy.abort()
  await assert.rejects(running, { name: 'AbortError' })
  assert.deepEqual((await next).input, { a: 1 })
})

test('解析报错保留错误码和说明', async t => {
  const path = join(await folder(t), 'bad.docx')
  await writeFile(path, windowsZip([{ name: 'word/document.xml', data: '<w:document xmlns:w="w"/>' }]))
  const config = createConfig(Schema).resolveConfig({})
  await assert.rejects(createWord({ config }).open(path), { name: 'LookError', code: 'unsupported', message: 'Word 文档缺少正文' })
  await assert.rejects(createWord({ config }).open(join(path, '..', 'missing.docx')), { code: 'ENOENT' })
})

/** 正文前后各有一段导航和页脚；段落越多，识别正文的时间越长。 */
const webPage = paragraphs => '<html lang="zh"><head><title>海岸笔记</title></head><body><nav>导航里的无关文字</nav><article>'
  + Array.from({ length: paragraphs }, (_, n) => `${n % 8 ? '' : `<h2>第 ${n / 8 + 1} 节</h2>`}<p>第 ${n + 1} 段的正文里有<a href="/a${n}">链接</a>和<b>加粗的文字</b>，长度足够算作正文，后面还有更多描述。</p>`).join('')
  + '<script>const hidden = "脚本内容"</script></article><footer>页脚里的无关文字</footer></body></html>'

function ladder(html, web = {}) {
  const config = createConfig(Schema).resolveConfig({ web })
  return createLadder({ config, siteMemory: { startRung: async () => undefined, remember: async () => {} }, ego: { usable: () => false }, chrome: {},
    fetcher: { get: async url => ({ status: 200, url, contentType: 'text/html', html, redirects: [] }) } })
}

test('提取大网页期间主线程照常响应，并可以随时取消', async () => {
  const html = webPage(3000)
  const { value, ...pause } = await longestPause(() => ladder(html).read('https://example.com/a'))
  assert.equal(value.page.sections.length, 375)
  assert.doesNotMatch(value.page.text, /无关文字|脚本内容/)
  assert.deepEqual(value.warnings, [])
  assertResponsive(pause)
  const controller = new AbortController(), started = performance.now()
  setTimeout(() => controller.abort(), 100)
  await assert.rejects(ladder(html).read('https://example.com/a', { signal: controller.signal }), { name: 'AbortError' })
  assert.ok(performance.now() - started < Math.max(1000, pause.total / 2))
})

test('超过识别时限时改取整页文字并写明，保留小节、图片和访问限制的判断', async () => {
  const input = { html: webPage(16).replace('</article>', '<h3>插图</h3><img src="/a.png" alt="海岸"><p hidden>隐藏的文字</p></article>'), url: 'https://example.com/a', status: 200, minTextChars: 200 }
  const { page, classified } = await readPage({ ...input, plain: true })
  assert.deepEqual(classified, { ok: true })
  assert.equal(page.title, '海岸笔记'); assert.equal(page.lang, 'zh')
  assert.deepEqual(page.sections.map(section => [section.id, section.level, section.heading]), [['sec1', 0, '正文'], ['sec2', 2, '第 1 节'], ['sec3', 2, '第 2 节'], ['sec3.1', 3, '插图']])
  assert.deepEqual(page.images, [{ id: 'img1', src: 'https://example.com/a.png', alt: '海岸', section: 'sec3.1' }])
  assert.match(page.text, /导航里的无关文字[\s\S]*第 16 段的正文里有链接和加粗的文字/)
  assert.doesNotMatch(page.text, /脚本内容|隐藏的文字/)
  assert.match(page.markdown, /^### 插图$/m)
  assert.equal((await readPage({ ...input, html: '<body><input type="password"></body>', plain: true })).classified.reason, 'login')
})

test('读取流程在识别超时后改用整页文字，结果写明原因和配置项', async t => {
  // 识别正文和取整页文字使用同一个时限。接管这个时长的定时器，只让第一个（识别正文）到期，结果与两步各要多久无关。
  const seconds = 617, real = globalThis.setTimeout
  let limits = 0
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms !== seconds * 1000) return real(callback, ms, ...args)
    if (++limits === 1) queueMicrotask(callback)
    return real(() => {}, 0)
  })
  const result = await ladder(webPage(16), { extractTimeoutSeconds: seconds }).read('https://example.com/a')
  assert.equal(result.kind, 'page')
  assert.equal(limits, 2, '识别正文和取整页文字各设一次时限')
  assert.match(result.warnings.join(''), /617 秒内未能识别正文范围（web\.extractTimeoutSeconds）/)
  assert.match(result.page.text, /导航里的无关文字[\s\S]*第 16 段的正文/)
})

test('大工作簿分批交给主线程，格子、合并范围和查找结果不变', async t => {
  const path = join(await folder(t), 'big.xlsx'), rows = 12000
  const sheet = '<worksheet><sheetData>' + Array.from({ length: rows }, (_, n) => `<row r="${n + 1}">${['A', 'B', 'C', 'D'].map(col => `<c r="${col}${n + 1}" t="inlineStr"><is><t>${col}-${n + 1}</t></is></c>`).join('')}</row>`).join('') + '</sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells></worksheet>'
  await writeFile(path, windowsZip([
    { name: 'xl/workbook.xml', data: '<workbook xmlns:r="r"><sheets><sheet name="数据" sheetId="1" r:id="r1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="r1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]))
  const config = createConfig(Schema).resolveConfig({})
  const { value: doc, ...pause } = await longestPause(() => createSheets({ config }).open(path))
  assert.equal(Object.keys(doc.meta.sheets[0].cells).length, rows * 4)
  assert.equal(doc.meta.sheets[0].cells['D' + rows], 'D-' + rows)
  assert.deepEqual(doc.meta.sheets[0].merges, ['A1:B1'])
  assertResponsive(pause)
})

test('大文本在解析线程里查看和查找，不写缓存；改写后读到新内容', async t => {
  const dir = await folder(t), path = join(dir, 'big.log')
  const config = createConfig(Schema).resolveConfig({ cache: { dir: join(dir, 'cache') } })
  const cache = { get: async () => assert.fail('不应读取缓存'), put: async () => assert.fail('不应写入缓存') }
  const docs = createDocs({ config, cache, tmpDir: dir, entry: 'mcp' })
  const file = async () => { const info = await stat(path); return { path, realPath: path, originalPath: path, size: info.size, mtimeMs: info.mtimeMs } }
  const lines = Array.from({ length: 40000 }, (_, n) => `第 ${n + 1} 行：合成日志，用来检查大文本的读取和查找`)
  await writeFile(path, lines.join('\n'))
  const look = await docs.look(await file(), { target: path })
  assert.match(look.title, /big\.log/)
  assert.equal(look.ui.read[0].route, 'decode')
  const found = await docs.find(await file(), '第 39999 行', { target: path })
  assert.equal(found.ui.hits.items.length, 1)
  const zoom = await docs.zoom(await file(), { kind: 'section', path: [2] }, { target: path })
  assert.match(zoom.material.join(''), /^sec2 /)
  await assert.rejects(docs.zoom(await file(), { kind: 'section', path: [99999] }, { target: path }), { name: 'LookError', code: 'bad_anchor' })
  await writeFile(path, [...lines, '新增的最后一行'].join('\n'))
  assert.equal((await docs.find(await file(), '新增的最后一行', { target: path })).ui.hits.items.length, 1)
})

test('解析线程不继承宿主的启动参数，解析完不阻止进程退出', () => {
  const code = `const { parse } = await import(${JSON.stringify(new URL('../../lib/look/parse-pool.js', import.meta.url).href)});
    console.log(await parse('barrier', { html: '<body><input type="password"></body>', minTextChars: 200 }))`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 60000 })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stdout, 'login\n')
})
