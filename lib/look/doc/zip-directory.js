/** ZIP32 的中央目录、本地头和数据描述符。所有偏移都相对于文件开头。 */
import { isUtf8 } from 'node:buffer'
import { crc32 } from 'node:zlib'
import { LookError } from '../errors.js'

export const invalidZip = message => new LookError('unsupported',message)
export const zipTooLarge = () => new LookError('too_large','压缩包的条目数或解压大小超过上限（配置项 doc.maxZipEntries、doc.maxUnzippedMB）')
const encrypted = () => new LookError('encrypted','压缩文档需要密码，请提供未加密的副本')
const invalidRecord = () => invalidZip('ZIP 条目与中央目录记录不符')
const endSignature = Buffer.from('504b0506','hex')
const compoundSignature = Buffer.from('d0cf11e0a1b11ae1','hex')
// ZIP 的旧 DOS 名使用 CP437。TextDecoder 不提供此代码页。
const cp437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'

export function checkZipName(name) {
  if (!name || name.charCodeAt(0)===0xfeff || /[\\\x00-\x1f\x7f]/.test(name) || /^(?:[-/]|[A-Za-z]:)/.test(name) ||
    name.replace(/\/$/,'').split('/').some(part => !part || part==='.' || part==='..'))
    throw invalidZip('压缩包条目名不安全')
  return name
}
function utf8Name(bytes) {
  if (!isUtf8(bytes)) throw invalidZip('ZIP 条目名不是有效的 UTF-8')
  return bytes.toString('utf8')
}
function headerName(raw,flags,creator) {
  if (flags & 0x800) return checkZipName(utf8Name(raw))
  // 部分 Unix 打包器直接以当前语言写 UTF-8，没有设置通用标志位。
  if ((creator===3 || creator===19) && isUtf8(raw)) return checkZipName(raw.toString('utf8'))
  return checkZipName(raw.toString('latin1').replace(/[\x80-\xff]/g,char => cp437[char.charCodeAt(0)-128]))
}
const windowsDecoders=['utf-8','gbk','big5','shift_jis','euc-kr','windows-1252'].map(
  name=>new TextDecoder(name,{fatal:true,ignoreBOM:true})
)
function* legacyNames(raw) {
  for(const decoder of windowsDecoders) {
    let name
    try {name=decoder.decode(raw)} catch {continue} // 这串字节不是此代码页的有效名称。
    yield name
  }
}

/** 只在文档给出的引用没有标准名称时使用。索引保留候选条目，不保存多份长路径；CRC 只做初筛，最终逐字比较。 */
export function zipReferenceLookup(entries) {
  const exact=new Map(entries.map(entry=>[entry.name,entry]))
  let candidates
  return name=>{
    checkZipName(name)
    const direct=exact.get(name)
    if(direct || !/[^\x00-\x7f]/.test(name)) return direct
    if(!candidates) {
      candidates=new Map()
      for(const entry of entries) {
        if(!entry.legacyName) continue
        const keys=new Set()
        for(const alias of legacyNames(entry.legacyName)) keys.add(crc32(alias))
        for(const key of keys) {
          if(!candidates.has(key)) candidates.set(key,[])
          candidates.get(key).push(entry)
        }
      }
    }
    let matched
    for(const entry of candidates.get(crc32(name))??[]) {
      for(const alias of legacyNames(entry.legacyName)) {
        if(alias!==name) continue
        if(matched) throw invalidZip('多个旧编码 ZIP 条目都匹配文档引用「'+name+'」，无法确定使用哪一项')
        matched=entry
        break
      }
    }
    return matched
  }
}

