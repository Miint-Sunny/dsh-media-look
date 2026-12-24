/** 读数据目录下的 config.json，交给共用的配置定义校验；拼错的字段直接报错，路径里的 ~ 展开成绝对路径。 */
import { readFile } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { createConfig, PRIVATE_PATHS, knownConfig, upgradeLegacyConfig } from '../config.js'
import { windowsDeniedPaths, windowsDshHome } from '../windows.js'
import { LookError } from './errors.js'

// 配置页按界面语言说明错误，工具和命令行仍可直接显示完整消息。
function invalidConfig(message, issue) {
  return Object.assign(new LookError('bad_config', message), { issue })
}

/** 当前配置和备份必须满足相同的 JSON 格式要求。 */
export function parseConfig(content, file) {
  let raw
  try { raw = JSON.parse(content) } catch { throw invalidConfig(`配置文件 ${file} 不是有效的 JSON`, { kind: 'json' }) }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidConfig(`配置文件 ${file} 的顶层必须是对象`, { kind: 'object' })
  return raw
}

/** 两个入口以相同格式报告配置错误。不要用默认的上传或目录设置处理本次请求。 */
export function configurationFailure(error) {
  if (error.code !== 'bad_config') throw error
  return { kind: 'error', code: error.code, title: '【查看失败】', images: [], next: [], elapsedMs: 0,
    lines: [error.message, '请修复 config.json，或在 DSH 的 media look 配置页恢复上一版，然后重试。'] }
}

/** 只列名称，配置项的值不进入提示。 */
export function configWarning(fields) {
  return `已忽略当前版本无法识别的配置项（${fields.join('、')}）。请检查拼写，并确认 DSH 插件和 MCP 入口都已更新。`
}

/** 每个 DSH 会话或 MCP 进程只提示一次。返回副本，避免改动后台任务复用的结果。 */
export function withConfigWarning(service, fields) {
  if (!fields?.length) return service
  const message = configWarning(fields), notified = new Set()
  return Object.fromEntries(Object.entries(service).map(([key, run]) => [key, async (args, context) => {
    const result = await run(args, context)
    const id = context?.scope?.agent?.id
    if (notified.has(id) || context?.scope?.signal?.aborted) return result
    notified.add(id)
    // 卡片用首行概括错误，有读取步骤时只展示 notes。保留原来的首行和已有说明。
    return { ...result, lines: [...result.lines, message],
      ui: { ...result.ui, notes: [...(result.ui?.notes ?? []), message] } }
  }]))
}

/** 即使文件损坏，配置页也能确定原文件和备份的位置。 */
export function sharedConfigLocation({ home, env, platform = process.platform }) {
  const path = platform === 'win32' ? win32 : posix
  const dataDir = env.MEDIA_LOOK_HOME ? expand(env.MEDIA_LOOK_HOME, home, 'MEDIA_LOOK_HOME', path) : path.join(home, '.media-look')
  const file = path.join(dataDir, 'config.json')
  return { dataDir, file }
}

/** 读共用的配置文件。数据目录是 env.MEDIA_LOOK_HOME，没有就是 ~/.media-look；文件不存在时当作空配置。
 * @param {{home:string,env:object,read?:Function}} options 主目录、环境变量和可注入的读文件函数。
 * @returns {Promise<{dataDir:string,file:string,raw:object}>} 数据目录、配置文件路径和文件里的原始配置。
 */
export async function readSharedConfig({ home, env, read = readFile, platform = process.platform }) {
  const { dataDir, file } = sharedConfigLocation({ home, env, platform })
  let content
  try { content = await read(file, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return { dataDir, file, raw: {} }
    throw new LookError('bad_config', `无法读取配置文件 ${file}（${error.code ?? 'UNKNOWN'}）`)
  }
  return { dataDir, file, raw: parseConfig(content, file) }
}

/** 深合并普通对象；数组和其他值整个替换。上层的值是 null、下层同一个键是一组设置（普通对象）时，当作上层没写这个键，保留下层：YAML 里只写 `lighton:` 读出来就是 null，不该冲掉 config.json 里整组设置；叶子字段的 null 照旧替换。不导出：两层要先各自换成现在的写法再合并，入口一律经 overlayConfig。
 * @param {object} base 底下的配置。
 * @param {object} override 盖上去的配置。
 * @returns {object} 合并后的新对象，两个输入都不改。
 */
function mergeConfig(base, override) {
  const result = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const plain = item => item && typeof item === 'object' && !Array.isArray(item)
    if (value === null && plain(base[key])) continue
    result[key] = plain(value) && plain(base[key]) ? mergeConfig(base[key], value) : value
  }
  return result
}

/** 把一层原始配置的旧写法换成现在的字段，取值无效时报 bad_config，写明配置来源。 */
function upgradeLayer(raw, file) {
  try { return upgradeLegacyConfig(raw) } catch (error) { throw invalidConfig(`${file} 有误：${error.message}`, { kind: 'value', detail: error.message }) }
}

