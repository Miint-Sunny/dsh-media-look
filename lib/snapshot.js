/** 源文件的私有快照：macOS 上优先克隆文件系统数据块，不能克隆时由系统复制。
 * 内容哈希按文件版本（dev、ino、大小、修改时间和变更时间）记在本进程里；调用方给了 store 时也存进去，插件重启后同一版本的文件仍不用整份读取。
 */
import { execFile } from 'node:child_process'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, open, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { Writable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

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

async function hashStream(readable, signal) {
  const hash = createHash('sha256')
  await pipeline(readable, new Writable({ write(chunk, _encoding, done) { hash.update(chunk); done() } }), { signal })
  return hash.digest('hex')
}

const hashFile = (path, signal) => hashStream(createReadStream(path), signal)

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
    const sha256 = known ?? await hashStream(handle.createReadStream({ autoClose: false }), signal)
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

/** macOS APFS 块克隆：先确认目标不存在，再用 /bin/cp -c -P 克隆；跨卷或不支持克隆时清理并返回 false 由调用方回退。 */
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
  const read = size > 0 ? handle.createReadStream({ autoClose: false, start: 0, end: size - 1 }) : [Buffer.alloc(0)]
  await pipeline(read, tap, createWriteStream(dest, { flags: 'wx', mode: 0o600 }), { signal })
  return hash.digest('hex')
}

/** 把已打开、已核对路径的源文件做成私有快照。
 * @param {import('node:fs/promises').FileHandle} handle 源文件的已打开句柄。
 * @param {object} options source 源文件路径；dest 快照路径，所在目录为私有目录且该路径尚不存在；signal 取消信号；timeoutMs 为复制时限，系统复制返回后检查是否超时；head 可选，检查文件开头至多 4096 字节，不通过时抛错；changed 生成「复制期间源文件变化」的错误；store 可选，按文件版本跨进程保存哈希（get(version)、set(version, sha256)）。
 * @returns {Promise<{sha256:string,size:number}>} 快照内容的 SHA-256 和字节数。
 */
export async function snapshotSource(handle, { source, dest, signal, timeoutMs, head, changed, store }) {
  signal?.throwIfAborted()
  const before = await handle.stat({ bigint: true }), size = Number(before.size)
  if (head) {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0)
    head(buffer.subarray(0, bytesRead))
  }
  const deadline = AbortSignal.timeout(Math.ceil(timeoutMs))
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  let copied = false, sha256
  if (process.platform === 'darwin' && size >= APFS_CLONE_MIN_BYTES) {
    copied = await tryApfsClone(source, dest, active)
  }
  if (!copied) {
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
