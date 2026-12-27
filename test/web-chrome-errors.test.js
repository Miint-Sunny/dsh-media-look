import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../lib/config.js'
import { createChrome } from '../lib/look/web/chrome.js'

const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const edgeExe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const local = 'C:\\Users\\Sample\\AppData\\Local'
const programDirs = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }

/** Windows 默认配置：环境变量和哪些文件存在都由参数给出，不读本机。 */
const windowsConfig = (env, installed) => createConfig(Schema, { platform: 'win32', env, execPath: 'C:\\Program Files\\nodejs\\node.exe', exists: path => installed.includes(path) }).resolveConfig({})
const defaults = createConfig(Schema).resolveConfig({})
const withChrome = (config, chrome) => ({ ...config, web: { ...config.web, chrome: { ...config.web.chrome, ...chrome } } })
const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const macEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
const userChrome = '/Users/sample/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
/** macOS 配置：主目录和哪些文件存在都由参数给出，不读本机。 */
const macConfig = (installed, raw = {}) => createConfig(Schema, { platform: 'darwin', env: { HOME: '/Users/sample' }, exists: path => installed.includes(path) }).resolveConfig(raw)

/** 用假的守卫代理建渲染器，calls 按顺序记下代理启动、浏览器启动和代理关闭。 */
async function renderer(t, config, launch = async () => { throw Error('不应启动浏览器') }) {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'media-look-chrome-errors-'))
  const calls = []
  const instance = createChrome({ config, tmpRoot,
    launch: options => { calls.push(`launch ${options.executablePath}`); return launch(options) },
    proxy: async () => { calls.push('proxy'); return { port: 9, blocked: () => false, async close() { calls.push('proxy closed') } } },
  })
  t.after(async () => { await instance.close(); await rm(tmpRoot, { recursive: true, force: true }) })
  return { instance, tmpRoot, calls }
}

/** 已启动的假浏览器，页面导航按 goto 返回。 */
const startedBrowser = goto => async () => ({
  process: () => null,
  async close() {},
  async newPage() { return { on() {}, isClosed: () => false, async setViewport() {}, async setBypassServiceWorker() {}, async setRequestInterception() {}, goto } },
})

test('宿主没有 ProgramFiles 时，只装在 Program Files 下的 Chrome、Edge 和没装浏览器一样报未找到，不启动浏览器', async t => {
  const installed = [chromeExe, edgeExe]
  assert.equal(windowsConfig({ LOCALAPPDATA: local, ...programDirs }, installed).web.chrome.path, chromeExe)
  for (const config of [windowsConfig({ LOCALAPPDATA: local }, installed), windowsConfig({ LOCALAPPDATA: local, ...programDirs }, [])]) {
    assert.equal(config.web.chrome.path, '')
    const { instance, calls } = await renderer(t, config)
    await assert.rejects(instance.render('https://example.com/', { screenshot: true }), error => {
      assert.equal(error.code, 'fetch_failed')
      assert.match(error.message, /^未找到 Chrome 或 Edge。.*web\.chrome\.path/)
      return true
    })
    assert.deepEqual(calls, [])
  }
})

test('找到浏览器路径但启动失败时，报浏览器未能启动并写出路径和 web.chrome.path，代理和临时配置照常清理', async t => {
  const config = windowsConfig({ LOCALAPPDATA: local, ...programDirs }, [chromeExe])
  assert.equal(config.web.chrome.path, chromeExe)
  // puppeteer-core 25.16.0 启动失败的三类报错：文件不存在、spawn 报错原样抛出、进程启动后立即退出（管道关闭）。
  const failures = [
    Error(`Browser was not found at the configured executablePath (${chromeExe})`),
    Object.assign(Error(`spawn ${chromeExe} EACCES`), { code: 'EACCES', syscall: `spawn ${chromeExe}` }),
    Object.assign(Error('Protocol error (Target.setDiscoverTargets): Target closed'), { name: 'TargetCloseError' }),
  ]
  for (const failure of failures) {
    const { instance, tmpRoot, calls } = await renderer(t, config, async () => { throw failure })
    await assert.rejects(instance.render('https://example.com/', { screenshot: true }), error => {
      assert.equal(error.code, 'fetch_failed')
      assert.match(error.message, /^浏览器未能启动/)
      assert.ok(error.message.includes(chromeExe), error.message)
      assert.match(error.message, /web\.chrome\.path/)
      return true
    })
    assert.deepEqual(calls, ['proxy', `launch ${chromeExe}`, 'proxy closed'])
    assert.deepEqual(await readdir(tmpRoot), [])
  }
})

