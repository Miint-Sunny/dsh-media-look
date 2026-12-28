/**
 * media look MCP 包的安装、接入客户端和环境检查，由 cli.js 调用；这里不加载处理媒体的部分。
 * 安装位置是数据目录下的 app/：每次打包一个子目录（<版本>+<提交号>），current 指向在用的那个，保留当前版、上一版及仍有服务器在用的版本。
 * 客户端登记的路径都经过 current，换版本不用重新登记；正在跑的服务器用的是启动时的版本目录。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { isDeepStrictEqual } from 'node:util'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { mossModelDir } from '../lib/asr/moss.js'
import { configWarning, loadLookConfig, readSharedConfig } from '../lib/look/config.js'
import { speechModelCommand } from '../lib/look/install-hints.js'

export const PACKAGE_NAME = 'media-look-mcp'
// 0.3.0 以前用过的包名：清理旧版本时还认得，安装只收现在的名字。
const EARLIER_NAMES = ['@miint-sunny/media-look-mcp']
export const SERVER_NAME = 'media-look'
export const CODEX_TOOL_TIMEOUT_SECONDS = 300
const CODEX_APP_CLI = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
const BACKUPS_KEPT = 3
const INSTALL_LOCK_RETRY_MS = 50
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 用 SQLite 的跨进程写锁串行化安装、current 切换和旧版本清理。
 * 设 timeout 为 0 并用异步轮询避开同步忙等阻塞事件循环；退出时用 ROLLBACK 释放写锁，进程异常终止时由 SQLite 自动回收。
 */
async function withInstallLock(app, work) {
  const db = new DatabaseSync(join(app, '.install-lock.sqlite'), { timeout: 0 })
  let locked = false
  try {
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE')
        locked = true
        break
      } catch (error) {
        if (!/locked|busy/i.test(error.message)) throw error
        await pause(INSTALL_LOCK_RETRY_MS)
      }
    }
    return await work()
  } finally {
    try { if (locked) db.exec('ROLLBACK') } finally { db.close() }
  }
}

/** 只在安装目录内按 Node 的查找顺序检查生产依赖，不能借用安装命令所在目录的包。 */
async function checkDependencies(target) {
  const root = realpathSync(target)
  const pending = new Set([join(root, 'package.json')])
  for (const manifest of pending) {
    const pkg = JSON.parse(await readFile(manifest, 'utf8'))
    const lookup = createRequire(manifest).resolve
    if (pkg.main && !pkg.exports) {
      let entry
      try { entry = lookup(resolve(dirname(manifest), pkg.main)) } catch {}
      if (!entry?.startsWith(root + sep) || !statSync(entry).isFile()) throw new Error(`安装包缺少生产依赖 ${pkg.name ?? manifest} 的入口。请使用完整的离线安装包重试。`)
    }
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      if (Object.hasOwn(pkg.optionalDependencies ?? {}, name)) continue
      const file = lookup.paths(name)?.filter(path => path.startsWith(root + sep))
        .map(path => join(path, name, 'package.json')).find(existsSync)
      const real = file && realpathSync(file)
      if (!real?.startsWith(root + sep)) throw new Error(`安装包缺少生产依赖 ${name}。请使用包含依赖的离线安装包重试。`)
      pending.add(real)
    }
  }
}

const installMarker = '.media-look-install'
const packageVersion = pkg => pkg.gitHead ? `${pkg.version}+${pkg.gitHead}` : pkg.version
const repairedVersion = (entry, version) => entry?.startsWith(version + '.repair-') && /^[a-f0-9-]{36}$/.test(entry.slice(version.length + 8))
async function belongsToPackage(dir, name) {
  const manifest = join(dir, 'package.json')
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) return false
  try {
    const pkg = JSON.parse(await readFile(manifest, 'utf8'))
    return [PACKAGE_NAME, ...EARLIER_NAMES].includes(pkg.name) && (packageVersion(pkg) === name || repairedVersion(name, packageVersion(pkg)))
  } catch { return false }
}

