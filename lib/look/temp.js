/** 每次加载 DSH 插件独占一个工作目录。macOS 清理在已核对身份的目录里使用相对文件名。 */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { O_NOFOLLOW_ANY } from './paths.js'

const exec = promisify(execFile)
const worker = fileURLToPath(import.meta.url)
const DAY = 86400000
const HOST = /^host-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | O_NOFOLLOW_ANY
const changed = () => Error('look-tmp 路径已改变，已停止清理')
const identity = stat => stat.dev + '/' + stat.ino
const info = path => lstat(path, {bigint:true})
const same = async (path, expected) => identity(await info(path)) === expected

async function pin(path, expected) {
  const handle = await open(path, dirFlags)
  try {
    const id = identity(await handle.stat({bigint:true}))
    if (expected && expected !== id) throw changed()
    return {handle, id}
  } catch (error) {await handle.close();throw error}
}

async function inWorker(cwd, id, action, ...args) {
  const {stdout} = await exec(process.execPath, [worker, '--look-temp', id, action, ...args], {
    cwd, env:{ELECTRON_RUN_AS_NODE:'1', PATH:'/usr/bin:/bin:/usr/sbin', LC_ALL:'C', TZ:'UTC'},
  })
  return JSON.parse(stdout)
}

/** Windows 暂存目录继承用户配置文件目录的 ACL，避开可能指向共享目录的 TEMP 环境变量。 */
export async function createWindowsLookScratch(parent = join(homedir(), 'AppData', 'Local', 'Temp')) {
  await mkdir(parent, { recursive: true, mode: 0o700 })
  return mkdtemp(join(await realpath(parent), 'media-look-'))
}

/** 加载时记录存量目录身份。延迟清理只接受这一个目录，不提前创建工作目录。 */
export async function prepareLookTempSweep(cacheDir) {
  if (process.platform === 'win32') return
  const path = join(cacheDir, 'look-tmp')
  let root
  try { root = await pin(path) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  await root.handle.close()
  return () => inWorker(path, root.id, 'sweep')
}

/** Windows 仅清理本次加载独占的目录，保留旧进程遗留的目录。 */
export async function createLookTemp(cacheDir, { platform = process.platform, tempRoot } = {}) {
  if (platform === 'win32') {
    const path = await createWindowsLookScratch(tempRoot)
    const id = identity(await info(path))
    let closing
    return {
      path,
      async sweep() {},
      close() {
        return closing ??= (async () => {
          try { if (await same(path, id)) await rmdir(path) }
          catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error }
        })()
      },
    }
  }
  // Darwin 的 /var 和 /tmp 是系统根目录下的别名。缓存路径后续各级都必须是真实目录。
  const alias = platform === 'darwin' && /^\/(?:var|tmp)(?=\/|$)/.exec(cacheDir)
  if (alias) cacheDir = join(await realpath(alias[0]), cacheDir.slice(alias[0].length))
  const cache = await pin(cacheDir)
  let root, host
  try {
    const created = await inWorker(cacheDir, cache.id, 'create', String(process.pid))
    const rootPath = join(cacheDir, 'look-tmp'), path = join(rootPath, created.name)
    root = await pin(rootPath, created.root)
    host = await pin(path, created.host)
    let closing
    return {path,
      async sweep() {
        await inWorker(rootPath, root.id, 'sweep')
      },
      close() {
        return closing ??= (async () => {
          try {await inWorker(rootPath, root.id, 'close', created.name, host.id)}
          catch (error) {if (error.code !== 'ENOENT') throw error}
          finally {await Promise.all([root.handle.close(), host.handle.close()])}
        })()
      },
    }
  } catch (error) {
    await Promise.all([root?.handle.close(), host?.handle.close()]);throw error
  } finally {await cache.handle.close()}
}

function exited(pid) {
  try { process.kill(pid, 0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

async function hasNoOpenFiles(id) {
  // Darwin volfs 直接按设备号与 inode 查找。目录改名时 lsof 仍检查同一子树；不支持这种寻址的卷保留目录。
  const path = '/.vol/' + id
  try {if (!await same(path, id)) return false}
  catch (error) {if (['ENOENT','ENOTDIR','ENOTSUP','EACCES'].includes(error.code)) return false;throw error}
  try { await exec('/usr/sbin/lsof', ['-nP', '-t', '+D', path], {timeout:5000}); return false }
  catch (error) { return error.code === 1 && !error.signal && !error.stdout.trim() && !error.stderr.trim() }
}

// 仅在短命 helper 内切 cwd。进入与返回都核对已打开的目录，绝不从被替换的祖先重新拼写子项路径。
async function inChild(name, expected, action) {
  const parent = identity(await info('.')), child = await pin(name, expected)
  try {
    process.chdir(name)
    try {
      if (!await same('.', child.id)) throw changed()
      return await action(child.id)
    } finally {
      process.chdir('..')
      if (!await same('.', parent)) throw changed()
    }
  } finally {await child.handle.close()}
}

async function inspectChildren(cutoff, remove) {
  for (const name of await readdir('.')) {
    const stat = await info(name)
    if (Number(stat.mtimeMs) >= cutoff) return false
    if (stat.isDirectory()) {
      const id = identity(stat)
      if (!await inChild(name, id, () => inspectChildren(cutoff, remove))) return false
      if (remove) {
        if (!await same(name, id)) throw changed()
        await rmdir(name)
      }
    } else if (remove) await unlink(name) // unlink 仅移除这个名字；符号链接的目标不会被打开。
  }
  return true
}

async function sweep() {
  const cutoff = Date.now() - DAY
  for (const entry of await readdir('.', {withFileTypes:true})) {
    if (!entry.isDirectory()) continue
    const host = HOST.exec(entry.name)
    if (!host || !exited(Number(host[1]))) continue
    try {
      const before = await info(entry.name), id = identity(before)
      if (!before.isDirectory() || Number(before.mtimeMs) >= cutoff) continue
      if (!await inChild(entry.name, id, () => inspectChildren(cutoff, false))) continue
      if (!await hasNoOpenFiles(id)) continue
      const emptied = await inChild(entry.name, id, async () => {
        if ((await info('.')).mtimeNs !== before.mtimeNs) return false
        return inspectChildren(cutoff, true)
      })
      if (emptied && await same(entry.name, id)) await rmdir(entry.name)
    } catch (error) {
      if (!['ENOENT','ENOTEMPTY','ENOTDIR','ELOOP'].includes(error.code)) throw error
    }
  }
}

async function work([expected, action, arg, hostId]) {
  if (!await same('.', expected)) {
    if (action === 'close') return false
    throw changed()
  }
  if (action === 'create') {
    try {await mkdir('look-tmp', {mode:0o700})}
    catch (error) {if (error.code !== 'EEXIST') throw error}
    return inChild('look-tmp', undefined, async root => {
      const name = await mkdtemp('host-' + arg + '-')
      return {name, root, host:identity(await info(name))}
    })
  }
  if (action === 'sweep') await sweep()
  if (action === 'close' && HOST.test(arg)) {
    try {if (await same(arg, hostId)) await rmdir(arg)}
    catch (error) {if (!['ENOENT','ENOTEMPTY','ENOTDIR'].includes(error.code)) throw error}
  }
  return true
}

if (process.argv[1] === worker && process.argv[2] === '--look-temp') {
  process.stdout.write(JSON.stringify(await work(process.argv.slice(3))))
}
