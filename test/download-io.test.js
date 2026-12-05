import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDownloadIo, ytDlpError } from '../lib/download-io.js'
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

test('下载视频时按 10 MB 分块请求，读元信息时不分块；yt-dlp 失败时报错带上它最后一条 ERROR 的原因，不带下载地址', async () => {
  const dir = await tempDir('look-download-chunk-')
  const config = {
    cache: { dir: join(dir, 'cache') }, ffmpegPath: 'fixture-ffmpeg',
    process: { timeoutSeconds: 120, maxOutputMB: 1, killGraceMs: 50 },
    download: { dir: join(dir, 'downloads'), command: 'fixture-yt-dlp', timeoutSeconds: 3, socketTimeoutSeconds: 1, retries: 0, maxFileMB: 1, visualHeight: 720,
      allowedHosts: ['www.bilibili.com', 'bilibili.com', 'b23.tv'], cookiesFile: '', cookiesFromBrowser: '' },
  }
  const observed = []
  // 只替换外部程序：yt-dlp 照哔哩哔哩 Akamai 镜像拒绝整段请求时的输出失败。
  const mediaIo = createIo(config, { run: async (command, args) => {
    observed.push(args)
    throw Object.assign(Error('yt-dlp failed'), { exitCode: 1, stderr: '[debug] Invoking http downloader on "https://upos-hz-mirrorakam.akamaized.net/v.m4s?upsig=secret"\nERROR: unable to download video data: HTTP Error 403: Forbidden\n' })
  } })
  const io = createDownloadIo(config, mediaIo, { platform: 'darwin' })
  await io.initialize()
  await assert.rejects(io.download({ id: 'fixture', url: 'https://www.bilibili.com/video/BV1fixture' }, 720), error =>
    error.message === 'yt-dlp 执行失败（退出码 1：unable to download video data: HTTP Error 403: Forbidden），请检查链接、下载用的 Cookie 和站点支持情况')
  await io.removeIncomplete({ id: 'fixture' })
  await assert.rejects(io.metadata('https://www.bilibili.com/video/BV1fixture'), /HTTP Error 403/)
  const [download, metadata] = observed
  assert.equal(download[download.indexOf('--http-chunk-size') + 1], '10M')
  assert.equal(metadata.includes('--http-chunk-size'), false)
  assert.equal(ytDlpError('ERROR: [BiliBili] BV1: 下载失败 https://example.test/a?token=x\nERROR: 最后一条 https://example.test/b?sign=y\n'), '最后一条 <链接>')
  assert.equal(ytDlpError(undefined), '')
})

test('只下载音频：yt-dlp 取 bestaudio、不合并画面，照样按 10 MB 分块；元信息给出音频的大小估算', async () => {
  const dir = await tempDir('look-download-audio-')
  const url = 'https://www.bilibili.com/video/BV1fixture'
  const config = {
    cache: { dir: join(dir, 'cache') }, ffmpegPath: 'fixture-ffmpeg',
    process: { timeoutSeconds: 120, maxOutputMB: 1, killGraceMs: 50 },
    download: { dir: join(dir, 'downloads'), command: 'fixture-yt-dlp', timeoutSeconds: 3, socketTimeoutSeconds: 1, retries: 0, maxFileMB: 10, speechHeight: 480, visualHeight: 720,
      allowedHosts: ['www.bilibili.com', 'bilibili.com', 'b23.tv'], cookiesFile: '', cookiesFromBrowser: '' },
  }
  const observed = []
  // 只替换外部程序：元信息里有一路画面、一路音频；下载时按 -o 写一个音频文件并打印路径。
  const mediaIo = createIo(config, { run: async (_command, args) => {
    observed.push(args)
    if (args.includes('--dump-single-json')) return { stdout: JSON.stringify({ webpage_url: url, title: 't', duration: 100, formats: [{ vcodec: 'avc1', acodec: 'none', height: 480, filesize: 5000 }, { vcodec: 'none', acodec: 'mp4a', tbr: 64 }] }) }
    const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'm4a')
    await writeFile(out, 'audio')
    return { stdout: `${out}\n` }
  } })
  const io = createDownloadIo(config, mediaIo, { platform: 'darwin' })
  await io.initialize()
  assert.equal((await io.metadata(url)).estimates.audio, 64 * 100 * 125)
  const file = await io.download({ id: 'audio', url }, null, undefined, { audio: true })
  const args = observed.at(-1)
  assert.equal(args[args.indexOf('-f') + 1], 'bestaudio')
  assert.equal(args.includes('--merge-output-format'), false)
  assert.equal(args[args.indexOf('--http-chunk-size') + 1], '10M')
  assert.match(file.path, /media\.m4a$/)
  await io.removeIncomplete({ id: 'audio' })
})
