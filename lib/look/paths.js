/** 两个入口的路径检查。分别核对读取和保存范围，禁止路径同时检查原路径和真实路径。 */
import { lstat as nativeLstat, mkdir, readlink as nativeReadlink, realpath as nativeRealpath, stat as nativeStat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { windowsFilename } from '../windows.js'
import { LookError } from './errors.js'

/** macOS 11 起 open(2) 的标志：路径上任何一级是软链接都报 ELOOP。Node 的 fs.constants 没有它；不能和 O_NOFOLLOW 同时给（EINVAL）。
 * 检查过的路径在打开时只要有一级父目录被换成软链接，就打不开，不会读到或写进别处。
 */
export const O_NOFOLLOW_ANY = process.platform === 'darwin' ? 0x20000000 : 0

/** 自动授权只属于首次核对的目录。目录被移走、改指或同名重建都不能扩大权限。 */
export function outputRootCheck(dir) {
  let original
  const check = async (realpath = nativeRealpath) => {
    const info = await nativeLstat(dir, { bigint: true })
    if (!info.isDirectory()) throw new LookError('outside_roots', '输出文件夹不是实际的文件夹（可能是链接或文件），已停止读写。')
    const real = await realpath(dir)
    const confirmed = await nativeLstat(real, { bigint: true })
    const id = info.dev + '/' + info.ino
    if (!confirmed.isDirectory() || confirmed.dev !== info.dev || confirmed.ino !== info.ino ||
        original && (original.id !== id || original.real !== real)) {
      throw new LookError('outside_roots', '输出文件夹已被替换，已停止读写。')
    }
    original ??= { id, real }
    return real
  }
  check.realPath = () => original?.real
  return check
}

/** 记录输出目录的真实路径和身份。自定义下载目录不存在时，等首次下载再创建。 */
export async function prepareOutputRoots(screenStore, downloads, zipDir) {
  const checks = new Map([
    [screenStore.dir, screenStore.verifyRoot],
    [zipDir, outputRootCheck(zipDir)],
  ])
  for (const [dir, check] of checks) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await check()
  }
  const { root, verifyRoot, initialize } = downloads.io
  try {
    if (downloads.config.download.dir) await verifyRoot()
    else await initialize()
  } catch { /* 下载目录不可用时，其他目录仍可读取。 */ }
  // 仅在初始化或下载时确认目录身份。查看其他文件时不能授权此后出现的同名目录。
  checks.set(root, realpath => verifyRoot.realPath() && verifyRoot(realpath))
  return checks
}

/** 标识一次路径检查所见的文件及其内容版本。 */
export function fileVersion(info) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/')
}

/** 建一个路径检查器。允许目录不存在的跳过；禁止路径不存在的按字面比较。
 * @param {{allowedRoots:string[],outputRoots?:Map<string,Function>,deniedPaths:string[],cwd?:string,home?:string,configFile:string,defaultMcpRoots?:boolean,explicitRoots?:string[],dataDir?:string,cacheDir?:string,downloadDir?:string,fs?:{realpath:Function,stat:Function,lstat:Function,readlink:Function},platform?:string}} options 已展开的绝对路径、相对路径的基准目录和配置文件位置（写进报错里）。
 * @returns {{resolve:(target:string)=>Promise<{path:string,realPath:string,size:number,mtimeMs:number,version:string}>,resolveEntry:(target:string,verifyZipEntry?:Function)=>Promise<{path:string,realPath:string,directory:boolean,size:number,mtimeMs:number,version:string}>,denyFilter:(previous?:Function)=>Promise<(realPath:string)=>Promise<boolean>>,resolveWritable:(target:string)=>Promise<string>,verifyOutputRoot:Function}} 检查器：resolve 读已有的普通文件；resolveEntry 还支持目录，可传入 verifyZipEntry 核对解压条目的来源；denyFilter 按当前的禁止路径给出判断函数，用于逐项核对已在允许目录里的路径，传入上一次的判断函数且规则没有变化时原样返回；resolveWritable 检查要写的位置，父目录必须已存在，返回规范的绝对路径，禁止目标是符号链接（写入时不覆盖已有文件）。
 */
