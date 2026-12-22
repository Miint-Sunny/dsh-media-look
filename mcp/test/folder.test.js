import { nextCall } from './fixtures/tool-call.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createPathGuard } from '../../lib/look/paths.js'
import { createLookService } from '../../lib/look/service.js'

/** 最小 PDF：两页，目录对象指向页树，页树的 /Count 为 2。 */
function twoPagePdf() {
  return Buffer.from([
    '%PDF-1.4',
    '1 0 obj\n<< /Type /Page /Parent 3 0 R >>\nendobj',
    '2 0 obj\n<< /Type /Page /Parent 3 0 R >>\nendobj',
    '3 0 obj\n<< /Type /Pages /Kids [1 0 R 2 0 R] /Count 2 >>\nendobj',
    '4 0 obj\n<< /Type /Catalog /Pages 3 0 R >>\nendobj',
    'trailer\n<< /Size 5 /Root 4 0 R >>\n%%EOF',
  ].join('\n') + '\n')
}

/** 增量更新过一次的 PDF：第二次修订改了第 1 页、加了第 3 页，并重新定义页树（/Count 3）；旧的页对象仍留在文件里。 */
function updatedPdf() {
  return Buffer.concat([twoPagePdf(), Buffer.from([
    '1 0 obj\n<< /Type /Page /Parent 3 0 R /Rotate 90 >>\nendobj',
    '5 0 obj\n<< /Type /Page /Parent 3 0 R >>\nendobj',
    '3 0 obj\n<< /Type /Pages /Kids [1 0 R 2 0 R 5 0 R] /Count 3 >>\nendobj',
    'trailer\n<< /Size 6 /Root 4 0 R /Prev 9 >>\n%%EOF',
  ].join('\n') + '\n')])
}

/** 超过头尾读取范围的 PDF：页树在文件开头，目录对象和 /Root 在 9 MB 的注释之后。 */
function largePdf() {
  const [head, tail] = twoPagePdf().toString('latin1').split('4 0 obj')
  return Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(`%${'x'.repeat(9 * 1024 * 1024)}\n`), Buffer.from('4 0 obj' + tail, 'latin1')])
}

/** 目录和页树都在压缩的对象流里：原始字节里只有交叉引用流给出的 /Root。 */
function compressedPdf() {
  return Buffer.from('%PDF-1.5\n6 0 obj\n<< /Type /XRef /Root 4 0 R /Size 7 >>\nstream\nxx\nendstream\nendobj\nstartxref\n9\n%%EOF\n')
}

/** denied 可以是数组，也可以是拿到临时目录后计算的函数；样张里的 secret 目录默认拒绝。 */
async function setup(t, { config: override, loadSharp, denied = dir => [join(dir, 'x', 'room', 'secret')] } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media-look-folder-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const deniedPaths = typeof denied === 'function' ? denied(dir) : denied
  const config = createConfig(Schema).resolveConfig({ deniedPaths, ...(override ?? {}) })
  const guard = createPathGuard({ allowedRoots: [dir], deniedPaths, cwd: dir, home: dir, configFile: join(dir, 'config.json') })
  const calls = []
  const result = title => ({ kind: 'doc', title, lines: [], material: [], images: [], next: [`look_zoom(target='${title}', at='@0,0,1,1')`] })
  const docs = { look: async file => { calls.push(['docs', file.realPath]); return result(file.realPath) }, imageFind: async () => result('imageFind') }
  const av = { look: async file => { calls.push(['av', file.realPath]); return result(file.realPath) }, zoom: async () => result('av zoom'), find: async () => result('av find'), planDownload: async () => result('plan'), fetch: async () => result('av fetch') }
  const probe = async () => ({ durationSec: 75.4, hasVideo: true, hasAudio: true, videoStreams: [{}], audioStreams: [{}] })
  // 服务的临时目录经过一个符号链接：mkdtemp 的结果带别名时（Darwin 的 /var），解压出的路径也必须能交给文档层。
  await mkdir(join(dir, 'real-tmp'))
  await symlink(join(dir, 'real-tmp'), join(dir, 'tmp-link'))
  const service = createLookService({
    config, guard, sharp, ...(loadSharp ? { loadSharp } : {}), run: async () => { throw Error('unexpected subprocess') }, probe,
    jobs: createJobs({ keepMs: 60000 }), tmpDir: join(dir, 'tmp-link'), waitMs: 40000,
    av, web: undefined, screen: undefined, docs, guardWrite: async path => guard.resolveWritable(path),
  })
  return { dir, service, guard, config, calls }
}

