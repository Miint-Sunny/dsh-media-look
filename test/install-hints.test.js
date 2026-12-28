/** 缺程序或模型时，结果里要有能直接运行的命令：全新用户只装了插件，模型据此征得同意后替用户装好。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../lib/dsh-config.js'
import { createAsrEngines } from '../lib/engines.js'
import { createIo } from '../lib/io.js'
import { ocrInstall } from '../lib/look/install-hints.js'

test('没有下载转写模型：写出 speech 的下载命令；模型目录由用户指定时只写配置项', async t => {
  const home = await mkdtemp(join(tmpdir(), 'look-hints-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const failure = async (asr, id) => {
    const config = resolveConfig({ cache: { dir: join(home, 'cache') }, ...(asr ? { asr } : {}) })
    const io = createIo(config, { env: {}, platform: 'darwin' })
    const engine = createAsrEngines({ io, config, cloud: {}, home, platform: 'darwin' }).find(item => item.id === id)
    return engine.transcribe({ audioPath: '/a.wav', chunk: { start: 0, end: 10 }, config: config.asr[id] }).then(() => '', error => error.message)
  }
  assert.match(await failure(undefined, 'moss'), /需经用户批准后运行 brew install speech && speech transcribe \/System\/Library\/Sounds\/Glass\.aiff --engine moss --backend mlx/)
  assert.match(await failure(undefined, 'parakeet'), /需经用户批准后运行 brew install speech && speech transcribe \/System\/Library\/Sounds\/Glass\.aiff --engine parakeet/)
  const custom = await failure({ moss: { model: join(home, 'my-moss') } }, 'moss')
  assert.match(custom, /asr\.moss\.model/)
  assert.doesNotMatch(custom, /speech transcribe/)
})

test('没有安装 FFmpeg、yt-dlp：macOS 写出 brew 命令，Windows 写加入 PATH', async () => {
  const failure = async (platform, command) => {
    const config = resolveConfig({ ffprobePath: '/none/ffprobe', download: { command: '/none/yt-dlp' } })
    const run = async () => { throw Object.assign(Error('spawn ENOENT'), { code: 'ENOENT' }) }
    const io = createIo(config, { env: {}, platform, run })
    return (command === 'ffprobe' ? io.probe('/a.mp4') : io.run(config.download.command, ['--version'])).then(() => '', error => error.message)
  }
  assert.match(await failure('darwin', 'ffprobe'), /^未找到 FFmpeg（ffprobe）。需经用户批准后运行 brew install ffmpeg，或在 ffprobePath 中填写/)
  assert.match(await failure('win32', 'ffprobe'), /^未找到 FFmpeg（ffprobe）。请安装并将其加入 PATH，或在 ffprobePath 中填写/)
})

test('没有安装本机文字识别：DSH 插件写目录里的脚本，不写本机路径', () => {
  assert.match(ocrInstall('--install'), /README.*插件目录.*scripts\/install-ocr\.mjs --install$/)
})