export function createPathGuard({ allowedRoots, outputRoots = new Map(), deniedPaths, cwd = process.cwd(), home = homedir(), configFile,
  defaultMcpRoots = allowedRoots.length === 1 && allowedRoots[0] === home, explicitRoots = defaultMcpRoots ? [] : allowedRoots, dataDir, cacheDir, downloadDir,
  platform = process.platform, fs = { realpath: nativeRealpath, stat: nativeStat, lstat: nativeLstat, readlink: nativeReadlink } }) {
  const windows = platform === 'win32'
  const { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } = windows ? win32 : posix
  // win32.relative 按 Windows 路径规则比较大小写、卷名和目录分隔符。
  function inside(root, path) {
    const rel = relative(root, path)
    return rel === '' || !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
  }
  const localWindowsPath = path => !/^[\\/]{2}/.test(path)
  const ordinaryWindowsPath = path => localWindowsPath(path) && !/^[a-z]:(?![\\/])/i.test(path) &&
    path.replace(/^[a-z]:/i, '').split(/[\\/]/).every(part => !part || part === '.' || part === '..' || windowsFilename(part))
  const invalidPath = () => new LookError('denied', '请使用本机的普通 Windows 文件路径。')
  // 逐段检查本机链接，避免 realpath 先跟随链接到 UNC 共享。
  async function windowsRealpath(path) {
    let candidate = win32.normalize(path)
    for (let hops = 0; hops < 40; hops++) {
      let parent = win32.parse(candidate).root
      if (!/^[a-z]:\\$/i.test(parent)) throw invalidPath()
      const parts = candidate.slice(parent.length).split('\\').filter(Boolean)
      let index = 0
      for (; index < parts.length; index++) {
        const entry = join(parent, parts[index])
        if (!(await fs.lstat(entry)).isSymbolicLink()) { parent = entry; continue }
        let target = await fs.readlink(entry)
        if (target.startsWith('\\\\?\\') && /^[a-z]:[/\\]/i.test(target.slice(4))) target = target.slice(4)
        if (!ordinaryWindowsPath(target)) throw invalidPath()
        candidate = resolve(parent, target, ...parts.slice(index + 1))
        break
      }
      if (index === parts.length) return fs.realpath(candidate)
    }
    throw invalidPath()
  }
  const realpath = windows ? windowsRealpath : path => fs.realpath(path)
  function absolutePath(target) {
    const path = target
    const fromHome = path.startsWith('~/') || windows && path.startsWith('~\\')
    const expanded = path === '~' ? home : fromHome ? resolve(home, path.slice(2)) : path
    if (windows) {
      if (!ordinaryWindowsPath(path)) throw invalidPath()
      const absolute = resolve(cwd, expanded)
      if (!ordinaryWindowsPath(absolute)) throw invalidPath()
      return absolute
    }
    return isAbsolute(expanded) ? expanded : resolve(cwd, expanded)
  }
  const logicalDenied = deniedPaths.map(path => resolve(cwd, path))
  const commonDirs = ['Downloads', 'Documents', 'Desktop', 'Movies', 'Music', 'Pictures']
  const writeRoots = defaultMcpRoots ? [...commonDirs.map(dir => join(home, dir)), cwd] : allowedRoots
  dataDir ??= join(home, '.media-look')
  cacheDir ??= join(dataDir, 'cache')
  downloadDir ??= join(dirname(cacheDir), 'downloads')

  const resolveRoot = path => windows && !localWindowsPath(path) ? undefined : realpath(path).catch(() => undefined)
  async function prepare(mode = 'read') {
    const selected = mode === 'write' ? writeRoots : mode === 'read' ? allowedRoots : explicitRoots
    const preparedRoots = Promise.all(selected.map(resolveRoot))
    const targets = await Promise.all(logicalDenied.map(async path => {
      if (windows && !localWindowsPath(path)) return path
      try { return await realpath(path) }
      catch (error) {
        if (!['ENOENT','ENOTDIR','denied'].includes(error.code)) throw error
        // 待保存的文件通常还不存在，此时比较已存在的父目录和文件名。
        if (mode === 'write' && error.code === 'ENOENT') {
          const parent = await resolveRoot(dirname(path))
          if (parent) return join(parent, basename(path))
        }
        return path
      }
    }))
    const roots = await preparedRoots
    const explicit = roots.filter((root, index) => root && explicitRoots.includes(selected[index]))
    if (mode === 'read') {
      for (const [dir, verify] of outputRoots) {
        if (windows && !localWindowsPath(dir)) continue
        try { roots.push(await verify(realpath)) } catch { /* 不授权失效的自动目录，其他允许目录仍可用。 */ }
      }
    }
    return { roots: roots.filter(Boolean), explicit, denied:[...logicalDenied,...targets] }
  }

  // 工作区、附件和自动输出目录只授予路径访问权。只有用户写入的允许目录能解除整个目录的文件类型限制。
  const appDirs = ['Application Support', 'Containers', 'Group Containers'].map(dir => join(home, 'Library', dir))
  function privateLocation(root, path) {
    if (!inside(root, path)) return false
    if (relative(root, path).startsWith('.')) return true
    return appDirs.some(dir => inside(dir, path))
  }
  const privatePlaces = () => Promise.all([home, ...appDirs].map(resolveRoot))
  async function restricted(real, explicit, absolute = real, info, places) {
    if (explicit.some(root => inside(root, real))) return false
    if (!privateLocation(home, real) && !privateLocation(home, absolute)) {
      const [user, ...apps] = places ?? await privatePlaces()
      if (!(user && privateLocation(user, real)) && !apps.some(dir => dir && inside(dir, real))) return false
    }
    const ext = extname(real).slice(1).toLowerCase()
    const { MEDIA_EXTENSIONS, RASTER_EXTENSIONS } = await import('./folder.js')
    return !(ext === 'pdf' || MEDIA_EXTENSIONS.includes(ext) || RASTER_EXTENSIONS.has(ext)) || !(info ?? await fs.stat(real)).isFile()
  }

  /** 路径检查的共用部分：展开、解析符号链接、对 deniedPaths 和 allowedRoots 判定。noun 是报错里对目标的称呼。 */
  async function check(target, noun, verifyZipEntry) {
    if (typeof target !== 'string' || !target.trim() || target.includes('\0')) throw new LookError('not_found', '路径不能为空')
    const absolute = absolutePath(target)
    const { roots, explicit, denied } = await prepare()
    const rejected = () => new LookError('denied', `${target} 位于禁止读取的位置（deniedPaths），无法读取`)
    if (windows && denied.some(path => inside(path, absolute))) throw rejected()
    const real = await realpathAnyForm(realpath, absolute, target)
    if (windows && !ordinaryWindowsPath(real)) throw invalidPath()
    if (denied.some(path => inside(path, absolute) || inside(path, real))) throw rejected()
    if (!roots.some(root => inside(root, real))) throw new LookError('outside_roots', `${target} 不在允许读取的文件夹中。要读取${noun}，将其所在文件夹加入 ${configFile} 的 mcp.allowedRoots（MCP 入口）或 allowedRoots（DSH 入口）`)
    const info = await fs.stat(real)
    const file = { path: absolute, realPath: real, size: info.size, mtimeMs: info.mtimeMs, version: fileVersion(info) }
    // 只对本次已核对版本的解压条目放宽类型限制。允许目录和禁止路径仍按上面的规则检查。
    if (await restricted(real, explicit, absolute, info) && !(info.isFile() && await verifyZipEntry?.(file))) {
      throw new LookError('denied', `该位置默认只允许读取图片、音频、视频和 PDF。请将文件移到允许读取的普通文件夹，或由用户在 ${configFile} 的 mcp.allowedRoots（MCP 入口）或 allowedRoots（DSH 入口）中指定文件所在文件夹。`)
    }
    return { file, info }
  }

  async function caseInsensitiveVolume(dir) {
    if (platform !== 'darwin') return false
    let current = posix.resolve(dir)
    for (;;) {
      const parent = dirname(current), name = basename(current)
      const variant = name.replace(/[a-z]/gi, char => char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())
      if (variant !== name) {
        try {
          const [currentInfo, parentInfo] = await Promise.all([fs.lstat(current), fs.lstat(parent)])
          if (currentInfo.isSymbolicLink() || parentInfo.isSymbolicLink() || currentInfo.dev !== parentInfo.dev) return false
          const alternate = join(parent, variant)
          const alternateInfo = await fs.lstat(alternate)
          if (alternateInfo.isSymbolicLink()) return false
          return await realpath(current) === await realpath(alternate)
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false
          throw error
        }
      }
      if (current === posix.parse(current).root) return false
      current = parent
    }
  }
  const caseFold = path => posix.normalize(path).normalize('NFC').toLowerCase()
  // 对允许目录以下的每一段检查原名和真实名称，隐藏目录的别名也不能作为保存位置。
  function hiddenPart(root, path) {
    return inside(root, path) && relative(root, path).split(sep).some(part => part.startsWith('.'))
  }
  function protectedHome(path, user, library, fold) {
    const name = fold(path), root = fold(user)
    if (inside(root, name) && relative(root, name).startsWith('.')) return '不能保存到主目录下以点开头的文件或文件夹'
    if (inside(fold(library), name) && !['Mobile Documents', 'CloudStorage'].some(dir => inside(fold(join(library, dir)), name))) {
      return '不能保存到资源库（~/Library）中的非云盘文件夹'
    }
  }
  function internalData(path, data, fold) {
    const name = fold(path), root = fold(data)
    if (!inside(root, name)) return false
    const output = dir => relative(root, dir) !== '' && inside(root, dir) && inside(dir, name)
    return !output(fold(join(cacheDir, 'media'))) && !(output(fold(downloadDir)) && !inside(fold(join(downloadDir, 'state')), name))
  }

  return {
    async verifyOutputRoot(dir) { return outputRoots.get(dir)?.(realpath) },
    async resolve(target) {
      const { file, info } = await check(target, '该文件')
      if (!info.isFile()) throw new LookError('not_file', `${target} 不是普通文件`)
      return file
    },
    async resolveEntry(target, verifyZipEntry) {
      const { file, info } = await check(target, '该文件或文件夹', verifyZipEntry)
      if (!info.isFile() && !info.isDirectory()) throw new LookError('not_file', `${target} 不是普通文件或文件夹`)
      return { ...file, directory: info.isDirectory() }
    },
    async denyFilter(previous) {
      const [prepared, places] = await Promise.all([prepare('filter'), privatePlaces()])
      const denied = [...new Set(prepared.denied)], { explicit } = prepared
      const rules = JSON.stringify([denied, explicit, places])
      if (previous?.rules === rules) return previous
      const isDenied = async realPath => windows && !localWindowsPath(realPath) ||
        denied.some(path => inside(path, realPath)) || restricted(realPath, explicit, realPath, undefined, places)
      return Object.assign(isDenied, { rules })
    },
    async resolveWritable(target) {
      if (typeof target !== 'string' || !target.trim() || target.includes('\0')) throw new LookError('not_found', '保存路径不能为空')
      const absolute = absolutePath(target)
      const { roots, denied } = await prepare('write')
      const hint = defaultMcpRoots ? '请保存到 ~/Downloads、~/Documents、~/Desktop、~/Movies、~/Music、~/Pictures 或启动时的工作目录（主目录和根目录除外）。'
        : writeRoots.length ? `请在允许的文件夹（${writeRoots.join('、')}）中选择非隐藏位置。` : `请先在 ${configFile} 中设置允许保存的文件夹。`
      const rejected = (reason = '该位置禁止读写（deniedPaths）') => new LookError('denied', `${reason}。${hint}`)
      if (windows && denied.some(path => inside(path, absolute))) throw rejected()
      let parent
      try {
        parent = await realpath(dirname(absolute))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        throw new LookError('not_found', `文件夹不存在：${dirname(absolute)}。${hint}`)
      }
      if (windows && !ordinaryWindowsPath(parent)) throw invalidPath()
      const real = join(parent, basename(absolute))
      const fold = await caseInsensitiveVolume(parent) ? caseFold : path => path
      const matches = (root, path) => inside(fold(root), fold(path))
      if (denied.some(path => matches(path, absolute) || matches(path, real))) throw rejected()
      const library = join(home, 'Library')
      const [user, data, realLibrary] = await Promise.all([home, dataDir, library].map(resolveRoot))
      const reason = protectedHome(absolute, home, library, fold) ||
        protectedHome(real, user ?? home, realLibrary ?? join(user ?? home, 'Library'), fold)
      if (reason) throw rejected(reason)
      const permitted = roots.filter(root => !defaultMcpRoots || dirname(root) !== root && relative(root, user ?? home) !== '')
      if (!permitted.some(root => inside(root, real))) throw new LookError('outside_roots', `${target} 不在允许保存的文件夹中。${hint}`)
      if (internalData(absolute, dataDir, fold) || internalData(real, data ?? dataDir, fold)) {
        throw rejected('不能保存到 media look 的配置或内部数据文件夹')
      }
      if (writeRoots.some(root => hiddenPart(root, absolute)) || permitted.some(root => hiddenPart(root, real))) {
        throw rejected('保存路径中的文件名或文件夹名称不能以点开头')
      }
      const entry = await fs.lstat(real).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (entry?.isSymbolicLink()) throw rejected('保存位置不能是符号链接')
      return real
    },
  }
}

async function realpathAnyForm(realpath, absolute, target) {
  for (const form of [absolute, absolute.normalize('NFD'), absolute.normalize('NFC')]) {
    try {
      return await realpath(form)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  throw new LookError('not_found', `未找到文件：${target}`)
}
