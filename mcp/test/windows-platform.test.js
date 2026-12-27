import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import sharp from 'sharp'
import { createDownloadIo } from '../../lib/download-io.js'
import { createIo } from '../../lib/io.js'
import { resolveLookConfig } from '../../lib/look/config.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createPathGuard } from '../../lib/look/paths.js'
import { createLookService } from '../../lib/look/service.js'
import { windowsZip } from './fixtures/doc/windows-zip.js'
import { createOffice } from '../../lib/look/doc/office.js'
import { createEnvironment } from '../../lib/look/environment.js'
import { loadImage } from '../../lib/look/image.js'
import { routeAsr, routeOcr } from '../../lib/look/router.js'
import { createScreen } from '../../lib/look/screen.js'
import { createSettings } from '../../lib/look/settings.js'
import { createLookTemp } from '../../lib/look/temp.js'
import { probeMedia } from '../../lib/probe.js'

const platform = 'win32'
const forbidden = () => assert.fail('此调用不应运行')
const configAt = (dir, raw = {}) => resolveLookConfig(raw, { Schema, home: dir, dataDir: dir, file: join(dir, 'config.json') })
async function scratch(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'media-look-win-test-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('Windows 电源状态缺省按电源供电处理，并保留手动配置', async t => {
  const dir = await scratch(t)
  let attempts = 0
  for (const [power, expected] of [['auto', 'ac'], ['battery', 'battery']]) {
    const env = createEnvironment({ config: configAt(dir, { router: { power } }), run: () => { attempts++ }, platform })
    assert.equal(await env.power(), expected)
  }
  assert.equal(attempts, 0)
})

test('Windows 工作目录独立，sweep 保留旧目录，close 清理本次空目录', async t => {
  const dir = await scratch(t)
  const old = join(dir, 'look-tmp', 'host-1-abcdef')
  await mkdir(old, { recursive: true })
  await writeFile(join(old, 'old.txt'), 'keep')
  const temp = await createLookTemp(dir, { platform, tempRoot: dir })
  try {
    assert.equal(dirname(temp.path), dir)
    assert.deepEqual(await readdir(temp.path), [])
    await temp.sweep()
  } finally {
    await temp.close()
  }
  assert.deepEqual(await readdir(dir), ['look-tmp'])
  assert.equal(await readFile(join(old, 'old.txt'), 'utf8'), 'keep')
})

test('Windows 本机专用目标返回现有错误类型且不启动 macOS 工具', async t => {
  const dir = await scratch(t), config = configAt(dir), run = forbidden
  const screen = createScreen({ config, run, platform })
  const office = createOffice({ config, run, tmpDir: dir, platform })
  const file = join(dir, 'sample.heic')
  await writeFile(file, 'invalid image fixture')
  try {
    await assert.rejects(() => screen.look({ kind: 'screen' }), { name: 'LookError', code: 'unsupported', message: /Windows.*屏幕/ })
    await assert.rejects(() => screen.look({ kind: 'windows' }), { code: 'unsupported', message: /Windows.*窗口/ })
    await assert.rejects(async () => office.exportWithApp('Pages', join(dir, 'sample.pages'), 'docx'), { code: 'unsupported', message: /Windows.*iWork/ })
    await assert.rejects(() => loadImage({ realPath: file, size: 21 }, { config, sharp, image: config.look.image, run, tmpDir: dir, platform }),
      { code: 'unsupported', message: /Windows.*HEIC.*PNG/ })
  } finally {
    await office.close()
  }
})

