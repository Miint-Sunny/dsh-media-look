/**
 * media look MCP 包的安装、接入客户端和环境检查，由 cli.js 调用；这里不加载处理媒体的部分。
 * 安装位置是数据目录下的 app/：每次打包一个子目录（<版本>+<提交号>），current 指向在用的那个，只留在用的和它之前的那个。
 * 客户端登记的路径都经过 current，换版本不用重新登记；正在跑的服务器用的是启动时的版本目录。
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { loadLookConfig, readSharedConfig } from '../lib/look/config.js'

export const PACKAGE_NAME = '@miint-sunny/media-look-mcp'
export const SERVER_NAME = 'media-look'
export const CODEX_TOOL_TIMEOUT_SECONDS = 300
const CODEX_APP_CLI = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
const BACKUPS_KEPT = 3

/** @returns {string} 本包的根目录（mcp/ 的上一级）。 */
export const packageRoot = () => resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * @param {{home:string,env:NodeJS.ProcessEnv}} options 主目录和环境变量。
 * @returns {Promise<string>} 数据目录：MEDIA_LOOK_HOME，没有就是 ~/.media-look，和两个入口一致。
 */
export async function dataDirOf({ home, env }) {
  return (await readSharedConfig({ home, env })).dataDir
}

/**
 * @param {string} dataDir 数据目录。
 * @returns {string} 客户端登记的服务器入口：经过 current 的 mcp/server.js。
 */
export const serverPathOf = dataDir => join(dataDir, 'app', 'current', 'mcp', 'server.js')

/**
 * 把 from 处的包放进 <数据目录>/app/<版本>+<提交号>/（打包时没记提交号的就是 <版本>/），current 改指它。
 * 换了目录时只留新的和换下来的那个，更旧的删掉。同一目录已经装过就不再复制：正在跑的服务器可能还在用它。
 * @param {{from?:string,dataDir:string}} options 要装的包目录（默认是本包）和数据目录。
 * @returns {Promise<{version:string,target:string,previous?:string,removed:string[]}>} 装好的目录名、目录、换下来的目录名和删掉的目录名。
 */
export async function install({ from = packageRoot(), dataDir }) {
  const pkg = JSON.parse(await readFile(join(from, 'package.json'), 'utf8'))
  if (pkg.name !== PACKAGE_NAME) throw new Error(`${from} 不是 ${PACKAGE_NAME} 的安装包。源码仓库先运行 node scripts/pack-mcp.mjs --out <目录> --bundle，再从打出的包里运行 install`)
  const name = pkg.gitHead ? `${pkg.version}+${pkg.gitHead}` : pkg.version
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(name)) throw new Error(`${name} 不能用作目录名`)
  const app = join(dataDir, 'app')
  const target = join(app, name)
  await mkdir(app, { recursive: true })
  if (!existsSync(join(target, 'package.json'))) {
    // 上次复制到一半的目录没有 package.json，删掉重来。
    await rm(target, { recursive: true, force: true })
    const staging = join(app, `.${name}.${process.pid}.tmp`)
    await rm(staging, { recursive: true, force: true })
    await cp(from, staging, { recursive: true, verbatimSymlinks: true })
    await rename(staging, target)
  }
  const current = join(app, 'current')
  let previous
  try {
    previous = await readlink(current)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const removed = []
  if (previous !== name) {
    const link = join(app, `.current.${process.pid}.tmp`)
    await rm(link, { force: true })
    await symlink(name, link)
    await rename(link, current)
    if (previous) {
      for (const entry of await readdir(app)) {
        if (entry.startsWith('.') || ['current', 'backups', name, previous].includes(entry)) continue
        await rm(join(app, entry), { recursive: true, force: true })
        removed.push(entry)
      }
    }
  }
  return { version: name, target, previous, removed }
}

/** PATH 上名为 name 的可执行文件，按 PATH 的顺序。 */
function onPath(name, env) {
  return (env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, name)).filter(file => {
    try {
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch {
      // 这一项不存在或不可执行：不算。
      return false
    }
  })
}

/**
 * 客户端启动服务器用的命令：跑当前这个命令的运行时。DSH 自带的运行时（Electron）要加 ELECTRON_RUN_AS_NODE=1；
 * 系统 Node 优先写 PATH 上指向同一个文件的路径（如 Homebrew 的 /opt/homebrew/bin/node），升级 Node 以后登记不失效。
 * @param {{env:NodeJS.ProcessEnv,execPath?:string,electron?:string}} options 环境变量；execPath、electron 默认取当前进程的。
 * @returns {{command:string,env:Record<string,string>}} 命令和要额外设置的环境变量。
 */
