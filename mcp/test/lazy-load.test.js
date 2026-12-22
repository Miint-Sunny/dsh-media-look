import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const child = fileURLToPath(new URL('./fixtures/import-runtime.mjs', import.meta.url))
const heavy = ['sharp', 'puppeteer-core', 'defuddle', 'linkedom']
const loaded = (urls, name) => urls.some(url => url.includes(`/node_modules/${name}/`))
const inspect = mode => JSON.parse(execFileSync(process.execPath, [child, ...(mode ? [mode] : [])], { encoding: 'utf8', timeout: 30000 }))

test('导入媒体处理入口时不加载图片和网页依赖', () => {
  const { imported } = inspect()
  assert.ok(imported.some(url => url.endsWith('/mcp/runtime.js')))
  for (const name of heavy) assert.equal(loaded(imported, name), false, `导入入口时加载了 ${name}`)
})

test('导入 DSH 插件入口时不加载图片和网页依赖', () => {
  const result = inspect('plugin')
  assert.ok(result.plugin.some(url => url.endsWith('/lib/index.js')))
  for (const name of heavy) assert.equal(loaded(result.plugin, name), false, `导入 DSH 入口时加载了 ${name}`)
})

test('首次普通文档调用保持轻量，首次看图加载 sharp 并返回图片', () => {
  const result = inspect('use')
  assert.match(result.documentText, /offline document/)
  for (const stage of ['initialized', 'document']) {
    for (const name of heavy) assert.equal(loaded(result[stage], name), false, `${stage} 时加载了 ${name}`)
  }
  assert.equal(loaded(result.image, 'sharp'), true)
  assert.deepEqual(result.imageSize, [{ width: 16, height: 9 }])
  for (const name of ['puppeteer-core', 'defuddle', 'linkedom']) assert.equal(loaded(result.image, name), false, `看图时加载了 ${name}`)
})

test('首次提取真实 HTML 时加载正文解析依赖并保留同步分类结果', () => {
  const result = inspect('web')
  assert.match(result.webText, /fully offline article/)
  assert.deepEqual(result.classification, { ok: true })
  for (const name of ['defuddle', 'linkedom']) assert.equal(loaded(result.web, name), true)
  for (const name of ['sharp', 'puppeteer-core']) assert.equal(loaded(result.web, name), false, `提取 HTML 时加载了 ${name}`)
})

test('首次渲染网页时才加载 Puppeteer', () => {
  const result = inspect('browser')
  assert.equal(loaded(result.imported, 'puppeteer-core'), false)
  assert.equal(loaded(result.browser, 'puppeteer-core'), true)
})
