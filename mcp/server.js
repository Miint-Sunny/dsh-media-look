#!/usr/bin/env node
/** media look 的 MCP 入口（stdio）。stdout 只走 MCP 协议，日志和启动错误写 stderr。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { Cache } from '../lib/cache.js'
import { CloudBudget, createCloudClient } from '../lib/cloud.js'
import { DownloadManager } from '../lib/download.js'
import { createDownloadIo } from '../lib/download-io.js'
import { createAsrEngines } from '../lib/engines.js'
import { createIo, FileStore } from '../lib/io.js'
import { createAv } from '../lib/look/av.js'
import { loadLookConfig } from '../lib/look/config.js'
import { createDocumentRuntime } from '../lib/look/doc/runtime.js'
import { createSpeed } from '../lib/look/speed.js'
import { realpathSync, rmSync } from 'node:fs'
import { createEnvironment } from '../lib/look/environment.js'
import { createJobs } from '../lib/look/jobs.js'
import { fileKeys } from '../lib/look/keys.js'
import { createScreen, createScreenStore } from '../lib/look/screen.js'
import { createSources } from '../lib/look/sources.js'
import { createMcpHost } from '../lib/look/mcp-host.js'
import { createPathGuard, prepareOutputRoots } from '../lib/look/paths.js'
import { cleanupZipEntries, zipEntriesDir } from '../lib/look/folder.js'
import { toMcpContent } from '../lib/look/render.js'
import { createLookService } from '../lib/look/service.js'
import { createWebRuntime } from '../lib/look/web/runtime.js'
import { createWindowsLookScratch } from '../lib/look/temp.js'
import { ASSISTS, ENGINES, FOCUS, TOOL_TEXT } from '../lib/look/tool-text.js'
import { probeMedia } from '../lib/probe.js'
import { startMaintenance } from '../lib/maintenance.js'
import { MediaLens } from '../lib/service.js'
import pkg from './package.json' with { type: 'json' }

/** 建一个注册了 look、look_zoom、look_find、look_fetch 的 MCP 服务器；结果不声明输出 schema。
 * @param {{service:{look:Function,zoom:Function,find:Function,fetch:Function}}} options look 服务。
 * @returns {McpServer} 服务器实例。
 */
