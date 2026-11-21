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

/** Real media/cache services; only the yt-dlp network boundary returns local synthetic media. */
export async function downloadCacheFixture(t, { waitMs = 10000, beforeDownload } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-url-cache-'))), local = join(dir, 'local')
  let media, now = Date.now(), forbidDownload = false
  t.after(async () => { await media?.dispose(); await rm(dir, { recursive: true, force: true }) })
  await mkdir(local)
  const input = join(local, 'silent.mp4')
  await promisify(execFile)('/opt/homebrew/bin/ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'testsrc=duration=2:size=160x120:rate=4', '-pix_fmt', 'yuv420p', input])
  const config = resolveLookConfig({ allowedRoots: [local], cache: { dir: join(dir, 'cache') },
    download: { command: 'fixture-yt-dlp' }, router: { power: 'ac' } },
  { Schema, home: dir, dataDir: dir, file: 'fixture' })
  const io = createIo(config, { sharp }), calls = []
  await io.initialize()
  const run = io.run
  io.run = async (command, args, options) => {
    if (command !== 'fixture-yt-dlp') return run(command, args, options)
    if (forbidDownload) throw Error('fixture forbids another metadata request or download')
    options.signal?.throwIfAborted()
    const metadata = args.includes('--skip-download')
    calls.push(metadata ? 'metadata' : 'download')
    if (metadata) return { stdout: JSON.stringify({ webpage_url: args.at(-1).startsWith('https://b23.tv/')
      ? 'https://www.bilibili.com/video/BVsynthetic/?p=1' : args.at(-1),
    title: 'synthetic silent video', duration: 2, filesize: 10000 }) }
    await beforeDownload?.()
    options.signal?.throwIfAborted()
    const output = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4')
    await copyFile(input, output)
    return { stdout: output + '\n' }
  }
  const downloadIo = createDownloadIo(config, io)
  await downloadIo.initialize()
  const downloads = new DownloadManager({ config, io: downloadIo, store: new FileStore(join(downloadIo.root, 'state')), now: () => now })
  const cache = new Cache({ store: new FileStore(join(io.root, 'entries')), now: () => now, ttlMs: 86400000, maxBytes: 1e8 })
  media = new MediaLens({ config, io, cache, downloads, host: createMcpHost({ io, maxImages: config.look.budget.zoomImages }) })
  const av = createAv({ config, media, environment: { power: async () => 'ac', online: async () => false }, sources: { record: async () => {} } })
  // Intentionally do not allow the whole downloads directory through the caller's path guard.
  const guard = createPathGuard({ allowedRoots: [local], deniedPaths: config.deniedPaths, cwd: dir, home: dir, configFile: 'fixture' })
  const makeService = () => createLookService({ config, guard, av, sharp, run: io.run, tmpDir: dir,
    jobs: createJobs({ keepMs: 60000 }), waitMs })
  return { dir, input, config, downloads, calls, service: makeService(), makeService,
    setNow: value => { now = value }, forbidDownload: () => { forbidDownload = true } }
}