/** 一套齐全的文件夹样张：隐藏文件、符号链接、子文件夹、图片、音视频、PDF、ZIP 和暂不支持的压缩包。 */
async function sampleFolder(parent) {
  const root = join(parent, 'room')
  await mkdir(join(root, 'notes'), { recursive: true })
  await mkdir(join(root, 'secret'), { recursive: true })
  await writeFile(join(root, '.hidden'), 'x')
  await writeFile(join(root, '.DS_Store'), 'x')
  await writeFile(join(root, 'notes', 'a.txt'), 'hello')
  await writeFile(join(root, 'secret', 'key.pem'), 'x')
  await sharp({ create: { width: 640, height: 480, channels: 3, background: '#abcdef' } }).png().toFile(join(root, 'chart.png'))
  await writeFile(join(root, 'clip.mp4'), Buffer.from('fake mp4'))
  await writeFile(join(root, 'paper.pdf'), twoPagePdf())
  await writeFile(join(root, 'notes.md'), '# 标题\n')
  execFileSync('/usr/bin/zip', ['-q', '-0', join(root, 'pack.zip'), 'notes.md'], { cwd: root })
  await writeFile(join(root, 'bundle.tar'), Buffer.from('fake tar'))
  await symlink('chart.png', join(root, 'alias.png'))
  return root
}

/** 概览行去掉结尾的大小，只核对类型部分。 */
const stripSize = line => line.replace(/｜[0-9.]+ (?:KB|MB)$/, '')

test('文件夹和压缩包按名称排序时数字按数值比较，和 Finder 一致', async t => {
  const { dir, service } = await setup(t)
  const root = join(dir, 'episodes')
  await mkdir(root)
  for (const name of ['第10集.txt', '第2集.txt', '第1集.txt']) await writeFile(join(root, name), 'x')
  execFileSync('/usr/bin/zip', ['-q', '-0', join(dir, 'episodes.zip'), '第10集.txt', '第2集.txt', '第1集.txt'], { cwd: root })
  const order = ['第1集.txt', '第2集.txt', '第10集.txt']
  const folder = await service.look({ target: root })
  assert.deepEqual(folder.material.map(line => line.split('｜')[1]), order)
  const zip = await service.look({ target: join(dir, 'episodes.zip') })
  assert.deepEqual(zip.material.map(line => line.split('｜')[1]), order)
})

test('文件夹：列项按名称排序，每项有类型和概览，隐藏文件不列', async t => {
  const { dir, service } = await setup(t)
  const root = await sampleFolder(join(dir, 'x'))
  const value = await service.look({ target: root })
  assert.equal(value.title, '【文件夹】room｜8 项')
  assert.deepEqual(value.material.map(stripSize), [
    'item1｜alias.png｜符号链接｜不读取链接目标',
    'item2｜bundle.tar｜压缩包｜目前仅支持查看 ZIP',
    'item3｜chart.png｜图片｜640×480',
    'item4｜clip.mp4｜视频｜1:15',
    'item5｜notes｜文件夹｜1 项',
    'item6｜notes.md｜文本',
    'item7｜pack.zip｜ZIP 压缩包｜1 个条目',
    'item8｜paper.pdf｜PDF｜2 页',
  ])
  assert.deepEqual(value.ui.read, [{ stage: 'source', route: 'folder' }])
  assert.ok(value.material.every(line => /｜[0-9.]+ (?:KB|MB)$/.test(line) || line.includes('链接') || line.includes('文件夹｜')))
})

test('文件夹：图片组件加载失败时交回原因，没有图片的文件夹不受影响', async t => {
  const missing = Object.assign(new Error("Cannot find package 'sharp'"), { code: 'ERR_MODULE_NOT_FOUND' })
  const { dir, service } = await setup(t, { loadSharp: async () => { throw missing } })
  const failed = await service.look({ target: await sampleFolder(join(dir, 'x')) })
  assert.equal(failed.kind, 'error')
  assert.match(failed.lines.join('\n'), /sharp/)
  await mkdir(join(dir, 'plain'))
  await writeFile(join(dir, 'plain', 'a.txt'), 'hello')
  assert.equal((await service.look({ target: join(dir, 'plain') })).material.length, 1)
})

