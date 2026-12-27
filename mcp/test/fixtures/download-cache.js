import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { Cache } from '../../../lib/cache.js'
import { DownloadManager } from '../../../lib/download.js'
import { createDownloadIo } from '../../../lib/download-io.js'
import { createIo, FileStore } from '../../../lib/io.js'
import { MediaLens } from '../../../lib/service.js'
import { resolveLookConfig } from '../../../lib/look/config.js'
import { createAv } from '../../../lib/look/av.js'
import { createJobs } from '../../../lib/look/jobs.js'
import { createMcpHost } from '../../../lib/look/mcp-host.js'
import { createPathGuard } from '../../../lib/look/paths.js'
import { createLookService } from '../../../lib/look/service.js'

/** Real media/cache services; only the yt-dlp network boundary returns local synthetic media.
 * videoAudio puts a sound track into the downloaded video: 'same' muxes the packets of the audio-only download, 'other' a different recording.
 * opus makes the audio-only download Opus in WebM, as YouTube serves it, instead of AAC in M4A. */
export async function downloadCacheFixture(t, { waitMs = 120000, beforeDownload, audioFormat = true, videoAudio, opus = false, seconds = 2, online = false, config: overrides = {} } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-url-cache-'))), local = join(dir, 'local')
  let media, now = Date.now(), forbidDownload = false
  t.after(async () => { await media?.dispose(); await rm(dir, { recursive: true, force: true }) })
  await mkdir(local)
  const input = join(local, 'silent.mp4')
  await promisify(execFile)('/opt/homebrew/bin/ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    `testsrc=duration=${seconds}:size=160x120:rate=4`, '-pix_fmt', 'yuv420p', input])
  const audioType = opus ? 'webm' : 'm4a', audioInput = join(local, 'tone.' + audioType)
  const ffmpeg = (...args) => promisify(execFile)('/opt/homebrew/bin/ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args])
  await ffmpeg('-f', 'lavfi', '-i', `sine=duration=${seconds}`, '-c:a', opus ? 'libopus' : 'aac', audioInput)
  const withSound = join(local, 'sound.mp4'), other = join(local, 'other.m4a')
  if (videoAudio === 'other') await ffmpeg('-f', 'lavfi', '-i', `sine=duration=${seconds}:frequency=880`, '-c:a', 'aac', other)
  // yt-dlp merges the two streams with the same options.
  if (videoAudio) await ffmpeg('-i', input, '-i', videoAudio === 'same' ? audioInput : other, '-c', 'copy', '-map', '0:v:0', '-map', '1:a:0', withSound)
  const config = resolveLookConfig({ allowedRoots: [local], cache: { dir: join(dir, 'cache') },
    download: { command: 'fixture-yt-dlp' }, router: { power: 'ac' }, ...overrides },
  { Schema, home: dir, dataDir: dir, file: 'fixture' })
  const io = createIo(config, { sharp }), calls = [], formats = []
  await io.initialize()
  const run = io.run
  io.run = async (command, args, options) => {
    if (command !== 'fixture-yt-dlp') return run(command, args, options)
    if (forbidDownload) throw Error('fixture forbids another metadata request or download')
    options.signal?.throwIfAborted()
    const metadata = args.includes('--skip-download')
    const format = args[args.indexOf('-f') + 1], audio = format === 'bestaudio'
    calls.push(metadata ? 'metadata' : 'download')
    formats.push(format)
    if (audio && !audioFormat) throw Object.assign(Error('failed'), { exitCode: 1, stderr: 'ERROR: [fixture] Requested format is not available. Use --list-formats for a list of available formats' })
    if (metadata) return { stdout: JSON.stringify({ webpage_url: args.at(-1).startsWith('https://b23.tv/')
      ? 'https://www.bilibili.com/video/BVsynthetic/?p=1' : args.at(-1),
    title: 'synthetic silent video', duration: seconds, filesize: 10000 }) }
    await beforeDownload?.()
    options.signal?.throwIfAborted()
    const output = args[args.indexOf('-o') + 1].replace('%(ext)s', audio ? audioType : 'mp4')
    await copyFile(audio ? audioInput : videoAudio ? withSound : input, output)
    return { stdout: output + '\n' }
  }
  const downloadIo = createDownloadIo(config, io)
  await downloadIo.initialize()
  const downloads = new DownloadManager({ config, io: downloadIo, store: new FileStore(join(downloadIo.root, 'state')), now: () => now })
  const cache = new Cache({ store: new FileStore(join(io.root, 'entries')), now: () => now, ttlMs: 14 * 86400000, maxBytes: 1e8 })
  media = new MediaLens({ config, io, cache, downloads, host: createMcpHost({ io, maxImages: config.look.budget.zoomImages }) })
  const av = createAv({ config, media, environment: { power: async () => 'ac', online: async () => online }, sources: { record: async () => {} } })
  // Intentionally do not allow the whole downloads directory through the caller's path guard.
  const guard = createPathGuard({ allowedRoots: [local], deniedPaths: config.deniedPaths, cwd: dir, home: dir, configFile: 'fixture' })
  const makeService = () => createLookService({ config, guard, av, sharp, run: io.run, tmpDir: dir,
    jobs: createJobs({ keepMs: 60000 }), waitMs })
  return { dir, input, config, media, downloads, calls, formats, service: makeService(), makeService,
    setNow: value => { now = value }, forbidDownload: () => { forbidDownload = true } }
}