function unicodePath(raw,extra) {
  let name, checksum
  for (let pos=0; pos<extra.length;) {
    if (pos+4>extra.length) throw invalidRecord()
    const id=extra.readUInt16LE(pos), length=extra.readUInt16LE(pos+2)
    pos+=4
    if (pos+length>extra.length || id===0x0001) throw invalidZip('ZIP64 或额外字段的长度不受支持')
    if (id===0x7075) {
      if (!length || (extra[pos]===1 && length<5)) throw invalidRecord()
      checksum ??= crc32(raw)
      if (extra[pos]===1 && extra.readUInt32LE(pos+1)===checksum) {
        if (name!==undefined) throw invalidZip('ZIP 含有重复的 Unicode 路径')
        name=checkZipName(utf8Name(extra.subarray(pos+5,pos+length)))
      }
    }
    pos+=length
  }
  return name
}
function checkMethod(flags,method) {
  if (flags & 0x2041 || method===99) throw encrypted()
  if ((method!==0 && method!==8) || (flags & ~0x080e)) throw invalidZip('ZIP 使用了不支持的压缩方式或标志')
}
export async function readAt(file,length,position) {
  const data=Buffer.allocUnsafe(length)
  for (let n=0; n<length;) {
    const {bytesRead}=await file.read(data,n,length-n,position+n)
    if (!bytesRead) throw invalidZip('ZIP 文件不完整')
    n+=bytesRead
  }
  return data
}
/** 按块读取并保留最近的一块。目录和小条目的本地头首尾相连，不必每个条目读四五次文件。
 * 接着往后读时才读整块；跳着读时只取附近 4 KB，条目较大或顺序打乱的压缩包不会多读数据。
 * 位置和长度由调用方逐项核对，超出文件末尾时照常报错。 */
function blockReader(file,size) {
  let start=0, data=Buffer.alloc(0)
  return async (length,position)=>{
    const end=start+data.length
    if (position<start || position+length>end) {
      const block=position>=start && position-end<16384 ? 65536 : 4096
      data=await readAt(file,Math.max(length,Math.min(block,size-position)),position)
      start=position
    }
    return data.subarray(position-start,position-start+length)
  }
}
async function directoryInfo(file) {
  const {size}=await file.stat(), tailLength=Math.min(size,65557)
  const tail=await readAt(file,tailLength,size-tailLength)
  let end=tail.lastIndexOf(endSignature)
  while (end>=0 && (end+22>tail.length || end+22+tail.readUInt16LE(end+20)!==tail.length))
    end=end===0 ? -1 : tail.lastIndexOf(endSignature,end-1)
  if (end<0) {
    if (size>=8 && (await readAt(file,8,0)).equals(compoundSignature)) throw new LookError('encrypted','Office 文档可能受密码保护，请提供未加密的副本')
    throw invalidZip('文件不是可读取的 ZIP 文档')
  }
  const count=tail.readUInt16LE(end+10), start=tail.readUInt32LE(end+16), length=tail.readUInt32LE(end+12)
  const stop=size-tailLength+end
  if (tail.readUInt32LE(end+4)!==0 || tail.readUInt16LE(end+8)!==count ||
      start===0xffffffff || length===0xffffffff || start+length!==stop)
    throw invalidZip('ZIP 目录已损坏，或使用了不支持的分卷、ZIP64 格式')
  return {count,start,stop,size}
}
async function descriptorEnd(read,offset,limit,entry) {
  const data=await read(Math.min(16,limit-offset),offset)
  const matches=pos => data.length>=pos+12 && data.readUInt32LE(pos)===entry.crc &&
    data.readUInt32LE(pos+4)===entry.compressed && data.readUInt32LE(pos+8)===entry.size
  if (matches(0)) return offset+12
  if (data.length===16 && data.readUInt32LE(0)===0x08074b50 && matches(4)) return offset+16
  throw invalidRecord()
}
async function localRecord(read,entry,raw,flags,offset,limit) {
  if (offset+30>limit) throw invalidRecord()
  const h=await read(30,offset), localFlags=h.readUInt16LE(6), method=h.readUInt16LE(8)
  if (h.readUInt32LE(0)!==0x04034b50) throw invalidRecord()
  checkMethod(localFlags,method)
  if (localFlags!==flags || entry.method!==method || h.readUInt16LE(26)!==raw.length) throw invalidRecord()
  const descriptor=!!(flags & 8)
  const localSize=h.readUInt32LE(22)
  if (localSize===0xffffffff || h.readUInt32LE(18)===0xffffffff) throw invalidZip('不支持 ZIP64 条目')
  if (localSize>entry.size) throw zipTooLarge()
  for (const [local,central] of [[localSize,entry.size],[h.readUInt32LE(18),entry.compressed],[h.readUInt32LE(14),entry.crc]]) {
    if (local!==central && !(descriptor && local===0)) throw invalidRecord()
  }
  const length=raw.length+h.readUInt16LE(28), start=offset+30+length, dataEnd=start+entry.compressed
  if (dataEnd>limit) throw invalidRecord()
  const fields=await read(length,offset+30)
  if (!raw.equals(fields.subarray(0,raw.length))) throw invalidRecord()
  const unicode=unicodePath(raw,fields.subarray(raw.length))
  const end=descriptor ? await descriptorEnd(read,dataEnd,limit,entry) : dataEnd
  return {start,end,unicode}
}

