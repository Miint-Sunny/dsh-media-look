/** 已验证的文本文件直接从描述符读取。完整文件按内容复用，未读到末尾的文件按其版本隔离。 */
import { createHash } from 'node:crypto'
import { cacheKey } from '../../cache.js'
import { LookError } from '../errors.js'
import { readDocSource } from './source.js'
import { readText, textByteLimit } from './text.js'

async function prefix(handle,length,signal) {
  const bytes=Buffer.allocUnsafe(length)
  for(let offset=0;offset<length;) {
    signal?.throwIfAborted()
    const {bytesRead}=await handle.read(bytes,offset,Math.min(1024*1024,length-offset),offset)
    if(!bytesRead) throw new LookError('denied','文本在读取期间变短，请重新读取。')
    offset+=bytesRead
  }
  return bytes
}

/** 文件身份只用于跳过重复读取。解码方式、格式及分段规格都参与正文缓存键。 */
export function createTextReader({config,cache}) {
  const identities=new Map(),publishing=new Map()
  let last
  function get(key) {
    if(cache) return cache.get(key)
    if(last?.key===key) return last.doc
  }
  async function store(key,doc) {
    if(cache) {
      try {await cache.put(key,doc)} catch { /* 写不进缓存时仍返回本次正文。 */ }
    } else last={key,doc}
    return doc
  }
  async function decodeOnce(key,bytes,options) {
    if(publishing.has(key)) return publishing.get(key)
    const write=store(key,readText(bytes,options))
    publishing.set(key,write)
    try {return await write} finally {publishing.delete(key)}
  }
  return async function openText(file,ext,signal) {
    const {maxUnzippedMB,textChunkChars,encodingMinScore}=config.doc
    const settings={doc:{maxUnzippedMB,textChunkChars,encodingMinScore}}
    const limit=textByteLimit(settings)
    const keyFor=identity=>cacheKey(identity,'text-document-v1',{ext,...settings.doc})
    const source=await readDocSource(file,{maxBytes:config.maxInputGB*1e9,signal},async(handle,info)=>{
      const size=Number(info.size),length=Math.min(size,limit)
      const version=JSON.stringify([file.realPath,...[info.dev,info.ino,info.mtimeNs,info.ctimeNs,info.size].map(String),length])
      const known=identities.get(version)
      if(known) {
        const key=keyFor(known),doc=await get(key)
        if(doc) return {doc,key}
      }
      return {bytes:await prefix(handle,length,signal),version,size}
    })
    if(source.doc) return source
    const {bytes,version,size}=source
    const hash=createHash('sha256').update(bytes).digest('hex')
    const identity=bytes.length===size ? hash : cacheKey(hash,'partial-text',{version})
    const key=keyFor(identity)
    const doc=await get(key) ?? await decodeOnce(key,bytes,{config:settings,ext,sourceBytes:size})
    signal?.throwIfAborted()
    identities.set(version,identity)
    if(identities.size>128) identities.delete(identities.keys().next().value)
    return {doc,key}
  }
}
