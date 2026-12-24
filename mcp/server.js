#!/usr/bin/env node
/** media look 的 MCP 入口（stdio）。stdout 只走 MCP 协议，日志和启动错误写 stderr。
 * 启动时只加载协议、配置和工具说明；处理媒体的 runtime.js 等第一次工具调用时才加载，空闲的服务器不建临时目录，也不跑到期清理。 */
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { existsSync, realpathSync, rmSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { configurationFailure, loadLookConfig } from '../lib/look/config.js'
import { toMcpContent } from '../lib/look/render.js'
import { GUIDE } from '../lib/look/guide.js'
import { ASSISTS, ENGINES, FOCUS, TOOL_TEXT } from '../lib/look/tool-text.js'
// 版本号取包根目录的 package.json：源码仓库里是插件包的，独立安装包里是 media-look-mcp 的，两边一致。
import pkg from '../package.json' with { type: 'json' }

/** 建一个注册了 look、look_zoom、look_find、look_fetch 的 MCP 服务器；结果不声明输出 schema，使用说明（lib/look/guide.js）作为服务器说明交给客户端。
 * @param {{service:{look:Function,zoom:Function,find:Function,fetch:Function}}} options look 服务。
 * @returns {McpServer} 服务器实例。
 */
export function createServer({ service }) {
  const server = new McpServer({ name: 'media-look', version: pkg.version }, { instructions: GUIDE })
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

/**
 * 把处理媒体的部分推迟到第一次工具调用：同时到达的调用共用一次加载；加载失败不留下结果，下一次调用重新加载。
 * @template {{service:{look:Function,zoom:Function,find:Function,fetch:Function}}} R
 * @param {() => Promise<R>} load 加载并建好处理媒体的部分。
 * @returns {{service:{look:Function,zoom:Function,find:Function,fetch:Function},pending:()=>Promise<R>|undefined,current:()=>R|undefined}}
 *   转发到加载结果的 look 服务；pending 是正在进行或已完成的那次加载（还没开始时为 undefined）；current 是已经建好的结果。
 */
export function lazyRuntime(load) {
  let pending, current
  const ready = () => pending ??= load().then(runtime => (current = runtime), error => { pending = undefined; throw error })
  const forward = name => async (args, context) => {
    let runtime
    try { runtime = await ready() } catch (error) { return configurationFailure(error) }
    return runtime.service[name](args, context)
  }
  return { service: { look: forward('look'), zoom: forward('zoom'), find: forward('find'), fetch: forward('fetch') }, pending: () => pending, current: () => current }
}

/** 在 stdin、stdout 上启动 MCP 服务器，直到 stdin 关闭或收到 SIGINT、SIGTERM。配置无效时仍可列出工具，调用时重新读取。 */
export async function serve() {
  // 安装版持有本版本的共享读锁，允许并行启动；进程退出（包括异常退出）即释放。
  if (existsSync(join(import.meta.dirname, '..', '..', '.install-lock.sqlite'))) {
    const lease = new DatabaseSync(join(import.meta.dirname, '..', '.in-use.sqlite'))
    lease.exec('BEGIN; SELECT * FROM sqlite_schema')
    process.once('exit', () => lease.close())
  }
  const warn = message => process.stderr.write(`media-look：${message}\n`)
  const readConfig = () => loadLookConfig({ home: homedir(), env: process.env, Schema })
  let config
  try { config = await readConfig() }
  catch (error) {
    if (error.code !== 'bad_config') throw error
    warn(error.message)
  }
  const runtime = lazyRuntime(async () => {
    config ??= await readConfig()
    try {
      return await (await import('./runtime.js')).createRuntime({ config, warn })
    } catch (error) {
      // 这次调用照常把错误交回客户端；stderr 这一行进客户端的 MCP 日志，下一次调用会重新加载。
      warn(`处理媒体的部分没能启动：${error.message}`)
      throw error
    }
  })
  const stdio = serveStdio(() => createServer({ service: runtime.service }), { onerror: error => warn(error.message) })
  let closing
  const close = () => closing ??= (async () => {
    // 正在加载的那次等它建完再关，否则它刚建的临时目录和子进程没人收拾。
    const built = await runtime.pending()?.catch(() => undefined)
    await Promise.allSettled([built?.close(), stdio.close()])
  })()
  process.stdin.once('end', () => { void close().catch(() => warn('关闭时部分临时文件未能清理')) })
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => { void close().finally(() => { process.exitCode = code }) })
  process.once('exit', () => { const tmpDir = runtime.current()?.tmpDir; if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }) })
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await serve()
