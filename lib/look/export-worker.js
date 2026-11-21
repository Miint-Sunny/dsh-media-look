/** 独占导出文件的目录项。cwd 由内核固定，父目录改名后，相对路径仍在同一目录内。 */
import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, statSync, unlinkSync } from 'node:fs'
import { basename } from 'node:path'
import { O_NOFOLLOW_ANY } from './paths.js'

const [temp, target] = process.argv.slice(2)
let fd, identity, published = false
const changed = () => Object.assign(Error('导出目录或临时文件已改变'), {code:'denied'})

function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino }
function owns(name) {
  try { return sameFile(identity, lstatSync(name, {bigint:true})) }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
function finish(keep) {
  if (fd === undefined) return
  try {
    if (owns(temp)) unlinkSync(temp)
    if (!keep && published && owns(target)) unlinkSync(target)
  } finally { closeSync(fd); fd = undefined }
}
function reply(message, last = false) {
  if (!process.connected) return
  process.send(message, error => {
    if ((error || last) && process.connected) process.disconnect()
  })
}
function failure(error) { return {error:error.code ?? 'EIO', message:error.message} }

process.on('disconnect', () => finish(false))
try {
  if (![temp,target].every(name => name && basename(name) === name && name !== '.' && name !== '..') ||
      !sameFile(statSync('.', {bigint:true}), fstatSync(4, {bigint:true}))) throw changed()
  fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW_ANY, 0o600)
  identity = fstatSync(fd, {bigint:true})
  process.on('message', action => {
    const last = action !== 'publish'
    try {
      if (action === 'publish') {
        if (!owns(temp)) throw changed()
        linkSync(temp, target)
        published = true
        if (!owns(target) || !owns(temp)) throw changed()
        unlinkSync(temp)
      } else finish(action === 'commit')
      reply({}, last)
    } catch (error) { reply(failure(error), last) }
  })
  reply({dev:String(identity.dev), ino:String(identity.ino)})
} catch (error) { reply(failure(error), true) }