export function createServer({ service }) {
  const server = new McpServer({ name: 'media-look', version: pkg.version })
  const reading = { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  const field = (tool, name, schema) => schema.describe(TOOL_TEXT[tool].params[name])
  const common = tool => ({
    target: field(tool, 'target', z.string().min(1)),
    ...('language' in TOOL_TEXT[tool].params ? { language: field(tool, 'language', z.string().optional()) } : {}),
    ...('assist' in TOOL_TEXT[tool].params ? { assist: field(tool, 'assist', z.enum(ASSISTS).optional()) } : {}),
    ...('engine' in TOOL_TEXT[tool].params ? { engine: field(tool, 'engine', z.enum(ENGINES).optional()) } : {}),
  })
  const register = (name, shape, annotations, run) => server.registerTool(name, {
    title: TOOL_TEXT[name].title, description: TOOL_TEXT[name].description, annotations, inputSchema: z.object(shape),
  }, async (args, context) => toMcpContent(await run(args, { scope: { signal: context.mcpReq.signal } })))
  register('look', { ...common('look'), about: field('look', 'about', z.string().optional()), dryRun: field('look', 'dryRun', z.boolean().optional()) }, reading, (args, context) => service.look(args, context))
  register('look_zoom', { ...common('look_zoom'), at: field('look_zoom', 'at', z.string().min(1)) }, reading, (args, context) => service.zoom(args, context))
  register('look_find', { ...common('look_find'), query: field('look_find', 'query', z.string().min(1)) }, reading, (args, context) => service.find(args, context))
  register('look_fetch', { ...common('look_fetch'), saveTo: field('look_fetch', 'saveTo', z.string().optional()), focus: field('look_fetch', 'focus', z.enum(FOCUS).optional()) }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, (args, context) => service.fetch(args, context))
  return server
}

async function main() {
  const warn = message => process.stderr.write(`media-look：${message}\n`)
  let config
  try {
    config = await loadLookConfig({ home: homedir(), env: process.env, Schema })
  } catch (error) {
    process.stderr.write(`media-look 配置错误：${error.message}\n`)
    process.exit(1)
  }
  const tmpDir = await (process.platform === 'win32' ? createWindowsLookScratch() : mkdtemp(join(tmpdir(), 'media-look-')))
  let lens, environment
  const io = createIo(config, { sharp, protectedMedia: () => lens ? [...lens.activeMedia.keys()] : [], power: () => environment?.power() ?? 'ac' })
  await io.initialize()
  const speed = createSpeed({ file: join(config.dataDir, 'speed.json'), samples: config.router.speedSamples, withLock: io.withLock })
  const cache = new Cache({ store: new FileStore(join(io.root, 'entries'), { pruneArtifacts: io.prune }), now: Date.now, ttlMs: config.cache.ttlDays * 86400000, maxBytes: config.cache.maxGB * 1e9, pruneIntervalMs: config.cache.pruneIntervalSeconds * 1000 })
  const downloadIo = createDownloadIo(config, io)
  await downloadIo.initialize()
  const downloads = new DownloadManager({ config, io: downloadIo, store: new FileStore(join(downloadIo.root, 'state')), now: Date.now })
  const screenStore = createScreenStore({ dir: join(io.root, 'screens'), ttlMs: config.cache.mediaFileTtlHours * 3600000 })
  lens = new MediaLens({ config, speed, cache, io, host: createMcpHost({ io, maxImages: config.look.budget.zoomImages }), downloads })
  const budget = new CloudBudget({ store: new FileStore(join(io.root, 'usage')), now: Date.now, withLock: io.withLock, config: config.cloud })
  const cloud = createCloudClient({ config, budget, resolveKey: fileKeys(config.keysFile) })
  for (const engine of createAsrEngines({ io, config, cloud })) lens.registerAsr(engine)
  const zipDir = zipEntriesDir(io.root)
  const outputRoots = await prepareOutputRoots([screenStore.dir, downloadIo.root, zipDir])
  const guard = createPathGuard({ allowedRoots: [...config.mcp.allowedRoots, ...outputRoots], deniedPaths: config.deniedPaths, configFile: join(config.dataDir, 'config.json') })
  environment = createEnvironment({ run: io.run, config })
  const av = createAv({ media: lens, config, environment, speed, sources: createSources({ file: join(config.dataDir, 'sources.jsonl'), withLock: io.withLock, warn }) })
  const docs = createDocumentRuntime({ config, cache, io, cloud, sharp, run: io.run, tmpDir, environment, speed, entry: 'mcp', logger: { warn } })
  const web = createWebRuntime({ config, cache, io, sharp, run: io.run, tmpDir })
  const screen = createScreen({ config, run: io.run, store: screenStore, sharp })
  const testDelayMs = Number(process.env.MEDIA_LOOK_TEST_DELAY_MS) || 0
  const service = createLookService({ config, guard, sharp, run: io.run, probe: probeMedia, jobs: createJobs({ keepMs: config.mcp.keepMinutes * 60000 }), tmpDir, zipDir, waitMs: config.mcp.waitSeconds * 1000, av, web, screen, docs, guardWrite: target => guard.resolveWritable(target), testDelayMs })
  // 到期清理在后台进行，工具不等它；单步失败（缓存被其他进程占用、下载登记损坏）只写警告，本地媒体照常能看。
  const maintenance = startMaintenance([
    { label: '下载视频清理', work: async () => { if ((await downloads.cleanup()).warnings.length) warn('部分到期视频未能清理，请检查下载目录') } },
    { label: '缓存回收', work: () => cache.prune() },
    { label: '临时目录清理', work: () => io.sweepTemp() },
    { label: '屏幕截图清理', work: () => screenStore.cleanup() },
    { label: '解压条目清理', work: () => cleanupZipEntries(zipDir, { ttlMs: config.cache.mediaFileTtlHours * 3600000 }) },
  ], { intervalMs: config.download.cleanupIntervalSeconds * 1000, warn: message => warn('到期清理时' + message) })
  const stdio = serveStdio(() => createServer({ service }), { onerror: error => warn(error.message) })
  let closing
  const close = () => closing ??= (async () => {
    await Promise.allSettled([maintenance.stop(), docs.close(), web.close(), lens.dispose(), stdio.close()])
    await rm(tmpDir, { recursive: true, force: true })
  })()
  process.stdin.once('end', () => { void close().catch(() => warn('关闭时部分临时文件未能清理')) })
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => { void close().finally(() => { process.exitCode = code }) })
  process.once('exit', () => rmSync(tmpDir, { recursive: true, force: true }))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main()