/** DSH 入口和配置页用的合并：config.json 和 cordis 里这个插件的配置各自先把旧写法换成现在的字段，再把 cordis 的深合并上去（规则同 mergeConfig）。新旧位置只在同一层里比，所以同一个设置不论写在新位置还是旧位置，cordis 的都盖过 config.json 的。
 * @param {object} base config.json 里的原始配置。
 * @param {object} override cordis 里这个插件的配置。
 * @param {string} file 报错里写的配置来源。
 * @returns {object} 合并后的原始配置，两个输入都不改。
 */
export function overlayConfig(base, override, file) {
  const merged = mergeConfig(upgradeLayer(base, file), upgradeLayer(override, file))
  if (Array.isArray(base.deniedPaths) && Array.isArray(override.deniedPaths)) {
    merged.deniedPaths = [...base.deniedPaths, ...override.deniedPaths]
  }
  return merged
}

/** 校验并补全配置。没写 cache.dir、keysFile 时，缓存和 key 文件放在数据目录下；本机 OCR 的解释器和模型目录（ocr.local、ocr.layout.lighton、ocr.layout.paddle-vl 下）没写时也放在数据目录下；数据目录的 private 子目录总在 deniedPaths 里。
 * @param {object} raw 原始配置：MCP 入口是 config.json 的内容，DSH 入口是 overlayConfig 的结果。
 * @param {{Schema:object,home:string,dataDir:string,file:string}} options 注入的 schemastery、主目录、数据目录和报错里写的配置来源。
 * @returns {object} 完整配置，带 dataDir。
 */