export function runtimeCommand({ env, execPath = process.execPath, electron = process.versions.electron }) {
  if (electron) return { command: execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }
  const real = realpathSync(execPath)
  const same = onPath('node', env).find(candidate => realpathSync(candidate) === real)
  return { command: same ?? execPath, env: {} }
}

/** 把 runtimeCommand 的结果写成可以贴进终端的一段。 */
export function runtimeText(runtime) {
  return [...Object.entries(runtime.env).map(([key, value]) => `${key}=${value}`), JSON.stringify(runtime.command)].join(' ')
}

const versionKey = version => version.split('.').map(part => Number(part))
function newerFirst(a, b) {
  const [x, y] = [versionKey(a), versionKey(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
  return 0
}
const listDir = dir => {
  try {
    return readdirSync(dir)
  } catch {
    // 目录不存在：当作空的。
    return []
  }
}

/** Claude Code 的命令行：PATH 上的 claude，没有就用 Claude 桌面端自带的最新一版。 */
export function claudeCommand({ env, home }) {
  const found = onPath('claude', env)[0]
  if (found) return found
  const base = join(home, 'Library', 'Application Support', 'Claude', 'claude-code')
  for (const version of listDir(base).filter(name => /^\d+(\.\d+)*$/.test(name)).sort(newerFirst)) {
    for (const build of listDir(join(base, version))) {
      const file = join(base, version, build, 'claude.app', 'Contents', 'MacOS', 'claude')
      if (existsSync(file)) return file
    }
  }
  return undefined
}

/** Codex 的命令行：PATH 上的 codex，没有就用 ChatGPT App 自带的。 */
export function codexCommand({ env }) {
  return onPath('codex', env)[0] ?? (existsSync(CODEX_APP_CLI) ? CODEX_APP_CLI : undefined)
}

function run(command, args, env) {
  const result = spawnSync(command, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.error) throw new Error(`运行 ${command} 失败：${result.error.message}`)
  return result
}
function runChecked(command, args, env) {
  const result = run(command, args, env)
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(' ')} 失败（退出码 ${result.status}）：${(result.stderr || result.stdout).trim()}`)
  return result.stdout
}

/** 改客户端配置前，把它复制进 <数据目录>/app/backups/，每种只留最近 3 份；复制件只有自己能读。 */
async function backup(file, dataDir, label) {
  if (!existsSync(file)) return undefined
  const dir = join(dataDir, 'app', 'backups')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const copy = join(dir, `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  await copyFile(file, copy)
  await chmod(copy, 0o600)
  const old = (await readdir(dir)).filter(name => name.startsWith(label + '-')).sort().slice(0, -BACKUPS_KEPT)
  for (const name of old) await rm(join(dir, name), { force: true })
  return copy
}

function requireInstalled(dataDir) {
  const server = serverPathOf(dataDir)
  if (!existsSync(server)) throw new Error(`还没有安装：没有 ${server}。先运行 media-look-mcp install`)
  return server
}

/** Claude Code 的全局配置文件：CLAUDE_CONFIG_DIR 下的，没有设置时是主目录下的 .claude.json。 */
const claudeConfigFile = ({ env, home }) => join(env.CLAUDE_CONFIG_DIR ?? home, '.claude.json')
/** Codex 的配置文件：CODEX_HOME 下的，没有设置时是 ~/.codex/config.toml。 */
const codexConfigFile = ({ env, home }) => join(env.CODEX_HOME ?? join(home, '.codex'), 'config.toml')

/**
 * 在 Claude Code 里把 media-look 登记成用户级 stdio 服务器，alwaysLoad 为 false：会话开始只给模型工具名，用到时再加载说明。
 * 已经登记过的先删掉再登记。
 * @param {{dataDir:string,env:NodeJS.ProcessEnv,home:string,runtime?:{command:string,env:Record<string,string>}}} options 数据目录、环境变量、主目录和运行时。
 * @returns {Promise<{cli:string,spec:object,backup?:string}>} 用的命令行、登记的内容和配置备份的位置。
 */
export async function setupClaude({ dataDir, env, home, runtime = runtimeCommand({ env }) }) {
  const server = requireInstalled(dataDir)
  const cli = claudeCommand({ env, home })
  if (!cli) throw new Error('没找到 Claude Code 的命令行 claude。装好 Claude Code 或 Claude 桌面端后再运行，或照 README 手动登记')
  const file = claudeConfigFile({ env, home })
  const saved = await backup(file, dataDir, 'claude.json')
  const registered = existsSync(file) && JSON.parse(await readFile(file, 'utf8')).mcpServers?.[SERVER_NAME]
  if (registered) runChecked(cli, ['mcp', 'remove', SERVER_NAME, '-s', 'user'], env)
  const spec = { type: 'stdio', command: runtime.command, args: [server], ...(Object.keys(runtime.env).length ? { env: runtime.env } : {}), alwaysLoad: false }
  runChecked(cli, ['mcp', 'add-json', '--scope', 'user', SERVER_NAME, JSON.stringify(spec)], env)
  return { cli, spec, backup: saved }
}

/**
 * 在 [mcp_servers.media-look] 表里写 tool_timeout_sec，有就改，没有就加在表头下一行。
 * @param {string} file Codex 的 config.toml。
 * @param {number} seconds 秒数。
 */
export async function setToolTimeout(file, seconds) {
  const lines = (await readFile(file, 'utf8')).split('\n')
  const header = lines.findIndex(line => line.trim() === `[mcp_servers.${SERVER_NAME}]`)
  if (header < 0) throw new Error(`${file} 里没有 [mcp_servers.${SERVER_NAME}]`)
  const next = lines.findIndex((line, index) => index > header && /^\s*\[/.test(line))
  const body = lines.slice(header + 1, next < 0 ? lines.length : next)
  const existing = body.findIndex(line => /^\s*tool_timeout_sec\s*=/.test(line))
  if (existing >= 0) lines[header + 1 + existing] = `tool_timeout_sec = ${seconds}`
  else lines.splice(header + 1, 0, `tool_timeout_sec = ${seconds}`)
  await writeFile(file, lines.join('\n'))
}

/**
 * 在 Codex 里登记 media-look，工具超时设为 300 秒（media look 在 40 秒内先返回「后台运行中」）。已经登记过的先删掉再登记，最后用 codex mcp get 读回核对。
 * @param {{dataDir:string,env:NodeJS.ProcessEnv,home:string,runtime?:{command:string,env:Record<string,string>}}} options 数据目录、环境变量、主目录和运行时。
 * @returns {Promise<{cli:string,command:string,server:string,backup?:string}>} 用的命令行、登记的命令和入口、配置备份的位置。
 */
export async function setupCodex({ dataDir, env, home, runtime = runtimeCommand({ env }) }) {
  const server = requireInstalled(dataDir)
  const cli = codexCommand({ env })
  if (!cli) throw new Error('没找到 Codex 的命令行 codex。装好 Codex 或 ChatGPT App 后再运行，或照 README 手动登记')
  const file = codexConfigFile({ env, home })
  const saved = await backup(file, dataDir, 'codex-config.toml')
  if (run(cli, ['mcp', 'get', SERVER_NAME, '--json'], env).status === 0) runChecked(cli, ['mcp', 'remove', SERVER_NAME], env)
  runChecked(cli, ['mcp', 'add', SERVER_NAME, ...Object.entries(runtime.env).flatMap(([key, value]) => ['--env', `${key}=${value}`]), '--', runtime.command, server], env)
  await setToolTimeout(file, CODEX_TOOL_TIMEOUT_SECONDS)
  const got = JSON.parse(runChecked(cli, ['mcp', 'get', SERVER_NAME, '--json'], env))
  if (got.tool_timeout_sec !== CODEX_TOOL_TIMEOUT_SECONDS || got.transport?.args?.[0] !== server) {
    throw new Error(`Codex 登记以后读回来的内容不对：超时 ${got.tool_timeout_sec}，入口 ${got.transport?.args?.[0]}；改前的配置在 ${saved}`)
  }
  return { cli, command: runtime.command, server, backup: saved }
}

/** 可执行文件在不在：绝对路径直接查，命令名在 PATH 上找。 */
function executable(command, env) {
  if (!isAbsolute(command)) return onPath(command, env)[0]
  try {
    accessSync(command, constants.X_OK)
    return command
  } catch {
    // 不存在或不可执行。
    return undefined
  }
}

/**
 * 检查运行时、安装、配置、外部程序、密钥文件和两个客户端的登记，逐行给出结论；缺的写明影响什么、怎么补。
 * @param {{dataDir:string,env:NodeJS.ProcessEnv,home:string}} options 数据目录、环境变量和主目录。
 * @returns {Promise<{lines:string[],healthy:boolean}>} 结论行；配置读不出来时 healthy 为 false。
 */
export async function doctor({ dataDir, env, home }) {
  const lines = []
  const good = (label, detail) => lines.push(`✓ ${label}：${detail}`)
  const missing = (label, detail, fix) => lines.push(`✗ ${label}：${detail}${fix ? `。${fix}` : ''}`)
  const runtime = runtimeCommand({ env })
  good('运行时', process.versions.electron ? `DSH 自带的运行时（Node ${process.versions.node}）` : `Node ${process.versions.node}（${runtime.command}）`)
  let installed
  try {
    installed = await readlink(join(dataDir, 'app', 'current'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (installed) good('安装', `${installed}（${join(dataDir, 'app', installed)}）`)
  else missing('安装', `${join(dataDir, 'app')} 里还没有装`, '运行 media-look-mcp install')
  let config
  try {
    config = await loadLookConfig({ home, env, Schema })
  } catch (error) {
    missing('配置', error.message, `改好 ${join(dataDir, 'config.json')} 再检查`)
    return { lines, healthy: false }
  }
  good('配置', join(dataDir, 'config.json'))
  const tools = [
    ['ffmpeg', config.ffmpegPath, '查看音视频要用', 'brew install ffmpeg'],
    ['ffprobe', config.ffprobePath, '查看音视频要用', 'brew install ffmpeg'],
    ['yt-dlp', config.download.command, '下载视频网站的链接要用', 'brew install yt-dlp'],
    ['speech', config.asr.moss.command, '本机语音转写要用', 'brew install speech'],
  ]
  for (const [label, command, use, fix] of tools) {
    const found = executable(command, env)
    if (found) good(label, found)
    else missing(label, `没找到 ${command}（${use}）`, fix)
  }
  const files = [
    ['Chrome', config.web.chrome.path, '渲染网页要用', '装 Google Chrome，或在配置的 web.chrome.path 里填浏览器路径'],
    ['LibreOffice Kit', config.doc.office.kit, '查看 Word、幻灯片和表格要用', '它随 DeepSeek Harness App 安装；没装 App 时在配置的 doc.office.kit 里填套件路径'],
    ['本机文字识别', config.ocr.local.python, '扫描件和图片里的文字识别要用', `运行 ${runtimeText(runtime)} ${JSON.stringify(join(dataDir, 'app', 'current', 'scripts', 'install-ocr.mjs'))} --preflight 查看要下载的清单`],
  ]
  for (const [label, file, use, fix] of files) {
    if (file && existsSync(file)) good(label, file)
    else missing(label, `没找到 ${file || '（未配置）'}（${use}）`, fix)
  }
  if (existsSync(config.keysFile)) good('云端密钥文件', config.keysFile)
  else lines.push(`– 云端密钥文件：没有 ${config.keysFile}，只用本机处理时不需要`)
  const server = serverPathOf(dataDir)
  const claudeFile = claudeConfigFile({ env, home })
  const claude = existsSync(claudeFile) ? JSON.parse(await readFile(claudeFile, 'utf8')).mcpServers?.[SERVER_NAME] : undefined
  if (!claude) missing('Claude Code', '没有登记', '运行 media-look-mcp setup claude')
  else if (claude.args?.[0] !== server) missing('Claude Code', `登记的入口是 ${claude.args?.[0]}，不是安装版`, '运行 media-look-mcp setup claude')
  else good('Claude Code', `已登记（${claude.command}）`)
  const codexFile = codexConfigFile({ env, home })
  const codexText = existsSync(codexFile) ? await readFile(codexFile, 'utf8') : ''
  if (!codexText.split('\n').some(line => line.trim() === `[mcp_servers.${SERVER_NAME}]`)) missing('Codex', '没有登记', '运行 media-look-mcp setup codex')
  else if (!codexText.includes(JSON.stringify(server))) missing('Codex', '登记的入口不是安装版', '运行 media-look-mcp setup codex')
  else good('Codex', '已登记')
  return { lines, healthy: true }
}
