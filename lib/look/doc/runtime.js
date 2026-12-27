/** DSH 和 MCP 共用同一份文档快照、识别器与取消生命周期。 */
import { createDocs, isTextFile } from './index.js'
import { withDocSource } from './source.js'
import { createOcrRuntime } from '../ocr/runtime.js'
import { LookError } from '../errors.js'

export function createDocumentRuntime(options) {
  const {config,tmpDir} = options
  const ocr=createOcrRuntime(options)
  const docs=createDocs({...options,ocr})
  const lifetime=new AbortController(), jobs=new Set()
  let closing
  function invoke(method,file,parameters,args,scope={}) {
    if (lifetime.signal.aborted) return Promise.reject(new LookError('unsupported','文档服务已关闭'))
    const signal=scope.signal ? AbortSignal.any([scope.signal,lifetime.signal]) : lifetime.signal
    const work=source=>docs[method](source,...parameters,args,{...scope,signal})
    const task=(method==='look' && args.dryRun) || isTextFile(file)
      ? work(file)
      : withDocSource(file,{tmpDir,maxBytes:config.maxInputGB*1e9,signal,timeoutMs:config.process.timeoutSeconds*1000,store:options.io?.sourceHashes,copies:options.io?.sourceCopies},work)
    jobs.add(task)
    task.then(()=>jobs.delete(task),()=>jobs.delete(task))
    return task
  }
  return {
    look:(file,args,scope)=>invoke('look',file,[],args,scope),
    zoom:(file,at,args,scope)=>invoke('zoom',file,[at],args,scope),
    find:(file,query,args,scope)=>invoke('find',file,[query],args,scope),
    imageFind:(file,query,args,scope)=>invoke('imageFind',file,[query],args,scope),
    fetch:(file,args,scope)=>invoke('fetch',file,[],args,scope),
    ocrStatus:()=>ocr.status(),
    close() {
      if(!closing) {
        lifetime.abort(new LookError('unsupported','文档服务已关闭'))
        closing=Promise.allSettled([ocr.close(),...jobs])
      }
      return closing
    },
  }
}
