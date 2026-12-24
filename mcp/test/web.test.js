import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { cacheKey } from '../../lib/cache.js'
import { parseAnchor } from '../../lib/look/anchor.js'
import { createPathGuard } from '../../lib/look/paths.js'
import { createWeb } from '../../lib/look/web/index.js'

const url = 'https://example.com/a'
const stamp = Date.parse('2026-11-03T08:00:00Z')
const readableHtml = '<!doctype html><html><head><title>示例文章</title></head><body><article><p>' + '这里记录海风与潮汐，每次测量都沿用相同方法。'.repeat(20) + '</p></article></body></html>'
const png = (width = 80, height = 60, color = '#ff0000') => sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer()
const page = () => ({
  title: '示例文章', site: 'example.com', byline: '记录者', published: '2026-11-01', lang: 'zh-CN', chars: 1200,
  markdown: '## 小节一\n\n第一节正文。\n\n## 小节二\n\n第二节正文。', text: '第一节正文。第二节正文。',
  sections: [
    { id: 'sec1', level: 2, heading: '小节一', text: '第一节记录海风。', images: [] },
    { id: 'sec2', level: 2, heading: '小节二', text: '第二节记录潮汐。', images: ['img1'] },
    { id: 'sec2.1', level: 3, heading: '小节二点一', text: '这段详细记录 Coast 与潮汐的关系。', images: ['img2'] },
    { id: 'sec3', level: 2, heading: '小节三', text: '最后一节继续记录海风。', images: [] },
  ],
  images: [
    { id: 'img1', src: 'https://example.com/one.png', alt: '海边照片', section: 'sec2' },
    { id: 'img2', src: 'https://example.com/two.png', alt: '潮汐照片', section: 'sec2.1' },
  ],
})

async function setup(t, options = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media-look-web-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = createConfig(Schema).resolveConfig({ deniedPaths: [], ...options.config })
  const records = new Map(), calls = { ladder: [], fetch: [], chrome: [], artifacts: [] }
  let clock = stamp
  const ladder = { async read(target, scope) {
    calls.ladder.push({ target, scope })
    scope.progress?.({ stage: 'web', rung: 'chrome' })
    if (options.read) return options.read(target, scope)
    return { kind: 'page', page: options.page ?? page(), rung: 'chrome', attempts: [{ rung: 'direct', ok: false, reason: 'http_403', ms: 1 }, { rung: 'chrome', ok: true, ms: 2 }], url: options.finalUrl ?? target, fetchedAt: clock }
  } }
  const fetcher = { async get(target, args) {
    calls.fetch.push({ target, args })
    return options.get ? options.get(target, args) : { status: 200, url: target, contentType: 'image/png', body: await png() }
  } }
  const chrome = { async render(target, args) {
    calls.chrome.push({ target, args })
    return options.render ? options.render(target, args) : { status: 200, url: target, html: readableHtml, title: '示例文章', screenshot: await png(200, 200) }
  } }
  const cache = { async get(key) { return records.get(key) }, async put(key, value) { records.set(key, structuredClone(value)) } }
  const io = { root: dir, async saveArtifact(hash, name, bytes) {
    const path = join(dir, 'media', hash, name)
    await mkdir(join(dir, 'media', hash), { recursive: true })
    await writeFile(path, bytes)
    calls.artifacts.push({ hash, name, path })
    return path
  }, ...(options.io ?? {}) }
  const web = createWeb({ config, ladder, fetcher, chrome: options.noChrome ? undefined : chrome, cache, io, sharp, run: async () => { throw Error('不应运行 sips') }, tmpDir: join(dir, 'tmp'), now: () => clock, readCookies: options.readCookies })
  const args = { target: url, guardWrite: async path => path }
  return { dir, config, web, args, records, calls, tick: ms => { clock += ms } }
}

const material = result => result.material.join('\n')
const lines = result => result.lines.join('\n')

test('look 给标题、读取级别、目录、正文、图片位置和可照抄的下一步，默认不返回图', async t => {
  const { web, args, calls } = await setup(t)
  const result = await web.look(url, args)
  assert.equal(result.title, '【网页】示例文章｜example.com｜约 1200 字')
  assert.match(lines(result), /无头 Chrome/)
  assert.match(lines(result), /直接请求.*HTTP 403/)
  assert.match(lines(result), /2026-11-03T08:00:00/)
  assert.match(material(result), /记录者/)
  assert.match(material(result), /2026-11-01/)
  assert.match(material(result), /sec2\.1 小节二点一/)
  assert.match(material(result), /\[sec1\].*第一节记录海风/)
  assert.match(material(result), /img2（在 sec2\.1）：潮汐照片/)
  assert.ok(result.next.includes("look_zoom(target='https://example.com/a', at='sec2')"))
  assert.ok(result.next.some(step => step.includes("at='img1'")))
  assert.ok(result.next.some(step => step.includes('look_find(')))
  assert.deepEqual(result.images, [])
  assert.equal(calls.chrome.length, 0)
})