test('文件夹：PDF 页数按最新修订的页树计算，增量更新过的不多算，读不到页树时只报类型', async t => {
  const { dir, service } = await setup(t, { denied: [] })
  const folder = join(dir, 'pdfs')
  await mkdir(folder)
  await writeFile(join(folder, 'a.pdf'), twoPagePdf())
  await writeFile(join(folder, 'b.pdf'), updatedPdf())
  await writeFile(join(folder, 'c.pdf'), compressedPdf())
  await writeFile(join(folder, 'd.pdf'), largePdf())
  const listed = await service.look({ target: folder })
  assert.deepEqual(listed.material.map(stripSize), ['item1｜a.pdf｜PDF｜2 页', 'item2｜b.pdf｜PDF｜3 页', 'item3｜c.pdf｜PDF', 'item4｜d.pdf｜PDF｜2 页'])
})

test('文件夹：deniedPaths 里的条目不列；概览读不出的项也照常列出', async t => {
  const { dir, service } = await setup(t)
  const root = await sampleFolder(join(dir, 'x'))
  const names = (await service.look({ target: root })).material.map(line => line.split('｜')[1])
  assert.ok(!names.includes('secret'))
  assert.ok(!names.includes('.hidden'))
  assert.ok(!names.includes('.DS_Store'))
  // probe 注入的时长只影响概览；图片尺寸由 sharp 读出。
  assert.ok(names.includes('chart.png'))
})

test('文件夹：超过上限写明还有多少项未列出', async t => {
  const { dir, service } = await setup(t, { config: { look: { folder: { maxItems: 3 } } } })
  const root = await sampleFolder(join(dir, 'x'))
  const value = await service.look({ target: root })
  assert.equal(value.material.length, 3)
  assert.equal(value.partial, true)
  assert.match(value.lines.join(''), /共 8 项，列出前 3 项，还有 5 项未列出。/)
})

test('文件夹：zoom itemN 对那一项调用 look，结果写明原路径', async t => {
  const { dir, service, calls } = await setup(t)
  const root = await sampleFolder(join(dir, 'x'))
  const value = await service.zoom({ target: root, at: 'item4' })
  assert.equal(value.title, join(root, 'clip.mp4'))
  assert.ok(value.lines[0].includes(`第 4 项来自 ${root}`))
  assert.deepEqual(calls.at(-1), ['av', join(root, 'clip.mp4')])
  assert.ok(value.next.every(step => !step.includes(root) || step.includes(join(root, 'clip.mp4'))))
  // 子文件夹这一项列出子文件夹自己的清单。
  const sub = await service.zoom({ target: root, at: 'item5' })
  assert.equal(sub.title, '【文件夹】notes｜1 项')
  assert.match(sub.lines[0], /这一项是子文件夹/)
  assert.ok(sub.next.some(step => nextCall(step)?.name==='look' && nextCall(step).target===join(root,'notes')))
})

test('文件夹：符号链接和越界的 itemN 拒绝，位置写法不对提示 item', async t => {
  const { dir, service } = await setup(t)
  const root = await sampleFolder(join(dir, 'x'))
  const link = await service.zoom({ target: root, at: 'item1' })
  assert.equal(link.code, 'unsupported')
  assert.match(link.lines[0], /是符号链接/)
  const beyond = await service.zoom({ target: root, at: 'item9' })
  assert.equal(beyond.code, 'bad_anchor')
  assert.match(beyond.lines[0], /共 8 项，没有第 9 项/)
  const wrong = await service.zoom({ target: root, at: 'p3' })
  assert.equal(wrong.code, 'bad_anchor')
  assert.match(wrong.lines[0], /位置用 item3/)
})

