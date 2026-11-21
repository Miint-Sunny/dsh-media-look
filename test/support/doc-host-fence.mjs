/** Preload for the isolated online-profile attachment smoke. Counts and blocks external calls. */
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

if(process.env.MEDIA_LOOK_DOC_VISUAL_SMOKE==='1') {
  const counts={network:0,ocrWorkers:0}
  globalThis[Symbol.for('media-look.doc-smoke-counters')]=counts
  globalThis.fetch=async()=>{counts.network++;throw Error('验收禁止发起网络请求')}
  const spawn=childProcess.spawn
  childProcess.spawn=function(command,args,...options) {
    if(Array.isArray(args) && args.some(arg=>typeof arg==='string' && /(?:paddle|layout)_worker\.py$/.test(arg))) {
      counts.ocrWorkers++;throw Error('普通页图验收禁止启动识别进程')
    }
    return spawn.call(this,command,args,...options)
  }
  syncBuiltinESMExports()
}