test('长文只节选预算内素材，并说明遗漏字数和后续小节', async t => {
  const long = page()
  long.sections[0].text = '潮汐'.repeat(800)
  const { web, args } = await setup(t, { page: long, config: { look: { budget: { textChars: 500 } } } })
  const result = await web.look(url, args)
  assert.ok(material(result).length <= 500)
  assert.match(material(result), /\[sec1\]/)
  assert.match(lines(result), /还有 \d+ 字未返回/)
  assert.match(lines(result), /look_zoom\(.*at='sec1'/)
})

test('巨量目录、图片说明和元数据也受总素材预算约束，仍保留正文节选', async t => {
  const huge = page()
  huge.byline = '名字'.repeat(1000)
  huge.sections = Array.from({ length: 1000 }, (_, i) => ({ id: `sec${i + 1}`, level: 2, heading: `章节${i + 1}`.repeat(50), text: '正文内容。'.repeat(50), images: [] }))
  huge.images = Array.from({ length: 1000 }, (_, i) => ({ id: `img${i + 1}`, src: 'https://example.com/image.png', alt: '图片说明'.repeat(100), section: 'sec1' }))
  const { web, args } = await setup(t, { page: huge, config: { look: { budget: { textChars: 500 } } } })
  const result = await web.look(url, args)
  assert.ok(material(result).length <= 500)
  assert.match(material(result), /\[sec1\].*正文内容/)
  assert.ok(result.next.length <= 5)
})

test('sec2.1 放大只给该节正文和该节图片', async t => {
  const { web, args } = await setup(t)
  const result = await web.zoom(url, parseAnchor('sec2.1'), args)
  assert.match(material(result), /Coast 与潮汐/)
  assert.match(material(result), /img2/)
  assert.doesNotMatch(material(result), /第一节记录|img1/)
  assert.deepEqual(result.images, [])
})

test('找不到的章节和图片位置报 bad_anchor 并给出已有数量', async t => {
  const { web, args } = await setup(t)
  await assert.rejects(web.zoom(url, parseAnchor('img9'), args), error => error.code === 'bad_anchor' && /2 张/.test(error.message))
  await assert.rejects(web.zoom(url, parseAnchor('sec9'), args), { code: 'bad_anchor' })
  await assert.rejects(web.zoom(url, parseAnchor('p3'), args), { code: 'bad_anchor' })
})

test('img2 下载真实图片并按图像预算导出，临时文件最后删除', async t => {
  const { web, args, calls, dir } = await setup(t, { get: async (target) => ({ status: 200, url: target, contentType: 'image/png', body: await png(4000, 3000) }) })
  const result = await web.zoom(url, parseAnchor('img2'), args)
  assert.equal(calls.fetch[0].target, 'https://example.com/two.png')
  assert.ok(calls.fetch[0].args.maxBytes > 0)
  assert.equal(result.images.length, 1)
  assert.ok(result.images[0].width <= 1568)
  assert.ok(result.images[0].width * result.images[0].height <= 1600000)
  assert.equal((await sharp(result.images[0].data).metadata()).format, 'png')
  assert.deepEqual(await readdir(join(dir, 'tmp')), [])
})

test('图片响应类型、文件大小和输入像素上限都校验', async t => {
  const wrong = await setup(t, { get: async () => ({ status: 200, url, contentType: 'text/html', body: Buffer.from('<h1>login</h1>') }) })
  await assert.rejects(wrong.web.zoom(url, parseAnchor('img1'), wrong.args), { code: 'unsupported' })
  const large = await setup(t, { config: { look: { image: { maxInputMB: 0.001 } } }, get: async () => ({ status: 200, url, contentType: 'image/png', body: Buffer.alloc(2000) }) })
  await assert.rejects(large.web.zoom(url, parseAnchor('img1'), large.args), { code: 'too_large' })
  const pixels = await setup(t, { config: { look: { image: { maxInputPixels: 100 } } } })
  await assert.rejects(pixels.web.zoom(url, parseAnchor('img1'), pixels.args), { code: 'too_large' })
})

test('截图按全页相对区域裁剪，第二次放大复用截图', async t => {
  const red = await png(200, 60, '#ff0000')
  const blue = await png(200, 140, '#0000ff')
  const screenshot = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#000000' } }).composite([{ input: red, top: 0, left: 0 }, { input: blue, top: 60, left: 0 }]).png().toBuffer()
  const { web, args, calls } = await setup(t, { render: async () => ({ status: 200, url, html: readableHtml, screenshot }) })
  const result = await web.zoom(url, parseAnchor('@0,0,1,0.3'), args)
  const raw = await sharp(result.images[0].data).raw().toBuffer()
  assert.deepEqual([...raw.subarray(0, 3)], [255, 0, 0])
  assert.equal(result.images[0].anchor, '@0,0,1,0.3')
  await web.zoom(url, parseAnchor('@0,0.3,1,0.7'), args)
  assert.equal(calls.chrome.length, 1)
  assert.equal(calls.chrome[0].args.screenshot, true)
  assert.ok(calls.artifacts.some(row => row.name.endsWith('.png')))
})

test('狭长截图区域返回全区域缩略图和分段，位置仍指向原始全页', async t => {
  const { web, args, config } = await setup(t, { render: async () => ({ status: 200, url, html: readableHtml, screenshot: await png(100, 1600) }) })
  const result = await web.zoom(url, parseAnchor('@0,0.25,1,0.5'), args)
  assert.ok(result.images.length > 1 && result.images.length <= config.look.budget.zoomImages)
  assert.equal(result.images[0].anchor, '@0,0.25,1,0.5')
  for (const image of result.images) {
    const anchor = parseAnchor(image.anchor)
    assert.ok(anchor.region.y >= 0.25 && anchor.region.y + anchor.region.h <= 0.751)
    assert.ok(image.width * image.height <= config.look.image.maxPixels)
  }
})

test('不能看图的模型请求图片或截图时不进行额外下载', async t => {
  const { web, args, calls } = await setup(t)
  await assert.rejects(web.zoom(url, parseAnchor('img1'), { ...args, images: false }), { code: 'unsupported' })
  await assert.rejects(web.zoom(url, parseAnchor('@0,0,1,1'), { ...args, images: false }), { code: 'unsupported' })
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.chrome.length, 0)
})

