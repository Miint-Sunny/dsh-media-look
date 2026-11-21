import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../lib/config.js'
import { createChrome } from '../lib/look/web/chrome.js'
import { createLadder } from '../lib/look/web/ladder.js'
import { createWeb } from '../lib/look/web/index.js'
import { stepsOf } from '../lib/look/web/sites.js'

const url = 'https://example.com/a'
const cookieSite = { web: { cookies: [{ hosts: ['example.com'], file: '/fixture/example.cookies' }] } }
const readableHtml = '<!doctype html><html><head><title>示例文章</title></head><body><article><p>' + '这里记录海风与潮汐，每次测量都沿用相同方法。'.repeat(20) + '</p></article></body></html>'
const page = () => ({ title: '示例文章', site: 'example.com', chars: 1200, markdown: '## 小节一\n\n第一节正文。', text: '第一节正文。', sections: [{ id: 'sec1', level: 2, heading: '小节一', text: '第一节正文。', images: [] }], images: [] })
const fakeProxy = async () => ({ port: 9, blocked: () => false, async close() {} })

async function scratch(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media-look-browser-reasons-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** 真的渲染器给出的报错，原文以 chrome.js 为准，测试里不另写。 */
async function renderError(t, chrome, launch) {
  const base = createConfig(Schema).resolveConfig({})
  const instance = createChrome({ config: { ...base, web: { ...base.web, chrome: { ...base.web.chrome, ...chrome } } }, tmpRoot: await scratch(t), launch, proxy: fakeProxy })
  t.after(() => instance.close())
  return instance.render(url).then(() => assert.fail('渲染应当失败'), error => error)
}
const missingBrowser = t => renderError(t, { path: '' })
const unstartableBrowser = t => renderError(t, { path: '/fixture/Browser' }, async () => { throw Object.assign(Error('spawn EACCES'), { code: 'EACCES' }) })
const browserFault = t => renderError(t, { path: '/fixture/Browser' }, async () => ({ process: () => null, async close() {},
  async newPage() { return { on() {}, isClosed: () => false, async setViewport() {}, async setBypassServiceWorker() {}, async setRequestInterception() {}, async goto() { throw Error('Navigating frame was detached') } } } }))

/** 直接请求返回 403，无头 Chrome 一级按 render 报错；登记了 Cookie 副本时，加副本的一级也会启动浏览器。 */
function ladderFailing(renderFailure, overrides = {}) {
  const config = createConfig(Schema).resolveConfig(overrides)
  const fetcher = { async get(target) { return { status: 403, url: target, contentType: 'text/html', body: Buffer.from('<html><body>Forbidden</body></html>') } } }
  const chrome = { async render() { throw renderFailure } }
  const siteMemory = { async startRung() {}, async remember() {} }
  const ladder = createLadder({ config, fetcher, chrome, ego: { usable: () => false }, siteMemory, now: () => 0, readCookies: async () => [] })
  return ladder.read(url).then(() => assert.fail('读取应当失败'), error => error)
}

test('读正文时找不到浏览器或浏览器未能启动：无头 Chrome 两级写明原因，报错只接一次渲染器的原句', async t => {
  for (const [failure, reason] of [[await missingBrowser(t), 'browser_missing'], [await unstartableBrowser(t), 'browser_failed']]) {
    const error = await ladderFailing(failure, cookieSite)
    assert.equal(error.code, 'fetch_failed')
    assert.deepEqual(error.attempts.filter(attempt => attempt.rung.startsWith('chrome')).map(attempt => attempt.reason), [reason, reason])
    assert.deepEqual(stepsOf(error.attempts).find(step => step.rung === 'chrome'), { rung: 'chrome', state: 'failed', reason, ms: 0 })
    assert.equal(error.message.split(failure.message).length - 1, 1, error.message)
    assert.doesNotMatch(error.message, /请求未完成/)
    assert.match(error.message, /另存为 PDF 或截图/)
  }
})

test('读正文时浏览器出其他错误：无头 Chrome 一级写浏览器未能完成读取；直接请求的未分类错误不变', async t => {
  const error = await ladderFailing(await browserFault(t))
  assert.deepEqual(error.attempts.find(attempt => attempt.rung === 'chrome').reason, 'browser_error')
  assert.match(error.message, /无头 Chrome：浏览器未能完成读取/)
  assert.doesNotMatch(error.message, /请求未完成/)
  const config = createConfig(Schema).resolveConfig({})
  const fetcher = { async get() { throw Object.assign(Error('网页跳转次数超过 web.maxRedirects'), { code: 'fetch_failed' }) } }
  const ladder = createLadder({ config, fetcher, chrome: { async render() { throw await browserFault(t) } }, ego: { usable: () => false }, siteMemory: { async startRung() {}, async remember() {} }, now: () => 0, readCookies: async () => [] })
  const direct = await ladder.read(url).then(() => assert.fail('读取应当失败'), failure => failure)
  assert.equal(direct.attempts[0].reason, 'request_failed')
})

/** look_fetch：Markdown 照常保存，截图按 render 或保存截图的结果给出一行说明。 */
async function fetchNote(t, { render, saveArtifact, rung = 'chrome', config: overrides = {}, readCookies = async () => [] }) {
  const dir = await scratch(t)
  const config = createConfig(Schema).resolveConfig({ deniedPaths: [], ...overrides })
  const records = new Map()
  const web = createWeb({ config, readCookies, sharp: () => { throw Error('不应处理图片') }, run: async () => { throw Error('不应运行 sips') }, tmpDir: join(dir, 'tmp'), now: () => 0,
    ladder: { async read(target) { return { kind: 'page', page: page(), rung, attempts: [{ rung, ok: true, ms: 1 }], url: target, fetchedAt: 0 } } },
    fetcher: { async get() { throw Error('不应直接请求') } },
    chrome: { render },
    cache: { async get(key) { return records.get(key) }, async put(key, value) { records.set(key, structuredClone(value)) } },
    io: { root: dir, saveArtifact: saveArtifact ?? (async () => { throw Error('不应保存截图') }) },
  })
  const result = await web.fetch(url, { target: url, guardWrite: async path => path, saveTo: join(dir, 'article.md') })
  const notes = result.lines.filter(line => line.startsWith('截图未获取'))
  assert.equal(notes.length, 1, result.lines.join('\n'))
  return notes[0]
}

test('look_fetch 截图失败时，找不到浏览器、浏览器未能启动和 Cookie 副本无法读取都接上原报错，不建议重试', async t => {
  const cookieFailure = { config: cookieSite, rung: 'chrome-cookie', readCookies: async () => { throw Error('ENOENT') }, render: async () => assert.fail('读不到 Cookie 副本时不应启动浏览器') }
  for (const [options, expected] of [
    [{ render: async () => { throw await missingBrowser(t) } }, (await missingBrowser(t)).message],
    [{ render: async () => { throw await unstartableBrowser(t) } }, (await unstartableBrowser(t)).message],
    [cookieFailure, 'Cookie 副本无法读取'],
  ]) {
    const note = await fetchNote(t, options)
    assert.ok(note.startsWith('截图未获取，Markdown 已保留。'), note)
    assert.ok(note.includes(expected), note)
    assert.doesNotMatch(note, /稍后重试/)
  }
})

test('look_fetch 截图失败时，浏览器其他错误和保存截图出错都写明原因，并建议请用户提供截图', async t => {
  const fault = await fetchNote(t, { render: async () => { throw await browserFault(t) } })
  assert.equal(fault, '截图未获取：浏览器未能完成读取，Markdown 已保留。可以请用户提供网页截图。')
  const diskFull = await fetchNote(t, {
    render: async target => ({ status: 200, url: target, html: readableHtml, title: '示例文章', screenshot: Buffer.from('png') }),
    saveArtifact: async () => { throw Object.assign(Error('no space left on device'), { code: 'ENOSPC' }) },
  })
  assert.equal(diskFull, '截图未获取：读取或保存截图时出错，Markdown 已保留。可以请用户提供网页截图。')
})
