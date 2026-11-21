/** 缓存清理只处理已核验目录中的单层条目：删除每个文件前重新核对它的身份，新增、变化、换成链接或多出硬链接的条目保留。
 * 在本进程内删除，不另起进程：缓存目录只有本用户可写，能在核对和删除之间替换目录的只有本用户自己的进程。
 */
import * as fs from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const absent = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)
async function lstatOrNull(path) {
  try { return await fs.lstat(path) } catch (error) { if (absent(error)) return null; throw error }
}

/** 保存删除前需要复核的文件属性。 */
export const ownedIdentity = stat => Object.fromEntries(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'nlink'].map(key => [key, stat[key]]))
/** 目录条目增减不改变目录身份。 */
export const sameOwnedDirectory = (actual, expected) => actual.dev === expected.dev && actual.ino === expected.ino
/** 同 inode 的内容修改或新增硬链接也使文件快照失效。 */
export const sameOwnedFile = (actual, expected) => Object.keys(ownedIdentity(actual)).every(key => actual[key] === expected[key])
/** 清理请求中的名称必须是单层条目。 */
export const ownedName = name => typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[\\/\0]/.test(name)

async function directoryStat(path, expected, parentIdentity) {
  try {
    if (await fs.realpath(path) !== resolve(path)) return null
    const stat = await fs.lstat(path)
    if (!stat.isDirectory() || expected && !sameOwnedDirectory(stat, expected)) return null
    if (parentIdentity && !sameOwnedDirectory(await fs.lstat(dirname(path)), parentIdentity)) return null
    return stat
  } catch (error) { if (absent(error)) return null; throw error }
}

/** 读取普通文件与子目录的身份快照；路径含符号链接、对象已替换或消失时返回 null。
 * @param {string} path 已配置的自有目录。
 * @param {object} options 可选的目录 identity 与已固定父目录 parentIdentity。
 * @returns {Promise<object|null>} directory、files、directories、otherEntries、bytes 和 modifiedAt。
 */
export async function snapshotOwnedDirectory(path, { identity, parentIdentity } = {}) {
  const directory = await directoryStat(path, identity, parentIdentity)
  if (!directory) return null
  try {
    const files = [], directories = []; let otherEntries = false
    for (const name of await fs.readdir(path)) {
      const stat = await fs.lstat(join(path, name)), item = { name, ...ownedIdentity(stat) }
      if (stat.isFile()) files.push(item)
      else { otherEntries = true; if (stat.isDirectory()) directories.push(item) }
    }
    if (!await directoryStat(path, directory, parentIdentity)) return null
    return { directory: ownedIdentity(directory), files, directories, otherEntries, bytes: files.reduce((n, file) => n + file.size, 0), modifiedAt: files.reduce((time, file) => Math.max(time, file.mtimeMs), 0) }
  } catch (error) { if (absent(error)) return null; throw error }
}

async function unchangedFile(path, item) {
  if (!ownedName(item.name)) return false
  const current = await lstatOrNull(join(path, item.name))
  return !!current?.isFile() && sameOwnedFile(current, item)
}

/** 在核对过的目录中删除仍匹配快照的条目；complete 时目录里必须恰好是快照中的文件，否则一个都不删。 */
async function removeEntries(path, job) {
  const result = { removed: [], bytes: 0 }
  if (!await directoryStat(path, job.directory, job.parentIdentity)) return result
  if (job.complete) {
    let names
    try { names = await fs.readdir(path) } catch (error) { if (absent(error)) return result; throw error }
    const expected = new Set(job.files.map(file => file.name))
    if (names.length !== job.files.length || names.some(name => !expected.has(name))) return result
    for (const file of job.files) if (!await unchangedFile(path, file)) return result
  }
  for (const file of job.files ?? []) {
    if (!await unchangedFile(path, file)) continue
    try { await fs.unlink(join(path, file.name)) }
    catch (error) { if (absent(error)) continue; throw error }
    result.removed.push(file.name); result.bytes += file.size
  }
  for (const directory of job.directories ?? []) {
    if (!ownedName(directory.name)) continue
    const current = await lstatOrNull(join(path, directory.name))
    if (!current?.isDirectory() || !sameOwnedDirectory(current, directory)) continue
    try { await fs.rmdir(join(path, directory.name)) }
    catch (error) { if (absent(error) || error.code === 'ENOTEMPTY') continue; throw error }
    result.removed.push(directory.name)
  }
  return result
}

/** 删除仍匹配快照的普通文件；新增、变化或链接条目保留。
 * @param {string} path 自有目录路径。
 * @param {object} directory 目录身份。
 * @param {object[]} files 待删除文件快照。
 * @param {object} options 可选 parentIdentity：已固定的父目录身份。
 * @returns {Promise<{removed:string[],bytes:number}>} 实际删除名称与字节数。
 */
export function removeOwnedFiles(path, directory, files, options = {}) {
  return removeEntries(path, { directory, parentIdentity: options.parentIdentity, files })
}

/** 删除仍匹配完整快照的平铺目录；存在未知、变化或新增条目时保留。
 * @param {string} path 自有目录路径。
 * @param {object} snapshot snapshotOwnedDirectory 的结果。
 * @param {object} options 可选 parentIdentity：已固定的父目录身份。
 * @returns {Promise<{removed:boolean,bytes:number}>} 目录是否已删除及实际回收字节数。
 */
export async function removeOwnedDirectory(path, snapshot, options = {}) {
  if (!snapshot || snapshot.otherEntries) return { removed: false, bytes: 0 }
  const parent = await directoryStat(dirname(path), options.parentIdentity)
  if (!parent) return { removed: false, bytes: 0 }
  const files = await removeEntries(path, { directory: snapshot.directory, parentIdentity: ownedIdentity(parent), files: snapshot.files, complete: true })
  if (files.removed.length !== snapshot.files.length) return { removed: false, bytes: files.bytes }
  const result = await removeEntries(dirname(path), { directory: ownedIdentity(parent), directories: [{ name: basename(path), ...snapshot.directory }] })
  return { removed: result.removed.length === 1, bytes: files.bytes }
}

/** 删除 dir 下名称匹配 name、最近修改早于 ttlMs 的平铺子目录（截图、解压出的条目）；名称不匹配、含子目录或链接、仍在使用的保留。
 * @param {string} dir 自有目录。
 * @param {{name:RegExp,ttlMs:number,now:()=>number}} options 子目录名称规则、保留时长和时钟。
 * @returns {Promise<void>}
 */
export async function pruneExpiredGroups(dir, { name, ttlMs, now }) {
  const root = await snapshotOwnedDirectory(dir)
  if (!root) return
  for (const entry of root.directories) {
    if (!name.test(entry.name) || now() - entry.mtimeMs < ttlMs) continue
    const target = join(dir, entry.name)
    const snapshot = await snapshotOwnedDirectory(target, { identity: entry, parentIdentity: root.directory })
    if (!snapshot || now() - Math.max(snapshot.directory.mtimeMs, snapshot.modifiedAt) < ttlMs) continue
    await removeOwnedDirectory(target, snapshot, { parentIdentity: root.directory })
  }
}