test('find 不分大小写，返回小节及前后文，最多八处', async t => {
  const value = page()
  value.sections[0].text = '前'.repeat(80) + 'CoAsT' + '后'.repeat(80)
  value.sections[1].text = 'coast '.repeat(12)
  const { web, args } = await setup(t, { page: value })
  const result = await web.find(url, 'coast', args)
  assert.match(material(result), /\[sec1\]/)
  assert.match(material(result), /CoAsT/)
  assert.doesNotMatch(material(result), new RegExp('前'.repeat(61)))
  assert.equal((material(result).match(/\[sec/g) ?? []).length, 8)
  assert.ok(result.next.some(step => step.includes("at='sec1'")))
  await assert.rejects(web.find(url, ' ', args), { code: 'bad_anchor' })
})

test('网页缓存按原始 URL 键保存，60 分钟内复用，过期重读', async t => {
  const { web, args, calls, records, tick } = await setup(t, { finalUrl: 'https://example.com/final' })
  await web.look(url, args)
  const key = cacheKey(createHash('sha256').update(url).digest('hex'), 'web-page', { url })
  assert.equal(records.get(key).url, 'https://example.com/final')
  tick(59 * 60000)
  const cached = await web.look(url, args)
  assert.equal(calls.ladder.length, 1)
  assert.match(lines(cached), /2026-11-03T08:00:00/)
  tick(60000)
  await web.look(url, args)
  assert.equal(calls.ladder.length, 2)
})

test('仅本地处理仍能查看未过期的网页正文，缓存过期后不联网', async t => {
  const { web, config, args, calls, tick } = await setup(t)
  const initial = await web.look(url, args)
  config.offlineOnly = true
  tick(1000)
  const hit = await web.look(url, args)
  assert.equal(hit.ui.cache.hit, true)
  assert.match(material(hit), /记录海风/)
  assert.equal(material(hit), material(initial))
  tick(config.web.cacheMinutes * 60000)
  await assert.rejects(web.look(url, args), { code: 'blocked_url' })
  assert.equal(calls.ladder.length, 1)
  assert.equal(calls.chrome.length + calls.fetch.length, 0)
})

test('dryRun 不触发网页请求、图片下载或浏览器', async t => {
  const { web, args, calls } = await setup(t)
  const result = await web.look(url, { ...args, dryRun: true })
  assert.equal(result.kind, 'probe')
  assert.match(lines(result), /未发送网页请求/)
  assert.equal(calls.ladder.length + calls.chrome.length + calls.fetch.length, 0)
})

test('取消信号和进度传到梯子，取消后不开始请求', async t => {
  const controller = new AbortController(), progress = []
  const { web, args, calls } = await setup(t)
  await web.look(url, args, { signal: controller.signal, progress: value => progress.push(value) })
  assert.equal(calls.ladder[0].scope.signal, controller.signal)
  assert.deepEqual(progress, [{ stage: 'web', rung: 'chrome' }])
  controller.abort()
  await assert.rejects(web.look(url, args, { signal: controller.signal }), { name: 'AbortError' })
})

test('网页 fetch 排他写入 Markdown 和同名 PNG，已有文件不覆盖', async t => {
  const { web, args, dir } = await setup(t)
  const saveTo = join(dir, 'article.md')
  const result = await web.fetch(url, { ...args, saveTo })
  assert.equal(await readFile(saveTo, 'utf8'), page().markdown)
  assert.equal((await sharp(await readFile(join(dir, 'article.png'))).metadata()).format, 'png')
  assert.match(lines(result), /article\.md/)
  await assert.rejects(web.fetch(url, { ...args, saveTo }), { code: 'not_file' })
  assert.equal(await readFile(saveTo, 'utf8'), page().markdown)
})

test('同名 PNG 已存在时清理本次 Markdown，保留原有 PNG', async t => {
  const { web, args, dir } = await setup(t)
  await writeFile(join(dir, 'article.png'), '原图')
  await assert.rejects(web.fetch(url, { ...args, saveTo: join(dir, 'article.md') }), { code: 'not_file' })
  await assert.rejects(readFile(join(dir, 'article.md')), { code: 'ENOENT' })
  assert.equal(await readFile(join(dir, 'article.png'), 'utf8'), '原图')
})

test('保存位置由 guardWrite 校验，PNG 位置也要校验且失败不留下文件', async t => {
  const { web, args, dir } = await setup(t)
  const seen = []
  const guardWrite = async path => { seen.push(path); if (path.endsWith('.png')) throw Object.assign(Error('禁止截图路径'), { code: 'denied' }); return path }
  await assert.rejects(web.fetch(url, { ...args, saveTo: join(dir, 'article.md'), guardWrite }), { code: 'denied' })
  assert.deepEqual(seen, [join(dir, 'article.md'), join(dir, 'article.png')])
  await assert.rejects(readFile(join(dir, 'article.md')), { code: 'ENOENT' })
})

test('没有 saveTo 时 Markdown 和截图存进缓存并给出路径与保留说明', async t => {
  const { web, args, calls } = await setup(t)
  const result = await web.fetch(url, args)
  const md = calls.artifacts.find(row => row.name.endsWith('.md'))
  assert.ok(md)
  assert.equal(await readFile(md.path, 'utf8'), page().markdown)
  assert.match(lines(result), /14 天/)
  assert.ok(lines(result).includes(md.path))
})

test('截图失败仍保存 Markdown，明确说明没有截图且不暴露底层错误', async t => {
  const { web, args, dir } = await setup(t, { render: async () => { throw Error('Cookie=secret-value') } })
  const saveTo = join(dir, 'article.md')
  const result = await web.fetch(url, { ...args, saveTo })
  assert.equal(await readFile(saveTo, 'utf8'), page().markdown)
  assert.match(lines(result), /截图.*(?:失败|未获取|不可用)/)
  assert.doesNotMatch(lines(result), /secret-value/)
})

test('网络图片下载后返回真实图像，PDF 与音视频提示先 fetch', async t => {
  const image = await setup(t, { read: async () => ({ kind: 'file', contentType: 'image/png', url }) })
  const result = await image.web.look(url, image.args)
  assert.match(result.title, /网络图片/)
  assert.ok(result.images[0].data.length > 0)
  assert.match(material(result), /https:\/\/example.com\/a/)
  for (const contentType of ['application/pdf', 'video/mp4', 'audio/mpeg']) {
    const file = await setup(t, { read: async () => ({ kind: 'file', contentType, url }) })
    await assert.rejects(file.web.look(url, file.args), error => error.code === 'not_yet' && /look_fetch/.test(error.message) && (contentType !== 'application/pdf' || /本机/.test(error.message)))
  }
})

test('网络图片概览给出的区域放大调用能继续读取同一个图片链接', async t => {
  const { web, args } = await setup(t, { read: async () => ({ kind: 'file', contentType: 'image/png', url }) })
  const result = await web.zoom(url, parseAnchor('@0.5,0,0.5,0.5'), args)
  assert.equal(result.images[0].anchor, '@0.5,0,0.5,0.5')
  assert.match(result.title, /网络图片/)
  assert.ok(result.images[0].data.length > 0)
})

test('文件 fetch 必须给 saveTo，受下载字节上限约束且不覆盖', async t => {
  const content = Buffer.from('文件内容')
  const { web, args, dir, calls, config } = await setup(t, { read: async () => ({ kind: 'file', contentType: 'application/pdf', url }), get: async () => ({ status: 200, url, contentType: 'application/pdf', body: content }) })
  await assert.rejects(web.fetch(url, args), error => /saveTo/.test(error.message))
  assert.equal(calls.fetch.length, 0)
  const saveTo = join(dir, 'document.pdf')
  await web.fetch(url, { ...args, saveTo })
  assert.deepEqual(await readFile(saveTo), content)
  assert.equal(calls.fetch[0].args.maxBytes, config.web.maxDownloadMB * 1024 * 1024)
  await assert.rejects(web.fetch(url, { ...args, saveTo }), { code: 'not_file' })
  assert.deepEqual(await readFile(saveTo), content)
})

test('独立下载遇到失败状态或超过上限时不创建目标文件', async t => {
  for (const response of [{ status: 403, url, contentType: 'application/pdf', body: Buffer.from('denied') }, { status: 200, url, contentType: 'application/pdf', body: Buffer.alloc(2000) }]) {
    const { web, args, dir } = await setup(t, { config: { web: { maxDownloadMB: 0.001 } }, read: async () => ({ kind: 'file', contentType: 'application/pdf', url }), get: async () => response })
    const saveTo = join(dir, 'result.pdf')
    await assert.rejects(web.fetch(url, { ...args, saveTo }))
    await assert.rejects(readFile(saveTo), { code: 'ENOENT' })
  }
})

test('网页的巨长标题和站点名不能从结果标题绕过文字预算', async t => {
  const value = page()
  value.title = '长标题'.repeat(20000)
  value.site = '长站点'.repeat(20000)
  const { web, args, config } = await setup(t, { page: value, noChrome: true, config: { look: { budget: { textChars: 500 } } } })
  const looked = await web.look(url, args)
  const fetched = await web.fetch(url, args)
  assert.ok(looked.title.length <= config.look.budget.textChars)
  assert.ok(fetched.title.length <= config.look.budget.textChars)
})

test('截图失败的原因分得出安全限制、超出大小和网络问题，只有网络问题和超时才建议重试', async t => {
  const cases = [
    [Object.assign(new Error('x'), { code: 'blocked_url' }), /截图未获取：浏览器的请求被安全限制拦截/, false],
    [Object.assign(new Error('x'), { code: 'too_large' }), /截图未获取：页面或截图超过大小上限/, false],
    [Object.assign(new Error('x'), { code: 'fetch_failed', webReason: 'timeout' }), /截图未获取：网络错误或超时/, true],
  ]
  for (const [error, expected, retry] of cases) {
    const { web, args, dir } = await setup(t, { render: async () => { throw error } })
    const result = await web.fetch(url, { ...args, saveTo: join(dir, 'article.md') })
    assert.match(lines(result), expected)
    assert.equal(/稍后重试/.test(lines(result)), retry)
  }
})

test('重新截图拿到200登录页或验证页时不缓存假正文截图，fetch仍保存Markdown', async t => {
  for (const html of ['<html><body><h1>登录</h1><input type="password"></body></html>', '<html><body><div id="cf-chl-widget">安全验证</div></body></html>']) {
    const { web, args, calls, dir } = await setup(t, { render: async () => ({ status: 200, url, html, screenshot: await png() }) })
    await assert.rejects(web.zoom(url, parseAnchor('@0,0,1,1'), args), { code: 'fetch_failed' })
    const saveTo = join(dir, 'article.md')
    const result = await web.fetch(url, { ...args, saveTo })
    assert.equal(await readFile(saveTo, 'utf8'), page().markdown)
    assert.match(lines(result), html.includes('password') ? /截图未获取：页面需要登录/ : /截图未获取：页面是验证页/)
    assert.doesNotMatch(lines(result), /稍后再试/)
    assert.equal(calls.artifacts.filter(row => row.name.endsWith('.png')).length, 0)
    await assert.rejects(readFile(join(dir, 'article.png')), { code: 'ENOENT' })
  }
})

test('截图缓存中的任意文件路径不会被读取', async t => {
  const { web, args, dir, records, calls } = await setup(t)
  await web.look(url, args)
  const sentinel = join(dir, 'private-sentinel.png')
  await writeFile(sentinel, await png(80, 60, '#0000ff'))
  const record = [...records.values()][0]
  record.screenshot = sentinel
  const result = await web.zoom(url, parseAnchor('@0,0,1,1'), args)
  const bytes = await sharp(result.images[0].data).raw().toBuffer()
  assert.deepEqual([...bytes.subarray(0, 3)], [255, 0, 0])
  assert.equal(calls.chrome.length, 1)
})

test('截图缓存拒绝文件和父目录的符号链接，不读取链接目标', async t => {
  for (const kind of ['file', 'directory']) {
    const { web, args, dir, records } = await setup(t)
    await web.look(url, args)
    const hash = createHash('sha256').update(url).digest('hex')
    const owned = join(dir, 'media', hash)
    const outside = join(dir, 'sentinel')
    await mkdir(join(dir, 'media'))
    await mkdir(outside)
    const secret = await png(80, 60, '#0000ff')
    await writeFile(join(outside, 'page.png'), secret)
    if (kind === 'file') {
      await mkdir(owned)
      await symlink(join(outside, 'page.png'), join(owned, 'page.png'))
    } else await symlink(outside, owned)
    const record = [...records.values()][0]
    record.screenshot = join(owned, 'page.png')
    await assert.rejects(web.zoom(url, parseAnchor('@0,0,1,1'), args), { code: 'denied' })
    assert.deepEqual(await readFile(join(outside, 'page.png')), secret)
  }
})

for (const kind of ['file', 'page']) {
  test(`${kind} 导出在下载或截图等待期间被替换的目录不能越过 allowedRoots`, async t => {
    let swap
    const response = { status: 200, url, contentType: 'application/pdf', body: Buffer.from('下载内容') }
    const options = kind === 'file'
      ? { read: async () => ({ kind: 'file', contentType: 'application/pdf', url }), get: async () => { await swap(); return response } }
      : { render: async () => { await swap(); return { status: 200, url, html: readableHtml, screenshot: await png() } } }
    const { web, args, dir } = await setup(t, options)
    const allowed = join(dir, 'allowed'), outside = join(dir, 'outside'), output = join(allowed, 'output'), moved = join(allowed, 'moved')
    await mkdir(output, { recursive: true })
    await mkdir(outside)
    const guard = createPathGuard({ allowedRoots: [allowed], deniedPaths: [], configFile: join(dir, 'config.json') })
    swap = async () => { await rename(output, moved); await symlink(outside, output) }
    const name = kind === 'file' ? 'result.pdf' : 'article.md'
    await assert.rejects(web.fetch(url, { ...args, saveTo: join(output, name), guardWrite: path => guard.resolveWritable(path) }), { code: 'outside_roots' })
    assert.deepEqual(await readdir(outside), [])
    assert.deepEqual(await readdir(moved), [])
  })
}

test('Markdown 与 PNG 写入之间替换目录时不删除外部同名文件', async t => {
  const { web, args, dir } = await setup(t)
  const allowed = join(dir, 'allowed'), outside = join(dir, 'outside'), output = join(allowed, 'output'), moved = join(allowed, 'moved')
  await mkdir(output, { recursive: true })
  await mkdir(outside)
  await writeFile(join(outside, 'article.md'), '外部原文')
  await writeFile(join(outside, 'article.png'), '外部原图')
  const guard = createPathGuard({ allowedRoots: [allowed], deniedPaths: [], configFile: join(dir, 'config.json') })
  let pngChecks = 0
  const guardWrite = async path => {
    if (path.endsWith('.png') && ++pngChecks === 2) { await rename(output, moved); await symlink(outside, output) }
    return guard.resolveWritable(path)
  }
  await assert.rejects(web.fetch(url, { ...args, saveTo: join(output, 'article.md'), guardWrite }), { code: 'outside_roots' })
  assert.equal(await readFile(join(outside, 'article.md'), 'utf8'), '外部原文')
  assert.equal(await readFile(join(outside, 'article.png'), 'utf8'), '外部原图')
})

test('PNG 冲突时只清理本次创建的 Markdown，不删除后来替换的文件', async t => {
  const { web, args, dir } = await setup(t)
  const allowed = join(dir, 'allowed')
  await mkdir(allowed)
  const guard = createPathGuard({ allowedRoots: [allowed], deniedPaths: [], configFile: join(dir, 'config.json') })
  const md = join(allowed, 'article.md'), picture = join(allowed, 'article.png')
  let pngChecks = 0
  const guardWrite = async path => {
    if (path.endsWith('.png') && ++pngChecks === 2) {
      await rename(md, join(allowed, 'moved.md'))
      await writeFile(md, '后来写入的文件')
      await writeFile(picture, '已有图片')
    }
    return guard.resolveWritable(path)
  }
  await assert.rejects(web.fetch(url, { ...args, saveTo: md, guardWrite }), { code: 'not_file' })
  assert.equal(await readFile(md, 'utf8'), '后来写入的文件')
  assert.equal(await readFile(picture, 'utf8'), '已有图片')
})

test('写入前的权限检查刚返回后目录再变化，也不能沿新符号链接写入', async t => {
  const { web, args, dir } = await setup(t, { read: async () => ({ kind: 'file', contentType: 'application/pdf', url, status: 200, body: Buffer.from('下载内容') }) })
  const allowed = join(dir, 'allowed'), outside = join(dir, 'outside'), output = join(allowed, 'output')
  await mkdir(output, { recursive: true })
  await mkdir(outside)
  const guard = createPathGuard({ allowedRoots: [allowed], deniedPaths: [], configFile: join(dir, 'config.json') })
  let checks = 0
  const guardWrite = async path => {
    const checked = await guard.resolveWritable(path)
    if (++checks === 2) { await rename(output, join(allowed, 'moved')); await symlink(outside, output) }
    return checked
  }
  await assert.rejects(web.fetch(url, { ...args, saveTo: join(output, 'result.pdf'), guardWrite }), { code: 'denied' })
  assert.deepEqual(await readdir(outside), [])
})

test('imgN 长图放大遵守 zoomImages，网络图片概览仍使用 lookImages', async t => {
  const bytes = await png(100, 1600)
  const config = { look: { budget: { lookImages: 4, zoomImages: 1 } } }
  const get = async target => ({ status: 200, url: target, contentType: 'image/png', body: bytes })
  const article = await setup(t, { config, get })
  const zoomed = await article.web.zoom(url, parseAnchor('img1'), article.args)
  assert.equal(zoomed.images.length, 1)
  assert.equal((await sharp(zoomed.images[0].data).metadata()).format, 'png')
  const direct = await setup(t, { config, get, read: async () => ({ kind: 'file', contentType: 'image/png', url }) })
  const looked = await direct.web.look(url, direct.args)
  assert.equal(looked.images.length, 4)
})

const snapshotUrl = 'https://web.archive.org/web/20200102030405id_/https://example.com/a'
const archivedPage = (value = page()) => ({
  kind: 'page', page: { ...value, markdown: value.markdown + '\n\n![原文图片](https://example.com/one.png)' },
  rung: 'archive', url, fetchedAt: stamp,
  attempts: [{ rung: 'direct', ok: false, reason: 'http_404', ms: 1 }, { rung: 'archive', ok: true, ms: 2 }],
  archive: { snapshotUrl, timestamp: '20200102030405' },
})
const snapshotNotice = /这是 Internet Archive 于 2020-01-02 03:04:05 UTC 保存的快照，不是当前页面/

test('历史快照概览和缓存命中都注明快照日期、来源与未读取的图片', async t => {
  const { web, args, calls } = await setup(t, { read: async () => archivedPage() })
  for (let index = 0; index < 2; index++) {
    const result = await web.look(url, args)
    assert.match(lines(result), snapshotNotice)
    assert.ok(material(result).includes(snapshotUrl))
    assert.match(material(result), /历史图片未读取/)
    assert.ok(result.next.some(step => step.includes("at='sec2'")))
    assert.ok(result.next.every(step => !step.includes("at='img")))
  }
  assert.equal(calls.ladder.length, 1)
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.chrome.length, 0)
})

