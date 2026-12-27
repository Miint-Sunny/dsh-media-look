/** 两次调用用不同语言识别同一份扫描件：各自使用自己的识别结果，互不影响，每页每种语言只识别一次。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { Cache } from '../../lib/cache.js'
import { createIo } from '../../lib/io.js'
import { parseAnchor } from '../../lib/look/anchor.js'
import { resolveLookConfig } from '../../lib/look/config.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { MemoryStore } from '../../test/support/memory-store.js'
import { tempDir } from '../../test/support/temp-dir.js'

/** 没有文字层的扫描件。hold(语言, 页) 让这一页的识别停住，返回放行的函数；started(语言, 页) 等这一页开始识别。文件锁用真的 SQLite 锁。 */
async function scan(t, pages = 2) {
  const dir = await tempDir('look-doc-languages-'), realPath = join(dir, 'scan.pdf')
  await writeFile(realPath, 'scan')
  const config = resolveLookConfig({ cache: { dir: join(dir, 'cache') } }, { Schema, home: dir, dataDir: dir, file: 'fixture' })
  const run = async (_command, args) => args[3] === 'inspect'
    ? { stdout: JSON.stringify({ info: { pages, outline: [], sizes: Array(pages).fill([30, 30]) }, text: { pages: Array.from({ length: pages }, (_, i) => ({ page: i + 1, text: '' })) } }) }
    : { stdout: '{}' }
  const read = [], gates = new Map(), begun = new Map()
  // 断言失败时也放行全部识别，让持有的锁结束。
  t.after(() => { for (const gate of gates.values()) gate.resolve() })
  const at = (map, key) => { if (!map.has(key)) map.set(key, Promise.withResolvers()); return map.get(key) }
  const ocr = { async readPage(_image, { lang, page }) {
    at(begun, lang + page).resolve()
    await gates.get(lang + page)?.promise
    read.push(lang + page)
    return { width: 30, height: 30, engine: 'local', lines: [{ text: `${lang === 'zh' ? '合同条款' : 'contract terms'} ${page}` }], blocks: [] }
  } }
  const cache = new Cache({ store: new MemoryStore(), now: Date.now, ttlMs: 1e9, maxBytes: 1e9 })
  const docs = createDocs({ config, io: createIo(config), cache, run, ocr, tmpDir: dir, entry: 'mcp', platform: 'darwin' })
  const file = { realPath, identity: 'scan', size: 4 }
  return { read, hold: (lang, page) => at(gates, lang + page).resolve, started: (lang, page) => at(begun, lang + page).promise,
    find: (query, language) => docs.find(file, query, { language }), recognize: (page, language) => docs.zoom(file, parseAnchor('p' + page), { images: false, assist: 'ocr', language }) }
}
const pagesOf = result => result.ui.hits.items.map(item => item.anchor)
function complete(result, pages) {
  assert.deepEqual(pagesOf(result), pages, result.lines.join('\n'))
  assert.notEqual(result.partial, true)
  assert.doesNotMatch(result.lines.join('\n'), /待识别|识别失败/)
}

test('查找期间另一次调用用其他语言重新识别了已完成的页，查找结果不漏页', async t => {
  const f = await scan(t), release = f.hold('en', 2)
  const finding = f.find('contract', 'en')
  await f.started('en', 2)
  const other = await f.recognize(1, 'zh')
  assert.match(other.material.join('\n'), /合同条款 1/)
  release()
  complete(await finding, ['p1', 'p2'])
  assert.deepEqual(f.read, ['en1', 'zh1', 'en2'])
})

test('以前识别好的页在查找期间被换成另一种语言，查找仍能搜到这一页', async t => {
  const f = await scan(t), release = f.hold('en', 2)
  await f.recognize(1, 'en')
  const finding = f.find('contract', 'en')
  await f.started('en', 2)
  await f.recognize(1, 'zh')
  release()
  complete(await finding, ['p1', 'p2'])
})

test('两种语言同时查找同一份扫描件，各自找到全部页，之后再查找不重新识别', async t => {
  const f = await scan(t, 3), releases = [f.hold('en', 2), f.hold('zh', 1), f.hold('zh', 3)]
  const english = f.find('contract', 'en'), chinese = f.find('合同', 'zh')
  await Promise.all([f.started('en', 2), f.started('zh', 1)])
  for (const release of releases) release()
  complete(await english, ['p1', 'p2', 'p3'])
  complete(await chinese, ['p1', 'p2', 'p3'])
  assert.equal(f.read.length, 6)
  complete(await f.find('contract', 'en'), ['p1', 'p2', 'p3'])
  complete(await f.find('合同', 'zh'), ['p1', 'p2', 'p3'])
  assert.equal(f.read.length, 6, '复用单页缓存')
})
