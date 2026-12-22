/** 按 ZIP 中央目录索引 store/deflate 文档部件，解压内容只保存在内存里。 */
import { open } from 'node:fs/promises'
import { posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw, crc32 } from 'node:zlib'
import { LookError } from '../errors.js'
import { checkZipName, invalidZip, readAt, readZipDirectory, zipReferenceLookup, zipTooLarge } from './zip-directory.js'

const defaults={maxZipEntries:10000,maxUnzippedMB:512,maxXmlMB:16}

/** 解析一个包内关系，允许 OOXML 包根相对引用。 */
export function resolveZipTarget(sourceEntry,target) {
  if(typeof target!=='string' || /^(?:[\w+.-]+:|\/\/)|[\\\x00-\x1f]/.test(target)) throw invalidZip('文档含有外部或不安全的资源路径')
  let decoded
  try { decoded=decodeURIComponent(target) } catch { throw invalidZip('文档资源地址编码无效') }
  if(/^(?:[\w+.-]+:|\/\/)|[\\\x00-\x1f]/.test(decoded)) throw invalidZip('文档资源地址不安全')
  const path=decoded.startsWith('/')?decoded.slice(1):posix.join(posix.dirname(sourceEntry),decoded)
  return checkZipName(posix.normalize(path))
}
async function withFile(source,signal,action,timeoutMs=120000) {
  const deadline=AbortSignal.timeout(timeoutMs), active=signal ? AbortSignal.any([signal,deadline]) : deadline
  active.throwIfAborted()
  const borrowed=typeof source?.read==='function' && typeof source?.stat==='function'
  const file=borrowed?source:await open(source,'r')
  try {
    const result=await action(file,active)
    active.throwIfAborted()
    return result
  } finally { if(!borrowed) await file.close() }
}
async function identity(file) {
  const {dev,ino,size,mtimeNs,ctimeNs}=await file.stat({bigint:true})
  return [dev,ino,size,mtimeNs,ctimeNs].join('/')
}
function list(entries) {
  return entries.map(({name,size,compressed,crc})=>({name,size,compressed,crc}))
}
function readable(entry,maxBytes) {
  if (!entry || entry.name.endsWith('/')) throw invalidZip('压缩包内没有这个文件')
  if (entry.size>maxBytes) throw zipTooLarge()
  return entry
}
async function* compressedBytes(file,entry,signal) {
  for (let n=0; n<entry.compressed;) {
    signal.throwIfAborted()
    const chunk=await readAt(file,Math.min(65536,entry.compressed-n),entry.start+n)
    n+=chunk.length
    yield chunk
  }
}
async function extract(file,entry,signal,keep) {
  let output, size=0, crc=0
  async function consume(stream) {
    for await (const chunk of stream) {
      signal.throwIfAborted()
      size+=chunk.length
      if (size>entry.size) throw zipTooLarge()
      crc=crc32(chunk,crc)
      if (keep) {
        if (!output && chunk.length===entry.size) output=chunk
        else {
          output ??= Buffer.allocUnsafe(entry.size)
          chunk.copy(output,size-chunk.length)
        }
      }
    }
  }
  const source=compressedBytes(file,entry,signal)
  if (entry.method===8) {
    const inflater=createInflateRaw()
    try { await pipeline(source,inflater,consume,{signal}) }
    catch (error) {
      signal.throwIfAborted()
      if (error.code?.startsWith('Z_')) throw invalidZip('ZIP 条目的 deflate 数据损坏')
      throw error
    }
    if (inflater.bytesWritten!==entry.compressed) throw invalidZip('ZIP 条目压缩长度不符')
  } else await consume(source)
  if (size!==entry.size || crc!==entry.crc) throw invalidZip('ZIP 条目解压长度或 CRC 校验不符')
  if (keep) return output ?? Buffer.alloc(0)
}
/** 从路径或调用方持有的句柄读取条目清单，先检查目录和本地记录的文件名、大小、标志与范围。 */
export async function listZip(path,{limits,signal}={}) {
  return withFile(path,signal,async(file,active)=>list(await readZipDirectory(file,{...defaults,...limits},active)))
}
/** 转换器可能读取任意部件；逐条校验真实解压长度和 CRC，不保留解压内容。 */
export async function verifyZip(path,{limits,signal,timeoutMs}={}) {
  return withFile(path,signal,async(file,active)=>{
    const entries=await readZipDirectory(file,{...defaults,...limits},active)
    for (const entry of entries) {
      active.throwIfAborted()
      await extract(file,entry,active,false)
    }
  },timeoutMs)
}
/** 从路径或调用方持有的句柄读取指定条目，文件名按字面值匹配。 */
export async function readZipEntry(path,name,{maxBytes,limits,signal}={}) {
  const budget={...defaults,...limits}
  return withFile(path,signal,async(file,active)=>{
    const entries=await readZipDirectory(file,budget,active)
    const lookup=zipReferenceLookup(entries)
    const entry=readable(lookup(name),maxBytes ?? budget.maxUnzippedMB*1e6)
    return extract(file,entry,active,true)
  })
}
/** 本次读取共用 ZIP 索引、XML 解析结果和累计解压预算。单个 XML 另受 maxXmlMB 限制。 */
export async function openZip(path,{limits,signal}={}) {
  const budget={...defaults,...limits}
  const {snapshot,entries}=await withFile(path,signal,async(file,active)=>({
    snapshot:await identity(file), entries:await readZipDirectory(file,budget,active)
  }))
  const lookup=zipReferenceLookup(entries), parsed=new Map()
  let remaining=budget.maxUnzippedMB*1e6
  async function read(entry) {
    signal?.throwIfAborted()
    readable(entry,remaining)
    remaining-=entry.size
    try {
      return await withFile(path,signal,async(file,active)=>{
        if (await identity(file)!==snapshot) throw invalidZip('ZIP 文件在读取期间已更改')
        return extract(file,entry,active,true)
      })
    } catch (error) { remaining+=entry.size; throw error }
  }
  async function parse(entry,name) {
    if (entry.size>budget.maxXmlMB*1e6) throw new LookError('too_large','文档中的 '+name+' 大小为 '+(entry.size/1e6).toFixed(1)+' MB，超过 doc.maxXmlMB（'+budget.maxXmlMB+' MB）')
    const bytes=await read(entry)
    const encoding=bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':'utf-8'
    const text=new TextDecoder(encoding,{fatal:true}).decode(bytes)
    // 只带外部标识的 DOCTYPE（XHTML、NCX、EPUB3 的 <!DOCTYPE html>）照常解析，linkedom 不取外部 DTD、不展开实体；带内部子集或实体声明的拒绝。
    if(/<!\s*ENTITY\b/i.test(text) || /<!\s*DOCTYPE\b[^>\[]*\[/i.test(text)) throw invalidZip('文档 XML 含有不支持的实体或 DTD 声明')
    const { DOMParser } = await import('linkedom')
    return new DOMParser().parseFromString(text,'text/xml')
  }
  return {
    entries:list(entries),
    has:name=>Boolean(lookup(name)),
    async read(name) {signal?.throwIfAborted();return read(lookup(name))},
    async xml(name) {
      signal?.throwIfAborted()
      const entry=readable(lookup(name),Infinity)
      if(!parsed.has(entry)) parsed.set(entry,parse(entry,name).catch(error=>{parsed.delete(entry);throw error}))
      return parsed.get(entry)
    },
  }
}