test('历史快照的章节和查找结果保留快照说明与地址', async t => {
  const { web, args } = await setup(t, { read: async () => archivedPage() })
  const section = await web.zoom(url, parseAnchor('sec2.1'), args)
  const found = await web.find(url, 'coast', args)
  for (const result of [section, found]) {
    assert.match(lines(result), snapshotNotice)
    assert.ok(material(result).includes(snapshotUrl))
    assert.match(material(result), /Coast 与潮汐/)
    assert.ok(result.next.every(step => !step.includes("at='img")))
  }
})

test('历史快照来源优先于长元数据，仍遵守素材预算', async t => {
  const value = page()
  value.title = '长标题'.repeat(1000)
  value.byline = '长作者'.repeat(1000)
  const { web, args } = await setup(t, { config: { look: { budget: { textChars: 500 } } }, read: async () => archivedPage(value) })
  const result = await web.look(url, args)
  assert.ok(material(result).length <= 500)
  assert.ok(material(result).includes(snapshotUrl))
  assert.match(material(result), /\[sec1\].*第一节记录海风/)
})

test('历史图片和区域放大明确不支持，不下载原站图片也不打开原站截图', async t => {
  const { web, args, calls, records } = await setup(t, { read: async () => archivedPage() })
  await web.look(url, args)
  const cached = [...records.values()][0]
  cached.screenshot = '/not-a-real-file/stale-current-screenshot.png'
  for (const at of ['img1', 'img1@0,0,1,1', '@0,0,1,1']) {
    await assert.rejects(web.zoom(url, parseAnchor(at), args), error => error.code === 'not_yet' && /历史|快照/.test(error.message))
  }
  assert.equal(calls.ladder.length, 1)
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.chrome.length, 0)
})

