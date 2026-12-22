/** 文档和网页共用的排他导出。 */
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { on } from 'node:events'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { LookError } from './errors.js'
import { O_NOFOLLOW_ANY } from './paths.js'

const worker = new URL('./export-worker.js', import.meta.url)
const changed = () => new LookError('denied', '保存目录或文件在写入期间发生了变化，请重新选择保存位置。')

function sameFile(stat, identity) {
  return String(stat.dev) === String(identity.dev) && String(stat.ino) === String(identity.ino)
}
async function checkPath(file, name) {
  const stat = await lstat(name, {bigint:true}).catch(error => {
    if (['ENOENT','ENOTDIR','ELOOP'].includes(error.code)) throw changed()
    throw error
  })
  if (!sameFile(stat, file.identity) || await realpath(file.parent) !== file.parent ||
      !sameFile(await lstat(file.parent, {bigint:true}), file.directory)) throw changed()
}

// 每个文件保留一个子进程，直到整组成功或回滚。子进程只收相对文件名及已打开的父目录 fd。
function startWriter(parent, path, temp, directory, fd) {
  const child = fork(worker, [basename(temp), basename(path)], {
    cwd:parent, execArgv:[], env:{ELECTRON_RUN_AS_NODE:'1'}, stdio:['ignore','ignore','ignore','ipc',fd],
  })
  const messages = on(child, 'message', {close:['disconnect','exit','close']})
  const closed = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve) })
  async function response() {
    const {value,done} = await messages.next()
    if (done) throw Error('导出写入进程提前退出')
    const [result] = value
    if (result.error === 'denied') throw changed()
    if (result.error) throw Object.assign(Error(result.message), {code:result.error})
    return result
  }
  async function request(action) {
    await new Promise((resolve,reject) => child.send(action, error => error ? reject(error) : resolve()))
    return response()
  }
  return {parent,path,temp,directory,child,closed,response,request}
}

/** 每个文件先写到已核实的目录，完整写入并再次获准后才公开目标名字；整组失败时只撤回本次文件。 */
export async function exclusiveFiles(files, guardWrite, signal) {
  const created = []
  let failure
  try {
    for (const [destination, bytes] of files) {
      signal?.throwIfAborted()
      const path = await guardWrite(destination), parent = dirname(path)
      if (await realpath(parent) !== parent) throw changed()
      const directory = await open(parent, constants.O_DIRECTORY | constants.O_RDONLY | O_NOFOLLOW_ANY)
      let file
      try {
        const temp = join(parent, '.media-look-' + randomUUID() + '.tmp')
        file = startWriter(parent, path, temp, await directory.stat({bigint:true}), directory.fd)
        created.push(file)
        file.identity = await file.response()
      } finally { await directory.close() }
      await checkPath(file, file.temp)
      const out = await open(file.temp, constants.O_WRONLY | O_NOFOLLOW_ANY)
      try {
        if (!sameFile(await out.stat({bigint:true}), file.identity)) throw changed()
        await out.writeFile(bytes, { signal })
      } finally { await out.close() }
      if (await guardWrite(destination) !== path) throw changed()
      await checkPath(file, file.temp)
      signal?.throwIfAborted()
      await file.request('publish')
    }
    for (const file of created) await checkPath(file, file.path)
    signal?.throwIfAborted()
  } catch (error) {
    failure = error.code === 'EEXIST'
      ? new LookError('not_file', '保存位置已有同名文件，未覆盖；改用其他文件名后重试。') : error
  } finally {
    const stopped = await Promise.allSettled(created.map(async file => {
      try {
        if (file.identity) await file.request(failure ? 'rollback' : 'commit')
      } finally {
        if (file.child.connected) file.child.disconnect()
        await file.closed
      }
    }))
    const failed = stopped.filter(result => result.status === 'rejected')
    if (failed.length) throw new AggregateError([...(failure ? [failure] : []), ...failed.map(result => result.reason)],
      '导出写入进程异常结束，部分文件可能未清理。')
  }
  if (failure) throw failure
}
