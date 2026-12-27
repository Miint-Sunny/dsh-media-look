/** media look 的 MCP 入口里处理媒体的部分。server.js 在第一次工具调用时才加载本模块，空闲的服务器只带着协议、配置和工具说明。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cache } from '../lib/cache.js'
import { CloudBudget, createCloudClient } from '../lib/cloud.js'
import { DownloadManager } from '../lib/download.js'
import { createDownloadIo } from '../lib/download-io.js'
import { createAsrEngines } from '../lib/engines.js'
import { createIo, FileStore } from '../lib/io.js'
import { createAv } from '../lib/look/av.js'
import { withConfigWarning } from '../lib/look/config.js'
import { createDocumentRuntime } from '../lib/look/doc/runtime.js'
import { createSpeed } from '../lib/look/speed.js'
import { createEnvironment } from '../lib/look/environment.js'
import { createJobs } from '../lib/look/jobs.js'
import { fileKeys } from '../lib/look/keys.js'
import { createScreen, createScreenStore } from '../lib/look/screen.js'
import { createSources } from '../lib/look/sources.js'
import { createMcpHost } from '../lib/look/mcp-host.js'
import { createPathGuard, prepareOutputRoots } from '../lib/look/paths.js'
import { cleanupZipEntries, zipEntriesDir } from '../lib/look/folder.js'
import { createLookService } from '../lib/look/service.js'
import { createWebRuntime } from '../lib/look/web/runtime.js'
import { createWindowsLookScratch } from '../lib/look/temp.js'
import { probeMedia } from '../lib/probe.js'
import { startMaintenance } from '../lib/maintenance.js'
import { MediaLens } from '../lib/service.js'

const loadSharp = async () => (await import('sharp')).default

/**
 * 建 look 服务和它用到的缓存、下载、识别引擎、路径检查和到期清理。到期清理从这里开始计时。
 * 中途失败时删掉本次建的临时目录再抛出，调用方可以重试。
 * @param {{config:object,warn:(message:string)=>void}} options 已校验的配置；warn 把警告写到 stderr。
 * @returns {Promise<{service:{look:Function,zoom:Function,find:Function,fetch:Function},tmpDir:string,close:()=>Promise<void>}>}
 *   look 服务、本进程的临时目录，以及停清理、关子进程、删临时目录的 close。
 */
export async function createRuntime({ config, warn }) {
  const tmpDir = await (process.platform === 'win32' ? createWindowsLookScratch() : mkdtemp(join(tmpdir(), 'media-look-')))
  try {
    let lens, environment
    const io = createIo(config, { loadSharp, protectedMedia: () => lens ? [...lens.activeMedia.keys()] : [], power: () => environment?.power() ?? 'ac' })
    await io.initialize()
    const speed = createSpeed({ file: join(config.dataDir, 'speed.json'), samples: config.router.speedSamples, withLock: io.withLock })
    const cache = new Cache({ store: new FileStore(join(io.root, 'entries'), { pruneArtifacts: io.prune }), now: Date.now, ttlMs: config.cache.ttlDays * 86400000, maxBytes: config.cache.maxGB * 1e9, pruneIntervalMs: config.cache.pruneIntervalSeconds * 1000 })
    const downloadIo = createDownloadIo(config, io)
    const downloads = new DownloadManager({ config, io: downloadIo, store: new FileStore(join(downloadIo.root, 'state')), now: Date.now })
    const screenStore = createScreenStore({ dir: join(io.root, 'screens'), ttlMs: config.cache.mediaFileTtlHours * 3600000 })
    lens = new MediaLens({ config, speed, cache, io, host: createMcpHost({ io, maxImages: config.look.budget.zoomImages, lookImages: config.look.budget.lookImages }), downloads })
    const budget = new CloudBudget({ store: new FileStore(join(io.root, 'usage')), now: Date.now, withLock: io.withLock, config: config.cloud })
    const cloud = createCloudClient({ config, budget, resolveKey: fileKeys(config.keysFile) })
    for (const engine of createAsrEngines({ io, config, cloud })) lens.registerAsr(engine)
    const zipDir = zipEntriesDir(io.root)
    const outputRoots = await prepareOutputRoots(screenStore, downloads, zipDir)
    const guard = createPathGuard({
      ...config.mcpPaths, dataDir: config.dataDir, cacheDir: io.root, downloadDir: downloadIo.root,
      allowedRoots: config.mcp.allowedRoots, outputRoots, deniedPaths: config.deniedPaths, configFile: join(config.dataDir, 'config.json') })
    environment = createEnvironment({ run: io.run, config })
    const av = createAv({ media: lens, config, environment, speed, sources: createSources({ file: join(config.dataDir, 'sources.jsonl'), withLock: io.withLock, warn, sourceHashes: io.sourceHashes }) })
    const docs = createDocumentRuntime({ config, cache, io, cloud, loadSharp, run: io.run, tmpDir, environment, speed, entry: 'mcp', logger: { warn } })
    const web = createWebRuntime({ config, cache, io, loadSharp, run: io.run, tmpDir })
    const screen = createScreen({ config, run: io.run, store: screenStore, loadSharp })
    const testDelayMs = Number(process.env.MEDIA_LOOK_TEST_DELAY_MS) || 0
    const service = withConfigWarning(createLookService({ config, guard, loadSharp, run: io.run, probe: probeMedia, jobs: createJobs({ keepMs: config.mcp.keepMinutes * 60000 }), tmpDir, zipDir, waitMs: config.mcp.waitSeconds * 1000, av, web, screen, docs, guardWrite: target => guard.resolveWritable(target), testDelayMs }), config.ignoredFields)
    // 到期清理在后台进行，工具不等它；单步失败（缓存被其他进程占用、下载登记损坏）只写警告，本地媒体照常能看。
    const maintenance = startMaintenance([
      { label: '下载视频清理', work: async () => { if ((await downloads.cleanup()).warnings.length) warn('部分到期视频未能清理，请检查下载目录') } },
      { label: '缓存回收', work: () => cache.prune() },
      { label: '临时目录清理', work: () => io.sweepTemp() },
      { label: '屏幕截图清理', work: () => screenStore.cleanup() },
      { label: '解压条目清理', work: async () => cleanupZipEntries(await outputRoots.get(zipDir)(), { ttlMs: config.cache.mediaFileTtlHours * 3600000 }) },
    ], { intervalMs: config.download.cleanupIntervalSeconds * 1000, warn: message => warn('到期清理时' + message) })
    const close = async () => {
      await Promise.allSettled([maintenance.stop(), docs.close(), web.close(), lens.dispose()])
      await io.sourceCopies.close()
      await rm(tmpDir, { recursive: true, force: true })
    }
    return { service, tmpDir, close }
  } catch (error) {
    await rm(tmpDir, { recursive: true, force: true })
    throw error
  }
}
