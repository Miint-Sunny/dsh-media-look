import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDownloadIo } from '../lib/download-io.js'
import { createIo } from '../lib/io.js'
import { PASSWORDS, browserFixture } from './support/browser-fixture.js'
import { tempDir } from './support/temp-dir.js'

test('按顺序检测浏览器：第一个有登录 Cookie 的浏览器的 Cookie 导出成临时文件交给 yt-dlp，调用结束后删除；都没有时不带 Cookie', async () => {
  const login = { host: '.bilibili.com', name: 'SESSDATA', value: 'login' }, visitor = { host: '.bilibili.com', name: 'buvid3', value: 'visitor' }
  const signedIn = await browserFixture({ ego: { cookies: [visitor] }, chrome: { cookies: [login, { host: '.example.com', name: 'other_site', value: 'x' }] } })
  const signedOut = await browserFixture({ ego: { cookies: [visitor] }, chrome: { cookies: [visitor] } })
  const dir = await tempDir('look-download-browser-')
  const config = {
    cache: { dir: join(dir, 'cache') }, ffmpegPath: 'fixture-ffmpeg',
    process: { timeoutSeconds: 120, maxOutputMB: 1, killGraceMs: 50 },
    download: { dir: join(dir, 'downloads'), command: 'fixture-yt-dlp', timeoutSeconds: 3, socketTimeoutSeconds: 1, retries: 0, maxFileMB: 1, visualHeight: 720,
      allowedHosts: ['www.bilibili.com', 'bilibili.com', 'b23.tv'], cookiesFile: '', cookiesFromBrowser: ['ego lite:日常', 'chrome', 'safari', 'edge'] },
  }
  let keychain = [], cookieFile, cookieText, ytArgs
  // 只替换外部程序：钥匙串返回假密钥，yt-dlp 在运行时读一遍收到的 Cookie 文件。
  const mediaIo = createIo(config, { run: async (command, args) => {
    if (command === '/usr/bin/security') { keychain.push(args.at(-1)); return { stdout: `${PASSWORDS.chrome}\n` } }
    assert.equal(command, 'fixture-yt-dlp')
    ytArgs = args
    cookieFile = args.includes('--cookies') ? args[args.indexOf('--cookies') + 1] : undefined
    cookieText = cookieFile && await readFile(cookieFile, 'utf8')
    return { stdout: JSON.stringify({ webpage_url: 'https://www.bilibili.com/video/BV1fixture', title: 'fixture', duration: 10, formats: [] }) }
  } })
  const io = createDownloadIo(config, mediaIo, { platform: 'darwin', browserPaths: signedIn.paths })
  await io.initialize()
  assert.equal((await io.metadata('https://www.bilibili.com/video/BV1fixture')).title, 'fixture')
  assert.deepEqual(keychain, ['Chrome Safe Storage'])
  assert.equal(ytArgs.includes('--cookies-from-browser'), false)
  assert.match(cookieText, /\tSESSDATA\tlogin\n/)
  assert.doesNotMatch(cookieText, /other_site/)
  await assert.rejects(stat(cookieFile), { code: 'ENOENT' }, '临时 Cookie 文件在 yt-dlp 结束后删除')
  assert.deepEqual(await io.cookieSource(), { kind: 'browser', chosen: 'Chrome「默认」', checked: ['ego lite「日常」', 'Chrome「默认」'] })

  keychain = []
  const none = createDownloadIo(config, mediaIo, { platform: 'darwin', browserPaths: signedOut.paths })
  await none.metadata('https://www.bilibili.com/video/BV1fixture')
  assert.deepEqual(keychain, [])
  assert.deepEqual([ytArgs.includes('--no-cookies'), ytArgs.includes('--cookies')], [true, false])
  assert.deepEqual(await none.cookieSource(), { kind: 'browser', chosen: undefined, checked: ['ego lite「日常」', 'Chrome「默认」', 'Safari', 'Edge'] })
})

test('仅探测时说明 Cookie 来源：副本文件、交给 yt-dlp 的浏览器名、未设置', async () => {
  const dir = await tempDir('look-download-source-')
  const io = cookies => createDownloadIo({ cache: { dir: join(dir, 'cache') }, ffmpegPath: 'fixture-ffmpeg', process: { timeoutSeconds: 1, maxOutputMB: 1, killGraceMs: 50 },
    download: { dir: join(dir, 'downloads'), command: 'fixture-yt-dlp', timeoutSeconds: 1, socketTimeoutSeconds: 1, retries: 0, allowedHosts: ['bilibili.com'], cookiesFile: '', cookiesFromBrowser: '', ...cookies } }, { temp: () => assert.fail('不应检测浏览器') }, { platform: 'darwin' })
  assert.deepEqual(await io({ cookiesFile: '/fixture/b.txt' }).cookieSource(), { kind: 'file' })
  assert.deepEqual(await io({ cookiesFromBrowser: 'firefox' }).cookieSource(), { kind: 'yt-dlp', value: 'firefox' })
  assert.deepEqual(await io({}).cookieSource(), { kind: 'none' })
})

for (const operation of ['metadata', 'download']) {
  test(`TM-002 Windows ${operation} 将进程树取消与超时要求传至执行器`, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-download-stop-')))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const config = {
      cache: { dir: join(dir, 'cache') }, ffmpegPath: 'fixture-ffmpeg',
      process: { timeoutSeconds: 120, maxOutputMB: 1, killGraceMs: 50 },
      download: { dir: join(dir, 'downloads'), command: 'fixture-yt-dlp', timeoutSeconds: 3,
        socketTimeoutSeconds: 1, retries: 0, maxFileMB: 1, visualHeight: 720 },
    }
    const abort = new AbortController(), observed = []
    // Only the external executable is replaced; download and media IO option handling remain real.
    const mediaIo = createIo(config, { run: async (command, args, options) => {
      observed.push({ command, args, options })
      throw Object.assign(Error('synthetic interruption'), { exitCode: 1 })
    } })
    const io = createDownloadIo(config, mediaIo, { platform: 'win32' })
    await io.initialize()
    const url = 'https://example.test/video'
    await assert.rejects(operation === 'metadata' ? io.metadata(url, abort.signal)
      : io.download({ id: 'fixture', url }, 720, abort.signal), /退出码 1/)
    assert.equal(observed.length, 1)
    const [{ command, args, options }] = observed
    assert.equal(command, 'fixture-yt-dlp')
    assert.equal(args.includes(operation === 'metadata' ? '--dump-single-json' : '--remux-video'), true)
    assert.equal(options.signal, abort.signal)
    assert.equal(options.timeoutMs, 3000)
    assert.equal(options.windowsTree, true, '取消和超时必须终止下载器创建的后代')
    if (operation === 'download') await io.removeIncomplete({ id: 'fixture' })
  })
}