export async function readZipDirectory(file,limits,signal) {
  const {count,start,stop,size:fileSize}=await directoryInfo(file)
  if (count>limits.maxZipEntries) throw zipTooLarge()
  const readCentral=blockReader(file,fileSize), readLocal=blockReader(file,fileSize)
  const entries=[], names=new Set(), ranges=[]
  let pos=start, total=0
  for (let i=0; i<count; i++) {
    signal.throwIfAborted()
    if (pos+46>stop) throw invalidRecord()
    const h=await readCentral(46,pos)
    if (h.readUInt32LE(0)!==0x02014b50) throw invalidZip('ZIP 中央目录签名不正确')
    const flags=h.readUInt16LE(8), method=h.readUInt16LE(10), compressed=h.readUInt32LE(20), size=h.readUInt32LE(24)
    checkMethod(flags,method)
    total+=size
    if (total>limits.maxUnzippedMB*1e6) throw zipTooLarge()
    if (h.readUInt16LE(34)!==0 || compressed===0xffffffff || size===0xffffffff)
      throw invalidZip('不支持分卷或 ZIP64 条目')
    if (method===0 && size!==compressed) throw compressed>size ? zipTooLarge() : invalidRecord()
    const nameLength=h.readUInt16LE(28), fieldLength=nameLength+h.readUInt16LE(30)
    const next=pos+46+fieldLength+h.readUInt16LE(32)
    if (next>stop) throw invalidRecord()
    const fields=await readCentral(fieldLength,pos+46), raw=fields.subarray(0,nameLength)
    const base=headerName(raw,flags,h[5]), centralName=unicodePath(raw,fields.subarray(nameLength))
    const entry={size,compressed,method,crc:h.readUInt32LE(16)}, offset=h.readUInt32LE(42)
    const local=await localRecord(readLocal,entry,raw,flags,offset,start)
    const name=centralName ?? local.unicode ?? base
    if ((local.unicode!==undefined && local.unicode!==name) || ((flags & 0x800) && name!==base) ||
        name.endsWith('/')!==base.endsWith('/') || (name.endsWith('/') && size!==0)) throw invalidRecord()
    if (names.has(base) || names.has(name)) throw invalidZip('ZIP 含重复条目')
    names.add(base); names.add(name)
    if([0,10,14].includes(h[5]) && !(flags & 0x800) && centralName===undefined && local.unicode===undefined && raw.some(byte=>byte>=128))
      entry.legacyName=Buffer.from(raw)
    entries.push({...entry,name,start:local.start})
    ranges.push([offset,local.end])
    pos=next
  }
  if (pos!==stop) throw invalidZip('ZIP 目录长度不符')
  ranges.sort((a,b)=>a[0]-b[0])
  for (let i=1; i<ranges.length; i++) if (ranges[i][0]<ranges[i-1][1]) throw invalidZip('ZIP 条目的数据区间重叠')
  return entries
}
