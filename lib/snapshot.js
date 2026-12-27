/** 源文件的私有快照：macOS 上同一卷内克隆文件系统数据块，不能克隆时整份复制；整份复制的副本可以保留一段时间供后续查看使用。
 * 内容哈希按文件版本（dev、ino、大小、修改时间和变更时间）记在本进程里；调用方给了 store 时也存进去，插件重启后同一版本的文件仍不用整份读取。
 */
import { execFile } from 'node:child_process'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, open, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { Writable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { limiter } from './process.js'

const exec = promisify(execFile)
const REMEMBERED = 256
// 小于 2 MiB 的文件直接用 copyFile 更快；2 MiB 及以上在 macOS 上调 /bin/cp -c 走 APFS clonefile，避免物理整文件复制。
const APFS_CLONE_MIN_BYTES = 2 * 1024 * 1024
const remembered = new Map()
const versionKey = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
// 内容只随这几项变化；变更时间还会因扩展属性等元数据改变，只用于哈希记录的键。
const sameContent = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs

function remember(key, sha256) {
  remembered.delete(key)
  remembered.set(key, sha256)
  if (remembered.size > REMEMBERED) remembered.delete(remembered.keys().next().value)
}

// 复制时限按每秒至少 10 MB 放宽：慢速移动硬盘上几 GB 的文件，固定时限内复制不完。
const SLOWEST_BYTES_PER_MS = 10_000
// 每次读 1 MiB：默认的 64 KiB 要多花约四成处理器时间，几 GB 的视频差出几秒。
const HASH_CHUNK_BYTES = 1024 * 1024

async function hashStream(readable, signal) {
  const hash = createHash('sha256')
  await pipeline(readable, new Writable({ write(chunk, _encoding, done) { hash.update(chunk); done() } }), { signal })
  return hash.digest('hex')
}

const hashFile = (path, signal) => hashStream(createReadStream(path, { highWaterMark: HASH_CHUNK_BYTES }), signal)

/** 按文件版本读取或计算 SHA-256，与 snapshotSource 共用进程内缓存和持久化 store。 */
export async function fileVersionHash(path, { store, signal } = {}) {
  signal?.throwIfAborted()
  const handle = await open(path, constants.O_RDONLY)
  try {
    const before = await handle.stat({ bigint: true })
    const key = versionKey(before)
    let known = remembered.get(key)
    // 只有版本缓存可选，不能把源文件的错误或取消当作缓存未命中。
    if (known === undefined && store) {
      try { known = await store.get(key) } catch (error) { if (error.name === 'AbortError') throw error }
      signal?.throwIfAborted()
    }
    const sha256 = known ?? await hashStream(handle.createReadStream({ autoClose: false, highWaterMark: HASH_CHUNK_BYTES }), signal)
    if (!sameContent(before, await stat(path, { bigint: true }))) throw Error('源文件在读取期间发生变化')
    remember(key, sha256)
    if (known === undefined && store) {
      try { await store.set(key, sha256) } catch (error) { if (error.name === 'AbortError') throw error }
    }
    signal?.throwIfAborted()
    return sha256
  } finally {
    await handle.close()
  }
}

const deviceOf = async path => (await stat(dirname(path), { bigint: true })).dev

/** macOS APFS 块克隆：先确认目标不存在，再用 /bin/cp -c -P 克隆；失败时清理并返回 false，由调用方回退。 */
async function tryApfsClone(source, dest, signal) {
  let exists = false
  try {
    await lstat(dest)
    exists = true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (exists) throw Object.assign(Error('快照目标已存在'), { code: 'EEXIST' })
  try {
    await exec('/bin/cp', ['-c', '-P', '--', source, dest], { signal })
    return true
  } catch (error) {
    signal.throwIfAborted()
    await rm(dest, { force: true }).catch(() => {})
    return false
  }
}

async function streamCopy(handle, dest, size, signal) {
  const hash = createHash('sha256')
  const tap = new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk) } })
  const read = size > 0 ? handle.createReadStream({ autoClose: false, start: 0, end: size - 1, highWaterMark: HASH_CHUNK_BYTES }) : [Buffer.alloc(0)]
  await pipeline(read, tap, createWriteStream(dest, { flags: 'wx', mode: 0o600 }), { signal })
  return hash.digest('hex')
}

/** 把已打开、已核对路径的源文件做成私有快照。
 * @param {import('node:fs/promises').FileHandle} handle 源文件的已打开句柄。
 * @param {object} options source 源文件路径；dest 快照路径，所在目录为私有目录且该路径尚不存在；signal 取消信号；timeoutMs 为复制时限，另按文件大小放宽，系统复制返回后检查是否超时；head 可选，检查文件开头至多 4096 字节，不通过时抛错；changed 生成「复制期间源文件变化」的错误；store 可选，按文件版本跨进程保存哈希（get(version)、set(version, sha256)）。
 * @returns {Promise<{sha256:string,size:number}>} 快照内容的 SHA-256 和字节数。
 */