test('文件夹：find 只按文件名，返回 itemN 和路径', async t => {
  const { dir, service } = await setup(t)
  const root = await sampleFolder(join(dir, 'x'))
  const hit = await service.find({ target: root, query: 'PAPER' })
  assert.deepEqual(hit.material, [`item8｜paper.pdf｜${join(root, 'paper.pdf')}`])
  assert.deepEqual(hit.ui.hits.items, [{ anchor: 'item8', text: `paper.pdf｜${join(root, 'paper.pdf')}` }])
  const none = await service.find({ target: root, query: '不存在' })
  assert.match(none.lines.join(''), /未找到名称包含该文本的项/)
})

test('ZIP：列条目、放大解出一项再看、find 按条目名', async t => {
  const { dir, service, calls } = await setup(t)
  const root = await sampleFolder(join(dir, 'x'))
  const zip = join(root, 'pack.zip')
  const listed = await service.look({ target: zip })
  assert.equal(listed.title, '【压缩包】pack.zip｜1 个条目')
  assert.deepEqual(listed.material.map(line => line.split('｜').slice(0, 2)), [['item1', 'notes.md']])
  assert.deepEqual(listed.ui.read, [{ stage: 'source', route: 'archive' }])
  const zoomed = await service.zoom({ target: zip, at: 'item1' })
  assert.match(zoomed.lines[0], /第 1 项「notes.md」来自 .*pack\.zip，已解压查看。/)
  assert.ok(zoomed.lines[0].includes(zip))
  // 解压出的文件在 zip-entries/<哈希>/ 下；同一条目再放大时复用同一路径。
  const first = calls.at(-1)[1]
  assert.match(first, /\/zip-entries\/[0-9a-f]{64}\/notes\.md$/)
  await service.zoom({ target: zip, at: 'item1' })
  assert.equal(calls.at(-1)[1], first)
  assert.deepEqual(nextCall(zoomed.next.at(-1)),{name:'look',target:zip})
  const found = await service.find({ target: zip, query: 'notes' })
  assert.deepEqual(found.material, ['item1｜notes.md'])
})

test('ZIP：目录条目拒绝放大', async t => {
  const { dir, service } = await setup(t, { denied: [] })
  const root = join(dir, 'z')
  await mkdir(join(root, 'inner'), { recursive: true })
  await writeFile(join(root, 'inner', 'small.txt'), 'ok')
  execFileSync('/usr/bin/zip', ['-q', '-0', join(dir, 'a.zip'), 'inner/', 'inner/small.txt'], { cwd: root })
  const listed = await service.look({ target: join(dir, 'a.zip') })
  const byName = Object.fromEntries(listed.material.map(line => [line.split('｜')[1], line.split('｜')[0]]))
  const directory = await service.zoom({ target: join(dir, 'a.zip'), at: byName['inner/'] })
  assert.equal(directory.code, 'unsupported')
  assert.match(directory.lines[0], /是文件夹条目/)
  const small = await service.zoom({ target: join(dir, 'a.zip'), at: byName['inner/small.txt'] })
  assert.equal(small.kind, 'doc')
})

test('ZIP：解压总量超过 doc.maxUnzippedMB 拒绝', async t => {
  const { dir, service } = await setup(t, { denied: [], config: { doc: { maxUnzippedMB: 1 } } })
  const root = join(dir, 'big')
  await mkdir(root)
  await writeFile(join(root, 'big.bin'), Buffer.alloc(2 * 1024 * 1024).fill('x'))
  execFileSync('/usr/bin/zip', ['-q', '-9', join(dir, 'big.zip'), 'big.bin'], { cwd: root })
  const failed = await service.look({ target: join(dir, 'big.zip') })
  assert.equal(failed.kind, 'error')
  assert.equal(failed.code, 'too_large')
})

test('ZIP：加密的压缩包报 encrypted', async t => {
  const { dir, service } = await setup(t, { denied: [] })
  const root = join(dir, 'e')
  await mkdir(root)
  await writeFile(join(root, 'secret.txt'), 'x')
  execFileSync('/usr/bin/zip', ['-q', '-P', 'pw', join(dir, 'enc.zip'), 'secret.txt'], { cwd: root })
  const failed = await service.look({ target: join(dir, 'enc.zip') })
  assert.equal(failed.kind, 'error')
  assert.equal(failed.code, 'encrypted')
})