export function resolveLookConfig(raw, { Schema, home, dataDir, file, ...runtime }) {
  const windows = (runtime.platform ?? process.platform) === 'win32'
  const pathApi = windows ? win32 : posix
  const { join } = pathApi
  const fromHome = (value, name) => expand(value, home, name, pathApi)
  const directory = (value, name) => fromHome(value === '~' || value.startsWith('~/') || windows && value.startsWith('~\\')
    ? value : pathApi.resolve(runtime.cwd ?? process.cwd(), value), name)
  const { Config, resolveConfig } = createConfig(Schema, runtime)
  if (raw.mcp && Object.hasOwn(raw.mcp, 'keysFile')) throw new LookError('bad_config', 'mcp.keysFile 已改名为顶层 keysFile')
  raw = upgradeLayer(raw, file)
  const known = knownConfig(Config, raw)
  if (known.dotted.length) {
    const example = '{"router":{"runLocation":"local"},"mcp":{"allowedRoots":["~/Documents"]}}'
    throw invalidConfig(`${file} 中的配置项（${known.dotted.join('、')}）不能直接用带点的名称作键。请按层级写成嵌套对象，例如 ${example}`,
      { kind: 'dotted', fields: known.dotted, example })
  }
  if (known.typos.length) throw invalidConfig(`${file} 中有无法识别的字段，请检查拼写（${known.typos.join('、')}）`, { kind: 'spelling', fields: known.typos })
  raw = known.raw
  let config
  try {
    config = resolveConfig(raw)
  } catch (error) {
    throw invalidConfig(`${file} 有误：${error.message}`, { kind: 'value', detail: error.message })
  }
  // schemastery 放过数组里的 null，展开路径和主机名之前先按字段名报 bad_config。
  for (const [name, list] of [['allowedRoots', config.allowedRoots], ['mcp.allowedRoots', config.mcp.allowedRoots], ['deniedPaths', config.deniedPaths],
    ['defaultDeniedPathExceptions', config.defaultDeniedPathExceptions], ['download.allowedHosts', config.download.allowedHosts],
    ['web.ego.sites', config.web.ego.sites], ...config.web.cookies.map(cookie => ['web.cookies.hosts', cookie.hosts])]) stringList(list, name)
  config.cache.dir = raw.cache?.dir === undefined ? join(dataDir, 'cache') : directory(config.cache.dir, 'cache.dir')
  if (config.download.dir) config.download.dir = directory(config.download.dir, 'download.dir')
  config.allowedRoots = config.allowedRoots.map(path => fromHome(path, 'allowedRoots'))
  config.mcp.allowedRoots = config.mcp.allowedRoots.map(path => fromHome(path, 'mcp.allowedRoots'))
  const environment = runtime.env ?? process.env
  const cwd = runtime.cwd ?? process.cwd()
  const additionalDenied = []
  const environmentPath = value => value === '~' ? home
    : value.startsWith('~/') || windows && value.startsWith('~\\') ? pathApi.join(home, value.slice(2))
      : pathApi.resolve(cwd, value)
  if (typeof environment.CODEX_HOME === 'string' && environment.CODEX_HOME.trim()) {
    additionalDenied.push(join(environmentPath(environment.CODEX_HOME), 'auth.json'))
  }
  if (typeof environment.DSH_HOME === 'string' && environment.DSH_HOME.trim()) {
    const dshHome = windows ? windowsDshHome(home, environment, cwd) : environmentPath(environment.DSH_HOME)
    additionalDenied.push(join(dshHome, '.credentials.yaml'), join(dshHome, '.env'))
  }
  const defaults = [...PRIVATE_PATHS, ...(windows ? windowsDeniedPaths(home, environment, cwd) : ['~/Library/Keychains', '~/Library/Cookies'])]
  const pathKey = path => windows ? win32.resolve(path).toLowerCase() : posix.resolve(path)
  const exceptions = new Set(config.defaultDeniedPathExceptions.map(path => pathKey(fromHome(path, 'defaultDeniedPathExceptions'))))
  const builtin = defaults.map(path => fromHome(path, 'deniedPaths')).filter(path => !exceptions.has(pathKey(path)))
  config.keysFile = raw.keysFile === undefined ? join(dataDir, 'private', 'keys.env') : fromHome(config.keysFile, 'keysFile')
  const venvPython = venv => venv + (windows ? '/Scripts/python.exe' : '/bin/python')
  for (const [group, name, path] of [
    ['local', 'python', venvPython('ocr/venv')], ['local', 'modelsDir', 'ocr/paddlex'],
    ['layout.lighton', 'python', venvPython('ocr/vlm-venv')], ['layout.lighton', 'modelsDir', 'ocr/models/LightOnOCR-3-0.8B'],
    ['layout.paddle-vl', 'python', venvPython('ocr/paddle-vl/venv')], ['layout.paddle-vl', 'serverPython', venvPython('ocr/vlm-venv')],
    ['layout.paddle-vl', 'modelDir', 'ocr/paddle-vl/models/PaddleOCR-VL-1.8'], ['layout.paddle-vl', 'layoutModelDir', 'ocr/paddle-vl/models/PP-DocLayoutV3'],
  ]) {
    const keys = group.split('.'), settings = keys.reduce((value, key) => value[key], config.ocr)
    settings[name] = keys.reduce((value, key) => value?.[key], raw.ocr)?.[name] === undefined
      ? join(dataDir, path) : fromHome(settings[name], 'ocr.' + group + '.' + name)
  }
  if (config.download.cookiesFile) config.download.cookiesFile = fromHome(config.download.cookiesFile, 'download.cookiesFile')
  config.web.cookies = config.web.cookies.map(cookie => ({ ...cookie, hosts: cookie.hosts.map(host => host.toLowerCase()), file: fromHome(cookie.file, 'web.cookies.file') }))
  const cookies = [config.download.cookiesFile, ...config.web.cookies.map(cookie => cookie.file)].filter(Boolean)
  // 私有目录、暂存目录和正在使用的凭据不受默认清单例外的影响。
  config.deniedPaths = [...new Set([...builtin, ...config.deniedPaths.map(path => fromHome(path, 'deniedPaths')),
    ...additionalDenied, join(dataDir, 'private'), join(config.cache.dir, 'tmp'), config.keysFile, ...cookies])]
  config.web.ego.command = fromHome(config.web.ego.command, 'web.ego.command')
  config.web.ego.sites = config.web.ego.sites.map(host => host.toLowerCase())
  // 保留配置来源和启动目录。用户明确允许主目录时，读写范围与默认值不同。
  return { ...config, dataDir, ignoredFields: known.ignoredFields, mcpPaths: { home, cwd, defaultMcpRoots: raw.mcp?.allowedRoots == null } }
}

/** MCP 入口用：读 config.json 并校验。
 * @param {{home:string,env:object,read?:Function,Schema:object}} options 主目录、环境变量、可注入的读文件函数和 schemastery。
 * @returns {Promise<object>} 完整配置，带 dataDir。
 */
export async function loadLookConfig({ home, env, read, Schema, ...runtime }) {
  const shared = await readSharedConfig({ home, env, read, platform: runtime.platform })
  return resolveLookConfig(shared.raw, { Schema, home, env, ...shared, ...runtime })
}

function stringList(list, name) {
  for (const item of list) if (typeof item !== 'string') throw new LookError('bad_config', `配置字段 ${name} 里的每一项都必须是字符串：${JSON.stringify(item)}`)
}

function expand(path, home, name, pathApi) {
  if (path === '~') return home
  if (path.startsWith('~/') || pathApi === win32 && path.startsWith('~\\')) return pathApi.join(home, path.slice(2))
  if (!pathApi.isAbsolute(path)) throw new LookError('bad_config', `配置字段 ${name} 里的路径必须是绝对路径或以 ~/ 开头：${path}`)
  return path
}