test('Windows 自动选用云端转写和 OCR，本机专用请求有明确提示', async t => {
  const config = configAt(await scratch(t), { fallback: ['moss', 'openai'] })
  const environment = { online: async () => true, power: async () => 'ac' }
  const asr = await routeAsr({ config, environment, platform })
  assert.equal(asr.args.prefer, 'gemini')
  assert.deepEqual(asr.args.fallback, ['openai'])
  await assert.rejects(routeAsr({ config, environment, platform, engine: 'parakeet' }),
    { name: 'LookError', code: 'unsupported', message: /Windows.*本机语音转写/ })
  const blocked = await routeAsr({ config: { ...config, router: { ...config.router, pluggedCloudWhenSlow: false } },
    environment: { ...environment, online: forbidden }, platform })
  assert.equal(blocked.transcribe, false)
  const offline = await routeAsr({ config, environment: { ...environment, online: async () => false }, platform })
  assert.equal(offline.transcribe, false)
  for (const kind of ['lines', 'layout']) {
    const ocr = await routeOcr({ config, environment, platform, kind })
    assert.deepEqual(ocr.order, ['gemini'])
    await assert.rejects(routeOcr({ config: { ...config, ocr: { ...config.ocr, pluggedCloudWhenSlow: false } },
      environment: { ...environment, online: forbidden }, platform, kind }), { code: 'unsupported' })
    await assert.rejects(routeOcr({ config: { ...config, offlineOnly: true }, environment: { online: forbidden }, platform, kind }),
      { name: 'LookError', code: 'unsupported', message: /Windows.*本机/ })
  }
})

test('Windows 设置数据说明宿主能力', async t => {
  const settings = createSettings({ home: await scratch(t), env: {}, Schema, platform })
  const result = await settings.read()
  assert.deepEqual(result.capabilities, { screen: false, localAsr: false, localOcr: false, localLayout: false, iWork: false, pdf: true })
})

test('Windows Office 从私有目录执行套件并移走输出，离线模式跳过无网络隔离的转换', async t => {
  const dir = await scratch(t), kit = join(dir, 'kit.mjs'), input = join(dir, 'document.doc')
  await writeFile(input, 'sample')
  await writeFile(kit, [
    "import { readFile, writeFile } from 'node:fs/promises'",
    "import { join } from 'node:path'",
    "export async function createConverter(options) {",
    "  if (process.cwd() !== process.env.TEMP || process.cwd() !== process.env.USERPROFILE || process.env.APPDATA !== process.cwd() || process.env.MEDIA_LOOK_TEST_SECRET) throw Error('environment')",
    // process.maxOutputMB 只限子进程的 stdout。Kit 写到磁盘的页面图用它自己的默认上限，和 Mac 一样。
    "  if (options.timeoutMs !== 120000 || options.maxOutputBytes !== undefined) throw Error('limits')",
    "  return { convert: async ({ inputPath, outputPath }) => {",
    "    if (inputPath !== join(process.cwd(), 'input.doc') || (await readFile(inputPath, 'utf8')) !== 'sample') throw Error('input')",
    "    await writeFile(outputPath, 'converted')",
    "  }, dispose: async () => {} }",
    "}",
  ].join('\n'))
  const config = configAt(dir, { doc: { office: { kit, timeoutSeconds: 120 } }, process: { maxOutputMB: 1 } })
  const options = { config, tmpDir: dir, platform, windowsTempRoot: dir, env: { SystemRoot: 'C:\\Windows', MEDIA_LOOK_TEST_SECRET: 'synthetic' } }
  const office = createOffice(options)
  try {
    assert.equal(await office.available(), true)
    const output = await office.convert(input, 'txt')
    assert.equal(await readFile(output, 'utf8'), 'converted')
    assert.deepEqual((await readdir(dir)).sort(), ['document.doc', 'kit.mjs', output.split(/[/\\]/).at(-1)].sort())
  } finally {
    await office.close()
  }
  assert.deepEqual((await readdir(dir)).sort(), ['document.doc', 'kit.mjs'])
  const offline = createOffice({ ...options, config: { ...config, offlineOnly: true }, run: forbidden })
  assert.equal(await offline.available(), false)
  await assert.rejects(() => offline.convert(input, 'txt'), { code: 'unavailable', message: /隔离网络/ })
  await offline.close()
})

test('找不到 ffmpeg、ffprobe、yt-dlp 时提示安装及对应设置', async t => {
  const dir = await scratch(t)
  const config = configAt(dir, {
    ffmpegPath: join(dir, 'missing-ffmpeg'), ffprobePath: join(dir, 'missing-ffprobe'),
    download: { command: join(dir, 'missing-yt-dlp') },
  })
  const io = createIo(config), downloads = createDownloadIo(config, io)
  await assert.rejects(io.withAudio(join(dir, 'sample'), { start: 0, end: 1, audioStream: 0 }, forbidden),
    { code: 'unavailable', message: /FFmpeg.*ffmpegPath/i })
  await assert.rejects(probeMedia(join(dir, 'sample'), { run: io.run, config }),
    { code: 'unavailable', message: /FFmpeg.*ffprobePath/i })
  await assert.rejects(downloads.metadata('https://www.bilibili.com/video/BV1example'),
    { code: 'unavailable', message: /yt-dlp.*download.command/ })
})