test('ZIP：条目名不安全的压缩包拒绝', async t => {
  const { dir, service } = await setup(t, { denied: [] })
  const root = join(dir, 'u')
  await mkdir(root)
  await writeFile(join(root, 'q1w2e3r4'), 'x')
  execFileSync('/usr/bin/zip', ['-q', '-0', join(dir, 'unsafe.zip'), 'q1w2e3r4'], { cwd: root })
  // 等长的名字替换：中央目录和本地头里的条目名都改成带 .. 的路径。
  const path = join(dir, 'unsafe.zip')
  const bytes = await readFile(path)
  const from = Buffer.from('q1w2e3r4'), to = Buffer.from('../evil!')
  let at
  while ((at = bytes.indexOf(from, at + 1)) !== -1) to.copy(bytes, at)
  await writeFile(path, bytes)
  const failed = await service.look({ target: path })
  assert.equal(failed.kind, 'error')
  assert.equal(failed.code, 'unsupported')
  assert.match(failed.lines[0], /条目名不安全/)
})

test('tar、7z、rar 暂不支持，写明支持 ZIP', async t => {
  const { dir, service } = await setup(t, { denied: [] })
  for (const name of ['a.tar', 'b.tar.gz', 'c.tgz', 'd.7z', 'e.rar']) {
    await writeFile(join(dir, name), Buffer.from('x'))
    const failed = await service.look({ target: join(dir, name) })
    assert.equal(failed.code, 'not_yet', name)
    assert.match(failed.lines[0], /暂不支持.*目前仅支持 \.zip。/)
  }
})

test('文件夹和压缩包不支持 look_fetch；zip 超过条目数上限拒绝', async t => {
  const { dir, service } = await setup(t, { denied: [], config: { doc: { maxZipEntries: 1 } } })
  const root = await sampleFolder(join(dir, 'x'))
  assert.equal((await service.fetch({ target: join(root, 'notes') })).code, 'not_yet')
  assert.equal((await service.fetch({ target: join(root, 'pack.zip') })).code, 'not_yet')
  const other = join(dir, 'two.zip')
  await writeFile(join(root, 'extra.txt'), 'x')
  execFileSync('/usr/bin/zip', ['-q', '-0', other, 'notes.md', 'extra.txt'], { cwd: root })
  assert.equal((await service.look({ target: other })).code, 'too_large')
})

test('不在允许目录里的文件夹报 outside_roots', async t => {
  const { dir, service } = await setup(t, { denied: [] })
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'media-look-outside-')))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const failed = await service.look({ target: outside })
  assert.equal(failed.code, 'outside_roots')
  assert.notEqual(outside, dir)
})

test('目录与 ZIP 的清单及按名称搜索都受素材字数限制', async t => {
  const { dir, service } = await setup(t, { config: { look: { budget: { textChars: 100 } } } })
  const folder = join(dir, 'folder'), archive = join(dir, 'pack.zip')
  await mkdir(folder)
  const names = Array.from({ length: 10 }, (_, i) => 'document-' + i + '-sample.txt')
  for (const name of names) await writeFile(join(folder, name), 'text')
  execFileSync('/usr/bin/zip', ['-q', archive, ...names], { cwd: folder })
  for (const target of [folder, archive]) {
    for (const result of [await service.look({ target }), await service.find({ target, query: 'sample' })]) {
      assert.ok(result.material.join('\n').length <= 100)
      assert.match(result.material[0], /item1.*sample/)
      assert.equal(result.partial, true)
      assert.match(result.lines.join(' '), /未完整|未列出/)
    }
  }
})

test('空目录不建议 item1，ZIP 目录排在首位时建议第一个文件', async t => {
  const { dir, service } = await setup(t)
  const folder = join(dir, 'notes')
  await mkdir(folder)
  const empty = await service.look({ target: folder })
  assert.ok(!empty.next.some(line => line.includes('item1')))
  await writeFile(join(folder, 'one.txt'), 'ok')
  const target = join(dir, 'folder.zip')
  execFileSync('/usr/bin/zip', ['-qr', target, 'notes'], { cwd: dir })
  const zip = await service.look({ target })
  const call = nextCall(zip.next[0])
  assert.equal(call.at, 'item2')
  assert.equal((await service.zoom(call)).kind, 'doc')
})
