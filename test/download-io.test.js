import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDownloadIo } from '../lib/download-io.js'
import { createIo } from '../lib/io.js'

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
