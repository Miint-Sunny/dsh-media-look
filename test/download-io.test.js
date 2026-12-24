import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DownloadManager } from '../lib/download.js'
import { createDownloadIo, ytDlpError } from '../lib/download-io.js'
import { createIo, FileStore } from '../lib/io.js'
import { PASSWORDS, browserFixture } from './support/browser-fixture.js'
import { tempDir } from './support/temp-dir.js'

test('下载目录的祖先可以是符号链接，文件核对、移除和未完成下载清理正常', async () => {
  const dir = await tempDir('look-download-parent-link-')
  const actual = join(dir, 'actual'), alias = join(dir, 'alias')
  await mkdir(actual)
  await symlink(actual, alias, 'dir')
  const config = {
    cache: { dir: join(alias, 'cache') }, ffmpegPath: 'fixture-ffmpeg', process: {},
    download: { dir: join(alias, 'downloads'), command: 'fixture-yt-dlp', timeoutSeconds: 1,
      socketTimeoutSeconds: 1, retries: 0, maxFileMB: 1, cookiesFromBrowser: [] },
  }
  const io = createDownloadIo(config, createIo(config, { run: async (_command, args) => {
    const path = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4')
    await writeFile(path, 'downloaded media')
    return { stdout: path }
  } }))
  await io.initialize()
  const record = { id: 'complete', url: 'https://example.test/video' }
  Object.assign(record, await io.download(record, 720))
  assert.equal(await io.sameFile(record), true)
  assert.equal(await io.missing(record), false)
  await io.remove(record)
  assert.equal(await io.missing(record), true)

  await mkdir(join(io.root, 'incomplete'))
  await writeFile(join(io.root, 'incomplete', 'media.mp4.part'), 'partial')
  await io.removeIncomplete({ id: 'incomplete' })
  await assert.rejects(stat(join(io.root, 'incomplete')), { code: 'ENOENT' })

  const outside = join(dir, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'media.mp4'), 'keep')
  await symlink(outside, join(io.root, 'replacement'), 'dir')
  const replaced = { id: 'replacement', path: join(io.root, 'replacement', 'media.mp4'), identity: record.identity }
  assert.equal(await io.sameFile(replaced), false)
  await assert.rejects(io.removeIncomplete(replaced), /目录发生变化/)
  assert.equal(await readFile(join(outside, 'media.mp4'), 'utf8'), 'keep')

  await rename(alias, join(dir, 'old-alias'))
  const other = join(dir, 'other')
  await mkdir(join(other, 'downloads'), { recursive: true })
  await symlink(other, alias, 'dir')
  await assert.rejects(io.removeIncomplete({ id: 'incomplete' }), { code: 'outside_roots' })
})

test('下载登记损坏时停止复用和清理，修复后按下载目录的真实路径核对归属', async () => {
  const dir = await realpath(await tempDir('look-download-index-'))
  await mkdir(join(dir, 'actual'))
  await symlink('actual', join(dir, 'alias'), 'dir')
  const config = { download: { dir: join(dir, 'alias/downloads'), allowedHosts: ['example.test'] } }
  const io = createDownloadIo(config, { withLock: async (_, signal, work) => work(signal) })
  const store = new FileStore(join(io.root, 'state'))
  const manager = new DownloadManager({ config, io, store, now: () => 1 })
  await io.initialize()
  const url = 'https://example.test/video', path = join(io.root, 'item/media.mp4')
  await mkdir(join(io.root, 'item'))
  await writeFile(path, 'media')
  const { dev, ino, size, mtimeMs } = await stat(path)
  const record = { id: 'item', status: 'ready', url, path, createdAt: 0, expiresAt: 100, sizeBytes: size, reservedBytes: 0, identity: { dev, ino, size, mtimeMs } }
  const real = await realpath(path)
  for (const damaged of ['{', JSON.stringify({ version: 1, records: [{ ...record, expiresAt: 0 }, null] })]) {
    await store.write('downloads', damaged)
    for (const check of [() => manager.lookup(real), () => manager.lookupUrl(url), () => manager.cleanup()]) {
      await assert.rejects(check, error => error.message.includes(store.path('downloads')))
    }
    assert.equal(await store.read('downloads'), damaged)
    assert.equal(await readFile(path, 'utf8'), 'media')
  }
  await store.write('downloads', JSON.stringify({ version: 1, records: [record] }))
  assert.equal((await manager.lookup(real)).path, path)
  assert.equal((await manager.lookupUrl(url)).path, path)
})

