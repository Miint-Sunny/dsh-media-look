/** Windows 安装位置和禁止读取的用户数据目录。 */
import { statSync } from 'node:fs'
import { win32 as path } from 'node:path'

const app = 'DeepSeek Harness'
const kit = 'node_modules/@deepseek-ai/libreoffice-kit/lib/index.js'
const drivePath = value => typeof value === 'string' && /^[a-z]:[/\\]/i.test(value)

/** Windows 文档子进程使用系统工具路径和本次工作的专用目录。 */
export function windowsDocumentEnv(dir, env = process.env) {
  const SystemRoot = env.SystemRoot || 'C:\\Windows'
  return {
    SystemRoot, WINDIR: SystemRoot, PATH: path.join(SystemRoot, 'System32'),
    USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, HOME: dir,
    TEMP: dir, TMP: dir, TMPDIR: dir, ELECTRON_RUN_AS_NODE: '1',
  }
}

/** 普通 Windows 文件名，排除备用数据流和保留的设备名。 */
export function windowsFilename(name) {
  return name.length > 0 && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) &&
    !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(name)
}

/** 程序候选必须是普通文件。 */
export function existingFile(path) {
  try { return statSync(path).isFile() }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return false
    throw error
  }
}

/** 只在 PATH 的绝对本机目录中查找 .exe，不使用 Windows 默认的当前目录搜索。 */
export function windowsExecutable(command, env, exists = existingFile) {
  if (drivePath(command)) return exists(command) ? command : undefined
  if (!windowsFilename(command) || path.extname(command) && !/\.exe$/i.test(command)) return undefined
  const name = /\.exe$/i.test(command) ? command : command + '.exe'
  const search = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  return search.split(';').map(dir => dir.trim().replace(/^"(.*)"$/, '$1')).filter(drivePath)
    .map(dir => path.join(dir, name)).find(exists)
}

function resourcesFrom(executable) {
  if (!drivePath(executable)) return []
  const dir = path.dirname(executable)
  const packaged = /^(.*[\\/]resources)[\\/]runtime(?:[\\/]|$)/i.exec(dir)?.[1]
  return [path.join(dir, 'resources'), ...(packaged ? [packaged] : [])]
}
const chrome = 'Google/Chrome/Application/chrome.exe'
const edge = 'Microsoft/Edge/Application/msedge.exe'

/** 从运行中的 App 或标准安装目录查找套件入口、Chrome 和 Edge。 */
export function windowsPrograms({ env, execPath, resourcesPath, exists }) {
  const programDirs = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(dir => typeof dir === 'string' && path.isAbsolute(dir))
  const local = path.isAbsolute(env.LOCALAPPDATA ?? '') ? env.LOCALAPPDATA : undefined
  const first = paths => paths.find(exists) ?? ''
  const resources = [
    resourcesPath,
    ...resourcesFrom(execPath),
    ...resourcesFrom(env.DSH_DESKTOP_NODE_EXECUTABLE),
    ...(local ? [path.join(local, 'Programs', app, 'resources')] : []),
    ...programDirs.map(dir => path.join(dir, app, 'resources')),
  ].filter(dir => typeof dir === 'string' && path.isAbsolute(dir))
  const browserDirs = [...(local ? [local] : []), ...programDirs]
  return {
    kit: first(resources.flatMap(dir => [path.join(dir, 'app.asar.unpacked', 'dsh', kit), path.join(dir, 'dsh', kit)])),
    browser: first([chrome, edge].flatMap(bin => browserDirs.map(dir => path.join(dir, bin)))),
  }
}

const credentials = ['Microsoft/Credentials', 'Microsoft/Protect', 'Microsoft/Vault', 'Microsoft/Crypto']
const localProfiles = [
  ...['Chrome', 'Chrome Beta', 'Chrome Dev', 'Chrome SxS'].map(name => 'Google/' + name + '/User Data'),
  ...['Edge', 'Edge Beta', 'Edge Dev', 'Edge SxS'].map(name => 'Microsoft/' + name + '/User Data'),
  'Chromium/User Data',
  'BraveSoftware/Brave-Browser/User Data', 'Vivaldi/User Data',
  'Packages/Mozilla.Firefox_n80bbvh6b1yt2/LocalCache/Roaming/Mozilla/Firefox',
]
const roamingProfiles = ['Mozilla/Firefox/Profiles', 'Mozilla/Firefox/profiles.ini', 'Opera Software']

/** 解析 DSH_HOME，包括相对路径和主目录缩写。 */
export function windowsDshHome(home, env, cwd = process.cwd()) {
  const value = env.DSH_HOME
  if (!value?.trim()) return path.join(home, '.dsh')
  if (value === '~') return home
  return /^~[\\/]/.test(value) ? path.join(home, value.slice(2)) : path.resolve(cwd, value)
}

/** 拦截 Windows 凭据目录和浏览器配置文件目录，包括环境变量重定向的位置。 */
export function windowsDeniedPaths(home, env, cwd) {
  const locations = [
    [path.join(home, 'AppData/Local'), localProfiles], [env.LOCALAPPDATA, localProfiles],
    [path.join(home, 'AppData/Roaming'), roamingProfiles], [env.APPDATA, roamingProfiles],
  ]
  const denied = locations.flatMap(([dir, profiles]) =>
    typeof dir === 'string' && path.isAbsolute(dir) ? [...credentials, ...profiles].map(name => path.join(dir, name)) : [])
  const dshDirs = [path.join(home, '.dsh'), windowsDshHome(home, env, cwd)]
  for (const dir of dshDirs) denied.push(path.join(dir, '.credentials.yaml'), path.join(dir, '.env'))
  return denied
}