test('历史快照导出只写Markdown，已有同名PNG不读取不覆盖也不校验其写入位置', async t => {
  const value = archivedPage()
  const { web, args, dir, calls } = await setup(t, { read: async () => value })
  const saveTo = join(dir, 'snapshot.md'), imagePath = join(dir, 'snapshot.png')
  await writeFile(imagePath, '原有当前图片')
  const checked = []
  const guardWrite = async path => {
    checked.push(path)
    if (path.endsWith('.png')) throw Error('历史快照不应尝试保存PNG')
    return path
  }
  const result = await web.fetch(url, { ...args, saveTo, guardWrite })
  const markdown = await readFile(saveTo, 'utf8')
  assert.match(lines(result), snapshotNotice)
  assert.match(lines(result), /没有历史截图/)
  assert.match(lines(result), /图片链接.*原文引用.*未经读取/)
  assert.ok(material(result).includes(snapshotUrl))
  assert.match(markdown, snapshotNotice)
  assert.ok(markdown.includes(snapshotUrl))
  assert.match(markdown, /图片链接.*原文引用.*未经读取/)
  assert.ok(markdown.includes(value.page.markdown))
  assert.equal(await readFile(imagePath, 'utf8'), '原有当前图片')
  assert.ok(checked.every(path => path === saveTo))
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.chrome.length, 0)
})