export async function snapshotSource(handle, { source, dest, signal, timeoutMs, head, changed, store }) {
  signal?.throwIfAborted()
  const before = await handle.stat({ bigint: true }), size = Number(before.size)
  if (head) {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0)
    head(buffer.subarray(0, bytesRead))
  }
  const deadline = AbortSignal.timeout(Math.ceil(timeoutMs + size / SLOWEST_BYTES_PER_MS))
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  let copied = false, sha256
  if (process.platform === 'darwin' && size >= APFS_CLONE_MIN_BYTES) {
    // cp -c 在其他卷上会整份复制，之后还要再读一遍才能算出哈希；从已打开的句柄边复制边计算只读一遍。
    if (before.dev === await deviceOf(dest)) copied = await tryApfsClone(source, dest, active)
    else sha256 = await streamCopy(handle, dest, size, active)
  }
  if (!copied && sha256 === undefined) {
    try {
      await copyFile(source, dest, constants.COPYFILE_EXCL)
      copied = true
    } catch (error) {
      active.throwIfAborted()
      if (error.code === 'EEXIST') throw error
      sha256 = await streamCopy(handle, dest, size, active)
    }
  }
  active.throwIfAborted()
  const [after, current, snapshot] = await Promise.all([handle.stat({ bigint: true }), lstat(source, { bigint: true }), lstat(dest, { bigint: true })])
  if (!sameContent(before, after) || !sameContent(before, current) || !snapshot.isFile() || snapshot.size !== before.size) throw changed()
  if (copied) await chmod(dest, 0o600)
  const key = versionKey(before)
  let known = remembered.get(key)
  if (known === undefined && sha256 === undefined && store) known = await store.get(key)
  sha256 ??= known ?? await hashFile(dest, signal)
  remember(key, sha256)
  if (store && known === undefined) await store.set(key, sha256)
  return { sha256, size }
}

// 修改时间距今不足 3 秒的文件可能还在写入，而有些文件系统的时间只精确到 2 秒，不能凭版本判断内容没有变化。
const SETTLED_MS = 3000

/** 不能克隆的大文件（多数是在其他卷上）每次查看都要整份复制。这里按文件版本保留副本，期间再次查看同一版本时直接使用。
 * 调用方每次都要先重新核对路径并打开源文件；文件变化后重新复制。
 * @param {{temp:Function,keepMs:number,maxBytes:number,platform?:string}} options temp 在私有临时目录中执行一项操作，完成后删除目录；keepMs 是最后一次使用后保留的时长，0 表示不保留；maxBytes 是空闲副本的总大小上限，超过时先删除最久未用的。
 * @returns {{acquire:(handle:import('node:fs/promises').FileHandle,options:object)=>Promise<{path:string,sha256:string,size:number,release:()=>void}>,close:()=>Promise<void>}}
 *   acquire 的参数和 snapshotSource 相同；不保留的文件照常复制到 dest。path 只能读取，用完必须调用 release。close 删除空闲副本，仍在使用的等用完再删除。
 */
export function createSourceCopies({ temp, keepMs, maxBytes, platform = process.platform }) {
  const kept = new Map()
  let closed = false

  /** 复制到单独的临时目录，调用 remove 后才删除。 */
  function makeCopy(handle, options) {
    const made = Promise.withResolvers(), unused = Promise.withResolvers()
    const removed = temp(async dir => {
      const path = join(dir, basename(options.dest))
      made.resolve({ path, ...await snapshotSource(handle, { ...options, dest: path }), remove() { unused.resolve(); return removed } })
      await unused.promise
    })
    removed.catch(made.reject)
    return made.promise
  }
  function drop(entry) {
    clearTimeout(entry.timer)
    kept.delete(entry.key)
    return entry.copy?.remove()
  }
  function rest(entry) {
    if (--entry.users) return
    if (closed || !entry.copy) { void drop(entry); return }
    kept.delete(entry.key); kept.set(entry.key, entry)
    entry.timer = setTimeout(() => void drop(entry), keepMs)
    entry.timer.unref()
    const idle = [...kept.values()].filter(item => !item.users)
    let total = idle.reduce((sum, item) => sum + item.copy.size, 0)
    for (const item of idle) {
      if (total <= maxBytes) break
      total -= item.copy.size
      void drop(item)
    }
  }

  return {
    async acquire(handle, options) {
      const info = await handle.stat({ bigint: true })
      // Windows 上没有清理异常退出后遗留的临时目录，保留几 GB 的副本可能一直占用磁盘。
      const plain = closed || !keepMs || platform === 'win32' || info.size < APFS_CLONE_MIN_BYTES || Date.now() - Number(info.mtimeMs) < SETTLED_MS ||
        platform === 'darwin' && info.dev === await deviceOf(options.dest)
      if (plain) return { path: options.dest, ...await snapshotSource(handle, options), release() {} }
      const key = versionKey(info) + '/' + basename(options.dest)
      const entry = kept.get(key) ?? { key, users: 0, turn: limiter(1) }
      kept.set(key, entry)
      entry.users++
      clearTimeout(entry.timer)
      try {
        await entry.turn(async () => { entry.copy ??= await makeCopy(handle, options) }, options.signal)
        const [opened, current] = await Promise.all([handle.stat({ bigint: true }), lstat(options.source, { bigint: true })])
        if (!sameContent(info, opened) || !sameContent(info, current)) throw options.changed()
      } catch (error) { rest(entry); throw error }
      const { path, sha256, size } = entry.copy
      return { path, sha256, size, release: () => rest(entry) }
    },
    async close() {
      closed = true
      await Promise.allSettled([...kept.values()].filter(entry => !entry.users).map(drop))
    },
  }
}