test('按顺序检测浏览器：第一个有登录 Cookie 的浏览器的 Cookie 导出成临时文件交给 yt-dlp，调用结束后删除；都没有时不带 Cookie', async () => {
  const login = { host: '.bilibili.com', name: 'SESSDATA', value: 'login' }, visitor = { host: '.bilibili.com', name: 'buvid3', value: 'visitor' }
  const signedIn = await browserFixture({ ego: { cookies: [visitor, { host: '.b23.tv', name: 'visit', value: 'short' }] }, chrome: { cookies: [login, { host: '.example.com', name: 'other_site', value: 'x' }] } })
  const signedOut = await browserFixture({ ego: { cookies: [visitor] }, chrome: { cookies: [visitor] } })
  const dir = await tempDir('look-download-browser-')
  const config = {
    cache: { dir: join(dir, 'cache') }, ffmpegPath: 'fixture-ffmpeg',
    process: { timeoutSeconds: 120, maxOutputMB: 1, killGraceMs: 50 },
    download: { dir: join(dir, 'downloads'), command: 'fixture-yt-dlp', timeoutSeconds: 3, socketTimeoutSeconds: 1, retries: 0, maxFileMB: 1, visualHeight: 720,
      allowedHosts: ['www.bilibili.com', 'bilibili.com', 'b23.tv', 'example.com'], cookiesFile: '', cookiesFromBrowser: ['ego lite:日常', 'chrome', 'safari', 'edge'] },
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
  for (const url of ['https://www.bilibili.com/video/BV1fixture', 'https://b23.tv/fixture']) {
    assert.deepEqual(await io.cookieSource(url), { kind: 'browser', chosen: 'Chrome「默认」', checked: ['ego lite「日常」', 'Chrome「默认」'] })
  }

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
  // 只替换外部程序：元信息只有一路音频；下载时按 -o 写一个音频文件并打印路径。
  const mediaIo = createIo(config, { run: async (_command, args) => {
    observed.push(args)
    if (args.includes('--dump-single-json')) return { stdout: JSON.stringify({ webpage_url: url, title: 't', duration: 100, formats: [{ vcodec: 'none', acodec: 'mp4a', tbr: 64 }] }) }
    const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'm4a')
    await writeFile(out, 'audio')
    return { stdout: `${out}\n` }
  } })
  const io = createDownloadIo(config, mediaIo, { platform: 'darwin' })
  await io.initialize()
  const manager = new DownloadManager({ config, io })
  const plan = await manager.plan({ url, focus: 'audio' })
  assert.equal(plan.estimatedBytes, 64 * 100 * 125)
  assert.equal(observed[0][observed[0].indexOf('-f') + 1], 'bestaudio')
  const file = await io.download({ id: 'audio', url }, null, undefined, { audio: true })
  const args = observed.at(-1)
  assert.equal(args[args.indexOf('-f') + 1], 'bestaudio')
  assert.equal(args.includes('--merge-output-format'), false)
  assert.equal(args[args.indexOf('--http-chunk-size') + 1], '10M')
  assert.match(file.path, /media\.m4a$/)
  await io.removeIncomplete({ id: 'audio' })
})

test('元信息命令改写的浏览器 Cookie 副本不会传给下载命令', async () => {
  const dir = await realpath(await tempDir('look-cookie-command-'))
  const { paths } = await browserFixture({ chrome: { cookies: [{ host: '.bilibili.com', name: 'SESSDATA', value: 'login' }] } })
  const config = { cache: { dir: join(dir, 'cache') }, ffmpegPath: 'fixture', process: {},
    download: { dir: join(dir, 'downloads'), allowedHosts: ['www.bilibili.com'], cookiesFromBrowser: ['chrome'],
      command: 'fixture-yt-dlp', timeoutSeconds: 10, visualHeight: 720, maxFileMB: 1 } }
  const copies = [], contents = []
  const mediaIo = createIo(config, { run: async (cmd, args) => {
    if (cmd === '/usr/bin/security') return { stdout: PASSWORDS.chrome }
    const file = args[args.indexOf('--cookies') + 1]
    copies.push(file)
    contents.push(await readFile(file, 'utf8'))
    if (args.includes('--dump-single-json')) {
      await writeFile(file, '# modified by metadata')
      return { stdout: '{"duration":5}' }
    }
    const output = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4')
    await writeFile(output, 'data')
    return { stdout: output }
  } })
  const io = createDownloadIo(config, mediaIo, { platform: 'darwin', browserPaths: paths })
  await io.initialize()
  const url = 'https://www.bilibili.com/video/BVfixture'
  await io.withCookieSession(async () => {
    await io.metadata(url)
    await io.download({ url, id: 'sample' }, 720)
    assert.match(contents[1], /SESSDATA/)
    assert.doesNotMatch(contents[1], /modified/)
    for (const path of copies) await assert.rejects(stat(path), { code: 'ENOENT' })
  })
})
