/** 打开检查过的普通文件。仅交给子进程的文档需要私有副本。 */
import { constants } from 'node:fs'
import { lstat,mkdir,mkdtemp,open,realpath,rm } from 'node:fs/promises'
import { join,extname } from 'node:path'
import { LookError } from '../errors.js'
import { snapshotSource } from '../../snapshot.js'
import { fileVersion, O_NOFOLLOW_ANY } from '../paths.js'

const denied=()=>new LookError('denied','文档是符号链接或硬链接，或在读取期间发生变化。请另存一份独立副本后重试。')
const tooLarge=()=>new LookError('too_large','文档超过本机输入大小上限（配置项 maxInputGB）。')

/** 只把核对过路径、链接数、文件身份和修改时间的读取结果交给调用方。 */
export async function readDocSource(file,{maxBytes,signal},read) {
  const path=file.realPath
  signal?.throwIfAborted()
  if(await realpath(path)!==path) throw denied()
  const before=await lstat(path,{bigint:true})
  if(!before.isFile()||before.nlink!==1n) throw denied()
  if(before.size>maxBytes) throw tooLarge()
  const same=s=>s.isFile()&&s.nlink===1n&&s.dev===before.dev&&s.ino===before.ino&&
    s.size===before.size&&s.mtimeNs===before.mtimeNs&&s.ctimeNs===before.ctimeNs
  let handle
  try { handle=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|O_NOFOLLOW_ANY) }
  catch(error){ if(error.code==='ELOOP') throw denied();throw error }
  try {
    const info=await handle.stat()
    if((file.size!==undefined && file.size!==info.size) || (file.mtimeMs!==undefined && file.mtimeMs!==info.mtimeMs) ||
      (file.version!==undefined && file.version!==fileVersion(info)) || !same(await handle.stat({bigint:true})) || await realpath(path)!==path) throw denied()
    const result=await read(handle,before)
    signal?.throwIfAborted()
    if(!same(await handle.stat({bigint:true})) || !same(await lstat(path,{bigint:true})) || await realpath(path)!==path) throw denied()
    return result
  } finally {await handle.close()}
}

/** 把文档做成私有快照后交给 work，结束时删除快照目录。
 * @param {object} file 已通过路径检查的文件。
 * @param {object} options tmpDir 快照的上级目录；maxBytes 大小上限；signal 取消信号；timeoutMs 为复制时限；store 可选，跨进程保存内容哈希（io.sourceHashes）；copies 可选，保留不能克隆的大文件的副本（io.sourceCopies）。
 * @param {Function} work 接收快照：realPath 指向副本，originalPath 为原路径，identity 为内容的 SHA-256。
 * @returns {Promise<unknown>} work 的结果。
 */
export async function withDocSource(file,{tmpDir,maxBytes,signal,timeoutMs,store,copies},work) {
  let dir,copy
  try {
    const snapshot=await readDocSource(file,{maxBytes,signal},async handle=>{
      await mkdir(tmpDir,{recursive:true,mode:0o700})
      dir=await mkdtemp(join(tmpDir,'document-'))
      const localPath=join(dir,'input'+extname(file.realPath).toLowerCase())
      const options={source:file.realPath,dest:localPath,signal,timeoutMs,changed:denied,store}
      copy=copies ? await copies.acquire(handle,options) : {path:localPath,...await snapshotSource(handle,options)}
      return {...file,originalPath:file.realPath,realPath:copy.path,identity:copy.sha256,tmpDir:dir}
    })
    return await work(snapshot)
  } finally {
    copy?.release?.()
    if(dir) await rm(dir,{recursive:true,force:true})
  }
}