/** 诊断只检查普通文件及可读权限，不执行服务器。 */
async function checkServer(dir) {
  const parent = join(dir, 'mcp'), file = join(parent, 'server.js')
  if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`安装入口 ${file} 缺失或无效。请用完整安装包重试。`)
  }
  accessSync(file, constants.R_OK)
}

async function checkInstall(dir) {
  await checkServer(dir)
  await checkDependencies(dir)
  // 用独立进程按 ESM 的实际导入条件核对入口依赖，不启动 stdio 或媒体运行时。
  const check = spawnSync(process.execPath, ['--input-type=module', '--eval', "await import('./mcp/server.js')"], {
    cwd: dir, env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', timeout: 30000,
  })
  if (check.status !== 0) throw new Error('安装包的服务器入口或依赖无法加载。请用完整的离线安装包重试。')
}

/** 旧进程可能还在原目录按需加载模块。修复版另存于同级目录，只原子改指 current。 */
async function stageInstallTarget(from, app, version, previous) {
  let name = repairedVersion(previous, version) ? previous : version
  const target = join(app, name)
  if (lstatSync(target, { throwIfNoEntry: false })) {
    if (!await belongsToPackage(target, name)) throw new Error(`无法确认 ${target} 属于此安装包。请移走该目录后重试。`)
    try {
      await checkInstall(target)
      return name
    } catch {
      name = version + '.repair-' + randomUUID()
    }
  }
  const staging = await mkdtemp(join(app, '.install-'))
  try {
    await cp(from, staging, { recursive: true, verbatimSymlinks: true })
    await checkInstall(staging)
    await writeFile(join(staging, installMarker), name, { flag: 'wx', mode: 0o600 })
    await rename(staging, join(app, name))
    return name
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/** 读取当前 current 指向；尚未安装时返回 undefined。 */
async function readCurrentVersion(current) {
  try {
    return await readlink(current)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

/** 通过临时符号链接原子替换 current，并清理不再使用的旧目录。 */
async function switchCurrentAndPrune(app, current, name, previous) {
  const link = join(app, `.current.${process.pid}.tmp`)
  await rm(link, { force: true })
  await symlink(name, link)
  await rename(link, current)
  const removed = [], untracked = []
  if (!previous) return { removed, untracked }
  for (const item of await readdir(app, { withFileTypes: true })) {
    const entry = item.name
    if (entry.startsWith('.') || ['current', 'backups', name, previous].includes(entry)) continue
    const dir = join(app, entry)
    const marker = join(dir, installMarker)
    if (!item.isDirectory() || !lstatSync(marker, { throwIfNoEntry: false })?.isFile()
      || await readFile(marker, 'utf8').catch(() => '') !== entry || !await belongsToPackage(dir, entry)) continue
    // 旧进程不会补取新版的占用锁。只有明确支持此协议的包，才可把没有锁解释为未运行。
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    if (pkg.mediaLookServerLease !== 1) { untracked.push(entry); continue }
    // 与 server.js 的共享读锁互斥；旧版目录中的锁一直持有到删除完成。
    const file = join(dir, '.in-use.sqlite')
    const lease = item.isDirectory() && lstatSync(file, { throwIfNoEntry: false })?.isFile() ? new DatabaseSync(file) : undefined
    try {
      try { lease?.exec('BEGIN EXCLUSIVE') }
      catch (error) {
        if (error.errcode === 5) continue // SQLITE_BUSY，仍有服务器在用
        throw error
      }
      await rm(dir, { recursive: true, force: true })
      removed.push(entry)
    } finally {
      lease?.close()
    }
  }
  return { removed, untracked }
}

/** @returns {string} 本包的根目录（mcp/ 的上一级）。 */
const packageRoot = () => resolve(dirname(fileURLToPath(import.meta.url)), '..')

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
 * 仅清理归属明确、支持占用锁且空闲的旧版。完整同版直接复用，损坏同版另建目录后切换。
 * @param {{from?:string,dataDir:string}} options 要装的包目录（默认是本包）和数据目录。
 * @returns {Promise<{version:string,target:string,previous?:string,removed:string[],untracked:string[]}>} 装好的目录名、目录、换下来的目录名和删掉的目录名。
 */
export async function install({ from = packageRoot(), dataDir }) {
  const pkg = JSON.parse(await readFile(join(from, 'package.json'), 'utf8'))
  if (pkg.name !== PACKAGE_NAME) throw new Error(`${from} 不是 ${PACKAGE_NAME} 的安装包。在源码仓库中先运行 node scripts/pack-mcp.mjs --out <目录> --bundle，再从生成的安装包中运行 install`)
  const name = packageVersion(pkg)
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(name)) throw new Error(`${name} 不能用作目录名`)
  const app = join(dataDir, 'app')
  await mkdir(app, { recursive: true })
  return withInstallLock(app, async () => {
    const current = join(app, 'current')
    const previous = await readCurrentVersion(current)
    const installed = await stageInstallTarget(from, app, name, previous)
    const cleanup = previous === installed ? { removed: [], untracked: [] } : await switchCurrentAndPrune(app, current, installed, previous)
    return { version: installed, target: join(app, installed), previous, ...cleanup }
  })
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
function claudeCommand({ env, home }) {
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
function codexCommand({ env }) {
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

/** 从 npm 装的包：包名对得上，上一级目录是 node_modules（npm install -g、npx 都是这样）。 */
function npmPackage(from) {
  if (basename(dirname(from)) !== 'node_modules') return undefined
  try {
    const pkg = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'))
    return pkg.name === PACKAGE_NAME ? { version: pkg.version, dir: from } : undefined
  } catch {
    // 没有 package.json 或内容无法解析：不算。
    return undefined
  }
}

/** 登记的是 npm 装的命令：media-look-mcp 本身，或 npx [-y] media-look-mcp[@版本]。 */
function registersNpmCommand(entry, env) {
  const args = entry.args ?? []
  if (typeof entry.command !== 'string' || !Array.isArray(args) || !executable(entry.command, env)) return false
  if (basename(entry.command) === PACKAGE_NAME) return args.length === 0
  return basename(entry.command) === 'npx' && args.some(arg => arg === PACKAGE_NAME || String(arg).startsWith(PACKAGE_NAME + '@'))
}

/** 不用 setup 时，各客户端自己的登记命令和移除命令。 */
const REGISTER = {
  claude: { add: `claude mcp add ${SERVER_NAME} -s user -- ${PACKAGE_NAME}`, remove: `claude mcp remove ${SERVER_NAME} -s user` },
  codex: { add: `codex mcp add ${SERVER_NAME} -- ${PACKAGE_NAME}`, remove: `codex mcp remove ${SERVER_NAME}` },
}

function requireInstalled(dataDir) {
  const server = serverPathOf(dataDir)
  if (!existsSync(server)) throw new Error(`尚未安装：未找到 ${server}。请先运行 media-look-mcp install`)
  return server
}

/** Claude Code 的全局配置文件：CLAUDE_CONFIG_DIR 下的，没有设置时是主目录下的 .claude.json。 */
const claudeConfigFile = ({ env, home }) => join(env.CLAUDE_CONFIG_DIR ?? home, '.claude.json')
/** Codex 的配置文件：CODEX_HOME 下的，没有设置时是 ~/.codex/config.toml。 */
const codexConfigFile = ({ env, home }) => join(env.CODEX_HOME ?? join(home, '.codex'), 'config.toml')

function codexConfig(text) {
  try { return parseToml(text) }
  catch { throw new Error('无法解析 Codex 的 config.toml，请检查文件格式。') }
}
const codexEntry = text => codexConfig(text).mcp_servers?.[SERVER_NAME]

// 仅用表头定位原文，识别键和最终核对都由 TOML 解析器完成。
function mediaHeader(line) {
  if (!line.trimStart().startsWith('[')) return
  try { return parseToml(line).mcp_servers?.[SERVER_NAME] } catch { return undefined }
}

function originalEntry(text, client) {
  const entry = client === 'claude' ? JSON.parse(text).mcpServers?.[SERVER_NAME] : codexEntry(text)
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('无法确认备份中的原登记，已停止更新。')
  return entry
}

function restoreCodex(current, previous, entry) {
  const expected = codexConfig(current)
  const sections = text => text.split(/(?=^[ \t]*\[)/m)
  const own = section => Boolean(mediaHeader(section.split('\n', 1)[0]))
  const keep = expected.mcp_servers?.[SERVER_NAME] ? sections(current).filter(part => !own(part)).join('') : current
  expected.mcp_servers ??= Object.create(null)
  expected.mcp_servers[SERVER_NAME] = entry
  // 普通表保留原文。点分键、行内表等不能单独剪出的写法，只序列化本服务。
  const block = sections(previous).filter(own).join('')
  for (const part of [block, stringifyToml({ mcp_servers: { [SERVER_NAME]: entry } })]) {
    if (!part) continue
    const candidate = keep + '\n' + part
    try { if (isDeepStrictEqual(parseToml(candidate), expected)) return candidate } catch {}
  }
  throw new Error('无法在保留其他设置的同时恢复原登记。')
}

/** 仅还原本服务的登记，保留客户端刚写入的其他配置。 */
async function restoreRegistration(file, saved, client) {
  const previous = await readFile(saved, 'utf8')
  const current = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })
  const entry = originalEntry(previous, client)
  let restored
  if (!current) restored = previous
  else if (client === 'claude') {
    const config = JSON.parse(current)
    config.mcpServers ??= {}
    config.mcpServers[SERVER_NAME] = entry
    restored = JSON.stringify(config)
  } else restored = restoreCodex(current, previous, entry)
  const { atomicWrite } = await import('../lib/io.js')
  await atomicWrite(file, restored)
  if (!isDeepStrictEqual(originalEntry(await readFile(file, 'utf8'), client), entry)) throw new Error('恢复后登记不一致。')
}

async function registerClient({ file, saved, client, registered }, update) {
  if (registered && !saved) throw new Error('未能备份原登记，已停止更新。请检查客户端配置文件。')
  if (registered) originalEntry(await readFile(saved, 'utf8'), client)
  try {
    await update()
  } catch (error) {
    if (!registered) throw error
    try {
      await restoreRegistration(file, saved, client)
    } catch (failure) {
      throw new Error(`${error.message}。恢复原登记失败（${failure.code ?? '原因见错误详情'}）。请从备份 ${saved} 恢复。`)
    }
    throw new Error(`${error.message}。已恢复原登记。备份位于 ${saved}。`)
  }
}

function clientEnvironment(runtime, dataDir, home) {
  return dataDir === join(home, '.media-look') ? runtime.env : { ...runtime.env, MEDIA_LOOK_HOME: dataDir }
}

/**
 * 在 Claude Code 里把 media-look 登记成用户级 stdio 服务器，alwaysLoad 为 false：会话开始只给模型工具名，用到时再加载说明。
 * 已经登记过的先删掉再登记。
 * @param {{dataDir:string,env:NodeJS.ProcessEnv,home:string,runtime?:{command:string,env:Record<string,string>}}} options 数据目录、环境变量、主目录和运行时。
 * @returns {Promise<{cli:string,spec:object,backup?:string}>} 用的命令行、登记的内容和配置备份的位置。
 */
export async function setupClaude({ dataDir, env, home, runtime = runtimeCommand({ env }) }) {
  const server = requireInstalled(dataDir)
  const cli = claudeCommand({ env, home })
  if (!cli) throw new Error('未找到 Claude Code 的命令行 claude。请安装 Claude Code 或 Claude 桌面端后重新运行，或按 README 手动登记')
  const file = claudeConfigFile({ env, home })
  const saved = await backup(file, dataDir, 'claude.json')
  const registered = existsSync(file) && JSON.parse(await readFile(file, 'utf8')).mcpServers?.[SERVER_NAME]
  const extra = clientEnvironment(runtime, dataDir, home)
  const spec = { type: 'stdio', command: runtime.command, args: [server], ...(Object.keys(extra).length ? { env: extra } : {}), alwaysLoad: false }
  await registerClient({ file, saved, client: 'claude', registered }, () => {
    if (registered) runChecked(cli, ['mcp', 'remove', SERVER_NAME, '-s', 'user'], env)
    runChecked(cli, ['mcp', 'add-json', '--scope', 'user', SERVER_NAME, JSON.stringify(spec)], env)
  })
  return { cli, spec, backup: saved }
}

/**
 * 在 [mcp_servers.media-look] 表里写 tool_timeout_sec，有就改，没有就加在表头下一行。
 * @param {string} file Codex 的 config.toml。
 * @param {number} seconds 秒数。
 */
async function setToolTimeout(file, seconds) {
  const text = await readFile(file, 'utf8'), lines = text.split('\n')
  const expected = codexConfig(text)
  const header = lines.findIndex(line => {
    const table = mediaHeader(line)
    return table && !Array.isArray(table) && !Object.keys(table).length
  })
  if (header < 0) throw new Error(`${file} 里没有 [mcp_servers.${SERVER_NAME}]`)
  const next = lines.findIndex((line, index) => index > header && /^\s*\[/.test(line))
  const body = lines.slice(header + 1, next < 0 ? lines.length : next)
  const existing = body.findIndex(line => /^\s*(?:tool_timeout_sec|"tool_timeout_sec"|'tool_timeout_sec')\s*=/.test(line))
  if (existing >= 0) lines[header + 1 + existing] = `tool_timeout_sec = ${seconds}`
  else lines.splice(header + 1, 0, `tool_timeout_sec = ${seconds}`)
  const output = lines.join('\n')
  expected.mcp_servers[SERVER_NAME].tool_timeout_sec = seconds
  if (!isDeepStrictEqual(codexConfig(output), expected)) throw new Error('无法在不改动其他设置的情况下写入 media-look 的超时时间。')
  const { atomicWrite } = await import('../lib/io.js')
  await atomicWrite(file, output)
}

/**
 * 在 Codex 里登记 media-look，工具超时设为 300 秒（media look 在 40 秒内先返回「后台运行中」）。已经登记过的先删掉再登记，最后用 codex mcp get 读回核对。
 * @param {{dataDir:string,env:NodeJS.ProcessEnv,home:string,runtime?:{command:string,env:Record<string,string>}}} options 数据目录、环境变量、主目录和运行时。
 * @returns {Promise<{cli:string,command:string,server:string,backup?:string}>} 用的命令行、登记的命令和入口、配置备份的位置。
 */
export async function setupCodex({ dataDir, env, home, runtime = runtimeCommand({ env }) }) {
  const server = requireInstalled(dataDir)
  const cli = codexCommand({ env })
  if (!cli) throw new Error('未找到 Codex 的命令行 codex。请安装 Codex 或 ChatGPT App 后重新运行，或按 README 手动登记')
  const file = codexConfigFile({ env, home })
  const saved = await backup(file, dataDir, 'codex-config.toml')
  const registered = run(cli, ['mcp', 'get', SERVER_NAME, '--json'], env).status === 0
  // get 失败也可能已有本地登记，add 部分写入后还要能恢复。
  const backedUp = saved && codexEntry(await readFile(saved, 'utf8')) !== undefined
  await registerClient({ file, saved, client: 'codex', registered: registered || backedUp }, async () => {
    if (registered) runChecked(cli, ['mcp', 'remove', SERVER_NAME], env)
    runChecked(cli, ['mcp', 'add', SERVER_NAME, ...Object.entries(clientEnvironment(runtime, dataDir, home)).flatMap(([key, value]) => ['--env', `${key}=${value}`]), '--', runtime.command, server], env)
    await setToolTimeout(file, CODEX_TOOL_TIMEOUT_SECONDS)
    const got = JSON.parse(runChecked(cli, ['mcp', 'get', SERVER_NAME, '--json'], env))
    const entry = codexEntry(await readFile(file, 'utf8'))
    const envMatches = Object.entries(clientEnvironment(runtime, dataDir, home)).every(([key, value]) => entry?.env?.[key] === value)
    if (!envMatches || entry?.command !== runtime.command || entry?.args?.[0] !== server ||
      got.tool_timeout_sec !== CODEX_TOOL_TIMEOUT_SECONDS || got.transport?.args?.[0] !== server) {
      throw new Error(`Codex 登记后读回的内容与预期不一致：超时 ${got?.tool_timeout_sec ?? '未返回'}，入口 ${got?.transport?.args?.[0] ?? '未返回'}；${saved ? `修改前的配置在 ${saved}` : '此前没有配置文件，未生成备份'}`)
    }
  })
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

/** 检查可选外部程序、组件与密钥文件；缺失会列出影响与装法，但不影响 doctor 的 healthy 结论。 */
function checkOptionalCapabilities({ config, env, home, ocrInstaller, good, missing, lines }) {
  const tools = [
    ['ffmpeg', config.ffmpegPath, '查看音视频需要此程序', 'brew install ffmpeg'],
    ['ffprobe', config.ffprobePath, '查看音视频需要此程序', 'brew install ffmpeg'],
    ['yt-dlp', config.download.command, '下载视频网站链接需要此程序', 'brew install yt-dlp'],
    ['speech', config.asr.moss.command, '本机语音转写需要此程序', 'brew install speech'],
  ]
  for (const [label, command, use, fix] of tools) {
    const found = executable(command, env)
    if (found) good(label, found)
    else missing(label, `未找到 ${command}（${use}）`, fix)
  }
  const files = [
    ['转写模型', join(mossModelDir(config.asr.moss.model, home), 'decoder.safetensors'), '本机语音转写需要此模型，约 1 GB', speechModelCommand()],
    ['Chrome', config.web.chrome.path, '渲染网页需要此程序', '请安装 Google Chrome，或在配置项 web.chrome.path 中填写浏览器路径'],
    ['LibreOffice Kit', config.doc.office.kit, '查看 Word 和幻灯片的页面图、打开旧版 Office 文件需要此组件', '它随 DeepSeek Harness App 安装；未安装 App 时，请在配置项 doc.office.kit 中填写套件路径'],
    ['本机文字识别', config.ocr.local.python, '识别扫描件和图片中的文字需要此组件', `运行 ${ocrInstaller} --preflight 查看要下载的清单`],
  ]
  for (const [label, file, use, fix] of files) {
    if (file && existsSync(file)) good(label, file)
    else missing(label, `未找到 ${file || '（未配置）'}（${use}）`, fix)
  }
  if (existsSync(config.keysFile)) good('云端密钥文件', config.keysFile)
  else lines.push(`– 云端密钥文件：未找到 ${config.keysFile}，只用本机处理时不需要`)
}

/** 检查 Claude Code 与 Codex 是否至少有一个登记到当前安装版入口。 */
async function checkClientRegistrations({ dataDir, env, home, installed, good, missing }) {
  const server = serverPathOf(dataDir)
  const matchesHome = entry => {
    if (entry.env !== undefined && (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env))) return false
    const directory = entry.env?.MEDIA_LOOK_HOME
    return (directory === undefined ? join(home, '.media-look') : directory) === dataDir
  }
  const matchesServer = entry => (typeof entry.command === 'string' && entry.command.trim() && Array.isArray(entry.args) && entry.args[0] === server) || registersNpmCommand(entry, env)
  const add = client => installed ? `运行 media-look-mcp setup ${client}` : `运行 ${REGISTER[client].add}`
  const redo = client => installed ? add(client) : `运行 ${REGISTER[client].remove}，再运行 ${REGISTER[client].add}`
  let registered = false
  const claudeFile = claudeConfigFile({ env, home })
  let claude, claudeConfigFailed = false
  try {
    claude = existsSync(claudeFile) ? JSON.parse(await readFile(claudeFile, 'utf8')).mcpServers?.[SERVER_NAME] : undefined
  } catch {
    missing('Claude Code', '配置文件无法读取或解析', '检查 .claude.json 格式和权限')
    claudeConfigFailed = true
  }
  if (!claudeConfigFailed) {
    if (!claude) missing('Claude Code', '未登记', add('claude'))
    else if (!matchesServer(claude)) missing('Claude Code', '登记的命令或入口无效', redo('claude'))
    else if (!matchesHome(claude)) missing('Claude Code', '登记的 MEDIA_LOOK_HOME 与数据目录不一致', redo('claude'))
    else { good('Claude Code', `已登记（${claude.command}）`); registered = true }
  }
  const codexFile = codexConfigFile({ env, home })
  let codexText = ''
  try { if (existsSync(codexFile)) codexText = await readFile(codexFile, 'utf8') }
  catch {
    missing('Codex', '配置文件无法读取', '检查 config.toml 权限')
    return registered
  }
  let entry
  try { entry = codexEntry(codexText) }
  catch (error) { missing('Codex', error.message); return registered }
  if (!entry) missing('Codex', '未登记', add('codex'))
  else if (!matchesServer(entry)) missing('Codex', '登记的入口不是安装版', redo('codex'))
  else if (!matchesHome(entry)) missing('Codex', '登记的 MEDIA_LOOK_HOME 与数据目录不一致', redo('codex'))
  else { good('Codex', '已登记'); registered = true }
  return registered
}

/**
 * 检查运行时、安装、配置、外部程序、密钥文件和两个客户端的登记，逐行给出结论；安装和配置必须有效，至少要有一个支持的客户端指向当前安装版。可选能力缺失不影响 healthy。
 * @param {{dataDir:string,env:NodeJS.ProcessEnv,home:string,from?:string}} options 数据目录、环境变量、主目录和正在运行的包的位置。
 * @returns {Promise<{lines:string[],healthy:boolean}>} 结论行；未安装、配置读不出来或没有登记当前安装版的 Claude Code/Codex 时 healthy 为 false。
 */
export async function doctor({ dataDir, env, home, from = packageRoot() }) {
  const lines = []
  let healthy = true
  const good = (label, detail) => lines.push(`✓ ${label}：${detail}`)
  const missing = (label, detail, fix) => lines.push(`✗ ${label}：${detail}${fix ? `。${fix}` : ''}`)
  const requiredMissing = (label, detail, fix) => { missing(label, detail, fix); healthy = false }
  const runtime = runtimeCommand({ env })
  good('运行时', process.versions.electron ? `DSH 自带的运行时（Node ${process.versions.node}）` : `Node ${process.versions.node}（${runtime.command}）`)
  const installed = await readCurrentVersion(join(dataDir, 'app', 'current'))
  if (installed) {
    try {
      await checkServer(join(dataDir, 'app', 'current'))
      good('安装', `${installed}（${join(dataDir, 'app', installed)}）`)
    } catch { requiredMissing('安装', '当前服务器入口缺失或无法读取', '运行 media-look-mcp install') }
  }
  else {
    const npm = npmPackage(from)
    if (npm) good('安装', `npm 包 ${npm.version}（${npm.dir}）`)
    else requiredMissing('安装', '未安装', `运行 npm install -g ${PACKAGE_NAME}`)
  }
  let config
  try {
    config = await loadLookConfig({ home, env, Schema })
  } catch (error) {
    requiredMissing('配置', error.message, `请修正 ${join(dataDir, 'config.json')} 后重新运行 doctor`)
    return { lines, healthy }
  }
  good('配置', join(dataDir, 'config.json'))
  if (config.ignoredFields.length) lines.push('⚠ ' + configWarning(config.ignoredFields))
  checkOptionalCapabilities({
    config, env, home, good, missing, lines,
    ocrInstaller: installed ? `${runtimeText(runtime)} ${JSON.stringify(join(dataDir, 'app', 'current', 'scripts', 'install-ocr.mjs'))}` : `${PACKAGE_NAME} install-ocr`,
  })
  if (!(await checkClientRegistrations({ dataDir, env, home, installed, good, missing }))) healthy = false
  return { lines, healthy }
}