test('历史快照存入缓存时仅保存Markdown，并在文件里保留历史来源说明', async t => {
  const { web, args, calls } = await setup(t, { read: async () => archivedPage() })
  const result = await web.fetch(url, args)
  assert.match(lines(result), /没有历史截图/)
  assert.deepEqual(calls.artifacts.map(row => row.name), ['page.md'])
  const markdown = await readFile(calls.artifacts[0].path, 'utf8')
  assert.match(markdown, snapshotNotice)
  assert.ok(markdown.includes(snapshotUrl))
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.chrome.length, 0)
})

test('文件探测为 PDF 但实际响应改为 HTML 时拒绝保存', async t => {
  const { web, args, dir } = await setup(t, {
    read: async () => ({ kind: 'file', url, contentType: 'application/pdf' }),
    get: async () => ({ status: 200, url, contentType: 'text/html; charset=utf-8', body: Buffer.from('<html>expired</html>') }),
  })
  const saveTo = join(dir, 'expired.pdf')
  await assert.rejects(web.fetch(url, { ...args, saveTo }), { code: 'fetch_failed' })
  await assert.rejects(readFile(saveTo), { code: 'ENOENT' })
})

test('网页 find 和 about 匹配真实小节标题，跳过自动补的正文名', async t => {
  const article = page()
  Object.assign(article.sections[0], { heading: 'unique heading', text: 'body only' })
  Object.assign(article.sections[1], { level: 0, heading: '正文' })
  const { web, args } = await setup(t, { page: article })
  const hit = await web.find(url, 'unique', args)
  assert.equal(hit.ui.hits.items[0]?.anchor, 'sec1')
  assert.match(hit.material.join(' '), /unique heading/)
  assert.match((await web.look(url, { ...args, about: 'unique' })).lines.join(' '), /相关的位置.*sec1/)
  assert.equal((await web.find(url, '正文', args)).ui.hits.items.length, 0)
})