test('Windows 将带引号和通配符的文件名作为字面路径交给系统关联应用', async () => {
  const { openDefaultFile } = await import('../../lib/look/open-file.js')
  const file = "C:\\Users\\Sample\\文件's [1] & data.json"
  await openDefaultFile(file, { platform, env: { SystemRoot: 'D:\\Windows' }, async run(executable, args) {
    assert.equal(executable, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    const command = Buffer.from(args.at(-1), 'base64').toString('utf16le')
    assert.match(command, /Invoke-Item -LiteralPath /)
    assert.ok(!command.includes(file))
    const encodedPath = /FromBase64String\('([^']+)'\)/.exec(command)[1]
    assert.equal(Buffer.from(encodedPath, 'base64').toString('utf16le'), file)
  } })
})

test('Windows 文件夹和 ZIP 工具不依赖 /dev/fd，读取条目且拒绝 Windows 设备名', async t => {
  const dir = await scratch(t), work = join(dir, 'work'), input = join(dir, 'samples')
  const config = configAt(dir), target = join(input, 'pack.zip')
  await mkdir(input)
  await writeFile(target, windowsZip([{ name: 'note.txt', data: 'window zip marker' }, { name: 'NUL.txt', data: 'device' }]))
  await sharp({ create: { width: 18, height: 24, channels: 3, background: 'white' } }).png().toFile(join(input, 'photo.png'))
  const open = fs.open
  fs.open = async (path, ...args) => {
    if (typeof path === 'string' && path.startsWith('/dev/fd/')) throw Object.assign(Error('no /dev/fd'), { code: 'ENOENT' })
    return open(path, ...args)
  }
  syncBuiltinESMExports()
  t.after(() => { fs.open = open; syncBuiltinESMExports() })
  const service = createLookService({ config, platform, sharp, tmpDir: work, waitMs: 60000,
    guard: createPathGuard({ allowedRoots: [dir], deniedPaths: [], configFile: 'fixture' }),
    jobs: createJobs({ keepMs: 0 }), docs: createDocs({ config, tmpDir: work, sharp, platform }),
  })
  const folder = await service.look({ target: input })
  assert.match(folder.material.join('\n'), /ZIP 压缩包｜2 个条目/)
  assert.match(folder.material.join('\n'), /图片｜18×24/)
  const archive = await service.look({ target })
  assert.equal(archive.kind, 'doc', archive.lines.join(' '))
  const hit = await service.find({ target, query: 'note' })
  assert.match(hit.material.join('\n'), /note\.txt/)
  const zoom = name => service.zoom({ target, at: archive.ui.toc.find(row => row.label === name).anchor })
  assert.match((await zoom('note.txt')).material.join('\n'), /window zip marker/)
  assert.equal((await zoom('NUL.txt')).code, 'unsupported')
})

test('Windows 未确认 Office 子进程退出时保留独立暂存目录', async t => {
  const dir = await scratch(t), parent = join(dir, 'staging'), work = join(dir, 'result')
  const kit = join(dir, 'kit.mjs'), input = join(dir, 'document.doc')
  await writeFile(kit, '')
  await writeFile(input, 'sample')
  const config = configAt(dir, { doc: { office: { kit } } })
  const office = createOffice({ config, tmpDir: work, platform, windowsTempRoot: parent,
    run: async () => { throw Object.assign(Error('taskkill fixture'), { interruption: 'timeout', treeStopFailed: true }) },
  })
  try {
    await assert.rejects(() => office.convert(input, 'txt'), { code: 'unavailable', message: /未确认子进程全部退出/ })
  } finally {
    await office.close()
  }
  const [kept] = await readdir(parent)
  assert.equal(await readFile(join(parent, kept, 'input.doc'), 'utf8'), 'sample')
})