test('真的 puppeteer：web.chrome.path 指向不存在的文件时报浏览器未能启动', async t => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'media-look-chrome-missing-'))
  t.after(() => rm(tmpRoot, { recursive: true, force: true }))
  const missing = join(tmpRoot, 'no-such-browser')
  const instance = createChrome({ config: withChrome(defaults, { path: missing }), tmpRoot, proxy: async () => ({ port: 9, blocked: () => false, async close() {} }) })
  t.after(() => instance.close())
  await assert.rejects(instance.render('https://example.com/'), error => {
    assert.match(error.message, /^浏览器未能启动/)
    assert.ok(error.message.includes(missing), error.message)
    return true
  })
})

test('浏览器已启动后网页打不开，或启动超过网页超时，仍报原来的网页浏览器错误', async t => {
  // 前两种失败要在网页超时之前发生，超时只用于最后一种。
  const config = withChrome(defaults, { path: chromeExe, pageTimeoutSeconds: 60 })
  const network = await renderer(t, config, startedBrowser(async () => { throw Error('net::ERR_NAME_NOT_RESOLVED at https://example.com/') }))
  await assert.rejects(network.instance.render('https://example.com/'), { code: 'fetch_failed', webReason: 'network_error', message: '网页浏览器无法完成读取' })
  const page = await renderer(t, config, startedBrowser(async () => { throw Error('Navigating frame was detached') }))
  await assert.rejects(page.instance.render('https://example.com/'), error => error.code === 'fetch_failed' && error.webReason === undefined && error.message === '网页浏览器无法完成读取')
  const slow = await renderer(t, withChrome(defaults, { path: chromeExe, pageTimeoutSeconds: 0.05 }), options => new Promise((_resolve, reject) => setTimeout(() => reject(Object.assign(Error('Timed out'), { name: 'TimeoutError' })), options.timeout + 50)))
  await assert.rejects(slow.instance.render('https://example.com/'), { code: 'fetch_failed', webReason: 'timeout', message: '网页浏览器处理超时' })
})

test('macOS 默认位置没有浏览器时和 Windows 一样报未找到 Chrome 或 Edge，不启动浏览器', async t => {
  const config = macConfig([])
  assert.equal(config.web.chrome.path, '')
  const { instance, calls } = await renderer(t, config)
  await assert.rejects(instance.render('https://example.com/', { screenshot: true }), error => {
    assert.equal(error.webReason, 'browser_missing')
    assert.match(error.message, /^未找到 Chrome 或 Edge。.*web\.chrome\.path/)
    return true
  })
  assert.deepEqual(calls, [])
})

test('macOS 和 Windows 一样先找 Chrome 再找 Edge，也找用户自己的 Applications 目录', () => {
  assert.equal(macConfig([macChrome, macEdge]).web.chrome.path, macChrome)
  assert.equal(macConfig([macEdge]).web.chrome.path, macEdge)
  assert.equal(macConfig([userChrome, macEdge]).web.chrome.path, userChrome)
})

test('macOS 上用户自己填的路径不存在时，照旧报浏览器未能启动并写出这个路径', async t => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'media-look-chrome-own-'))
  t.after(() => rm(tmpRoot, { recursive: true, force: true }))
  const own = '/Users/sample/Apps/Chromium.app/Contents/MacOS/Chromium'
  const config = macConfig([], { web: { chrome: { path: own } } })
  assert.equal(config.web.chrome.path, own)
  const instance = createChrome({ config, tmpRoot, proxy: async () => ({ port: 9, blocked: () => false, async close() {} }) })
  t.after(() => instance.close())
  await assert.rejects(instance.render('https://example.com/'), error => {
    assert.equal(error.webReason, 'browser_failed')
    assert.ok(error.message.startsWith(`浏览器未能启动：${own}。`), error.message)
    return true
  })
})