test('网页拒绝不存在的续段，正常小节仍可查看', async t => {
  const { web, args } = await setup(t)
  await assert.rejects(web.zoom(url, parseAnchor('sec1#99'), args), { code: 'bad_anchor' })
  assert.match((await web.zoom(url, parseAnchor('sec1'), args)).material.join(' '), /第一节/)
})

for (const direct of [false, true]) test('拒绝空文件和片段后可用原名完整下载，探测直接带正文=' + direct, async t => {
  const file = { kind: 'file', url, contentType: 'application/pdf' }
  const full = Buffer.from('%PDF-complete')
  let response
  const { web, args, dir } = await setup(t, { read: async () => direct ? response : file, get: async () => response })
  for (const [label, status, body, contentRange] of [
    ['empty', 204, Buffer.alloc(0)], ['reset', 205, Buffer.alloc(0)], ['partial', 206, full.subarray(0, 5)],
    ['zero', 200, Buffer.alloc(0)], ['range', 200, full.subarray(0, 5), 'bytes 0-4/13'],
  ]) {
    const saveTo = join(dir, label + '.pdf')
    response = { ...file, status, body, contentRange }
    await assert.rejects(web.fetch(url, { ...args, saveTo }), { code: 'fetch_failed' })
    await assert.rejects(readFile(saveTo), { code: 'ENOENT' })
    response = { ...file, status: 200, body: full }
    await web.fetch(url, { ...args, saveTo })
    assert.deepEqual(await readFile(saveTo), full)
  }
})

test('图片查看和放大不使用能解码的 206 片段', async t => {
  const { web, args } = await setup(t, {
    read: async () => ({ kind: 'file', url, contentType: 'image/png', status: 206, body: await png() }),
  })
  await assert.rejects(web.look(url, args), { code: 'fetch_failed' })
  await assert.rejects(web.zoom(url, parseAnchor('@0,0,1,1'), args), { code: 'fetch_failed' })
})
