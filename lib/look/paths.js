/** MCP 入口的路径检查：只读 allowedRoots 里的普通文件，deniedPaths 一律拒绝；判断都在 realpath 之后做。 */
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
  return async (realpath = nativeRealpath) => {
    const info = await nativeLstat(dir, { bigint: true })
    if (!info.isDirectory()) throw new LookError('outside_roots', '输出目录不是普通目录，已停止读写。')
    const real = await realpath(dir)
    const confirmed = await nativeLstat(real, { bigint: true })
    const id = info.dev + '/' + info.ino
    if (!confirmed.isDirectory() || confirmed.dev !== info.dev || confirmed.ino !== info.ino ||
        original && (original.id !== id || original.real !== real)) {
      throw new LookError('outside_roots', '输出目录已更换，已停止读写。')
    }
    original ??= { id, real }
    return real
  }
}

/** 两个入口在初始化时记录截图、下载及 ZIP 输出目录的真实路径和身份。 */
export async function prepareOutputRoots(screenStore, downloadIo, zipDir) {
  const checks = new Map([
    [screenStore.dir, screenStore.verifyRoot],
    [downloadIo.root, downloadIo.verifyRoot],
    [zipDir, outputRootCheck(zipDir)],
  ])
  for (const [dir, check] of checks) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await check()
  }
  return checks
}

/** 标识一次路径检查所见的文件及其内容版本。 */
export function fileVersion(info) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/')
}

/** 建一个路径检查器。允许目录不存在的跳过；禁止路径不存在的按字面比较。
 * @param {{allowedRoots:string[],outputRoots?:Map<string,Function>,deniedPaths:string[],cwd?:string,home?:string,configFile:string,fs?:{realpath:Function,stat:Function,lstat:Function,readlink:Function},platform?:string}} options 已展开的绝对路径、相对路径的基准目录和配置文件位置（写进报错里）。
 * @returns {{resolve:(target:string)=>Promise<{path:string,realPath:string,size:number,mtimeMs:number,version:string}>,resolveEntry:(target:string)=>Promise<{path:string,realPath:string,directory:boolean,size:number,mtimeMs:number,version:string}>,isDenied:(realPath:string)=>Promise<boolean>,resolveWritable:(target:string)=>Promise<string>,verifyOutputRoot:Function}} 检查器：resolve 读已有的普通文件；resolveEntry 同 resolve 但目录也算合法目标，文件夹的查看用；isDenied 查一个已在允许目录里的路径是否落在 deniedPaths 中；resolveWritable 检查要写的位置，父目录必须已存在，返回规范的绝对路径，不检查文件是否已存在（写的时候用不覆盖的方式写）。
 */
export function createPathGuard({ allowedRoots, outputRoots = new Map(), deniedPaths, cwd = process.cwd(), home = homedir(), configFile, platform = process.platform, fs = { realpath: nativeRealpath, stat: nativeStat, lstat: nativeLstat, readlink: nativeReadlink } }) {
  const windows = platform === 'win32'
  const { basename, dirname, isAbsolute, join, relative, resolve, sep } = windows ? win32 : posix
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
  async function prepare(checkRoots = true) {
    const preparedRoots = checkRoots ? Promise.all(allowedRoots.map(root => {
      if (windows && !localWindowsPath(root)) return undefined
      return realpath(root).catch(() => undefined)
    })) : []
    const targets = await Promise.all(logicalDenied.map(async path => {
      if (windows && !localWindowsPath(path)) return path
      try { return await realpath(path) }
      catch (error) {
        if (!['ENOENT','ENOTDIR','denied'].includes(error.code)) throw error
        return path
      }
    }))
    const roots = await preparedRoots
    if (checkRoots) {
      for (const [dir, verify] of outputRoots) {
        if (windows && !localWindowsPath(dir)) continue
        try { roots.push(await verify(realpath)) } catch { /* 不授权失效的自动目录，其他允许目录仍可用。 */ }
      }
    }
    return { roots: roots.filter(Boolean), denied:[...logicalDenied,...targets] }
  }

  /** 路径检查的共用部分：展开、解析符号链接、对 deniedPaths 和 allowedRoots 判定。noun 是报错里对目标的称呼。 */
  async function check(target, noun) {
    if (typeof target !== 'string' || !target.trim() || target.includes('\0')) throw new LookError('not_found', '路径不能为空')
    const absolute = absolutePath(target)
    const { roots, denied } = await prepare()
    const rejected = () => new LookError('denied', `${target} 位于禁止读取的位置（deniedPaths），无法读取`)
    if (windows && denied.some(path => inside(path, absolute))) throw rejected()
    const real = await realpathAnyForm(realpath, absolute, target)
    if (windows && !ordinaryWindowsPath(real)) throw invalidPath()
    if (denied.some(path => inside(path, absolute) || inside(path, real))) throw rejected()
    if (!roots.some(root => inside(root, real))) throw new LookError('outside_roots', `${target} 不在允许读取的目录中。要读取${noun}，将其所在目录加入 ${configFile} 的 allowedRoots`)
    return { real, absolute }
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
  function insideCaseFolded(root, path) {
    return inside(caseFold(root), caseFold(path))
  }

  return {
    async verifyOutputRoot(dir) { return outputRoots.get(dir)?.(realpath) },
    async resolve(target) {
      const { real, absolute } = await check(target, '该文件')
      const info = await fs.stat(real)
      if (!info.isFile()) throw new LookError('not_file', `${target} 不是普通文件`)
      return { path: absolute, realPath: real, size: info.size, mtimeMs: info.mtimeMs, version: fileVersion(info) }
    },
    async resolveEntry(target) {
      const { real, absolute } = await check(target, '该文件或文件夹')
      const info = await fs.stat(real)
      if (!info.isFile() && !info.isDirectory()) throw new LookError('not_file', `${target} 不是普通文件或目录`)
      return { path: absolute, realPath: real, directory: info.isDirectory(), size: info.size, mtimeMs: info.mtimeMs, version: fileVersion(info) }
    },
    async isDenied(realPath) {
      const { denied } = await prepare(false)
      return windows && !localWindowsPath(realPath) || denied.some(path => inside(path, realPath))
    },
    async resolveWritable(target) {
      if (typeof target !== 'string' || !target.trim() || target.includes('\0')) throw new LookError('not_found', '保存路径不能为空')
      const absolute = absolutePath(target)
      const { roots, denied } = await prepare()
      const rejected = () => new LookError('denied', `${target} 位于禁止读写的位置（deniedPaths）`)
      if (windows && denied.some(path => inside(path, absolute))) throw rejected()
      let parent
      try {
        parent = await realpath(dirname(absolute))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        throw new LookError('not_found', `${dirname(absolute)} 目录不存在`)
      }
      if (windows && !ordinaryWindowsPath(parent)) throw invalidPath()
      const real = join(parent, basename(absolute))
      if (denied.some(path => inside(path, absolute) || inside(path, real))) throw rejected()
      if (await caseInsensitiveVolume(parent) && denied.some(path =>
        insideCaseFolded(caseFold(path), caseFold(absolute)) || insideCaseFolded(caseFold(path), caseFold(real)))) throw rejected()
      if (!roots.some(root => inside(root, real))) throw new LookError('outside_roots', `${target} 不在允许的目录中。要保存到该位置，将目录加入 ${configFile} 的 allowedRoots`)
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
  throw new LookError('not_found', `找不到文件：${target}`)
}
