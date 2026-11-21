/** Word 97–2003、BIFF 工作簿与 PowerPoint 二进制文件的打开密码标记。 */
import { open } from 'node:fs/promises'
import { LookError } from '../errors.js'

const cfb=Buffer.from('d0cf11e0a1b11ae1','hex')
const invalid=()=>new LookError('unsupported','旧版 Office 文档的复合文件目录或数据流不完整')
const free=0xffffffff

/** MS-CFB 的流按 FAT 链寻址；不足 4096 字节的流从根目录的 mini stream 寻址。只读所需字段。 */
async function rootStreams(header,fileSize,readAt,wanted) {
  const version=header.readUInt16LE(26),sector=2**header.readUInt16LE(30),count=Math.floor(fileSize/sector)-1
  if(!((version===3 && sector===512)||(version===4 && sector===4096)) || header.readUInt16LE(28)!==0xfffe ||
     header.readUInt16LE(32)!==6 || header.readUInt32LE(56)!==4096 || count<2) throw invalid()
  function physical(id) {
    if(id>=count) throw invalid()
    return (id+1)*sector
  }
  // 每次寻址只保留当前扇区。链长受实际文件长度约束，重复扇区用倍增检查点识别。
  function chain(first,next,limit) {
    let index=0,id=first,checkpoint=first,interval=1,hops=0
    return async target=>{
      if(target>=limit) throw invalid()
      if(target<index) {index=0;id=checkpoint=first;interval=1;hops=0}
      while(index<target) {
        id=await next(id)
        if(id===checkpoint) throw invalid()
        if(++hops===interval) {checkpoint=id;interval*=2;hops=0}
        index++
      }
      return id
    }
  }
  const tableCache=new Map()
  async function table(id) {
    if(!tableCache.has(id)) tableCache.set(id,await readAt(physical(id),sector))
    return tableCache.get(id)
  }
  const difat=chain(header.readUInt32LE(68),async id=>(await table(id)).readUInt32LE(sector-4),Math.min(count,header.readUInt32LE(72)))
  async function nextFat(id) {
    physical(id)
    const n=Math.floor(id/(sector/4))
    if(n>=header.readUInt32LE(44)) throw invalid()
    const per=sector/4-1
    const fatId=n<109?header.readUInt32LE(76+n*4):(await table(await difat(Math.floor((n-109)/per)))).readUInt32LE((n-109)%per*4)
    return (await table(fatId)).readUInt32LE(id%(sector/4)*4)
  }
  function stream(blockSize,sectorAt,readBlock,length) {
    return {length,async read(offset,bytes) {
      if(offset<0 || offset+bytes>length) throw invalid()
      const parts=[]
      while(bytes>0) {
        const within=offset%blockSize,n=Math.min(bytes,blockSize-within)
        const id=await sectorAt(Math.floor(offset/blockSize))
        parts.push(await readBlock(id,within,n));offset+=n;bytes-=n
      }
      return parts.length===1?parts[0]:Buffer.concat(parts)
    }}
  }
  const regular=(start,length=fileSize)=>stream(sector,chain(start,nextFat,count),(id,within,n)=>readAt(physical(id)+within,n),length)
  const directory=regular(header.readUInt32LE(48)),root=await directory.read(0,128)
  if(root[66]!==5) throw invalid()
  function lengthOf(row) {
    const size=version===3?row.readUInt32LE(120):Number(row.readBigUInt64LE(120))
    if(size>fileSize) throw invalid()
    return size
  }
  const mini=regular(root.readUInt32LE(116),lengthOf(root))
  const miniFat=regular(header.readUInt32LE(60),header.readUInt32LE(64)*sector)
  const found=new Map()
  // 目录树只走根的左右兄弟，不把嵌入对象里的密码误算到外层文档。
  for(const name of wanted) {
    let id=root.readUInt32LE(76);const seen=new Set()
    while(id!==free) {
      if(seen.has(id) || seen.size>64) throw invalid() // 红黑树有 32 位目录编号，高度最多 64。
      seen.add(id)
      const row=await directory.read(id*128,128),nameBytes=row.readUInt16LE(64)
      if(nameBytes<2 || nameBytes>64 || nameBytes%2) throw invalid()
      const actual=row.toString('utf16le',0,nameBytes-2).toUpperCase()
      const cmp=name.length-actual.length || (name<actual?-1:name>actual?1:0)
      if(!cmp) {
        if(row[66]===2) {
          const start=row.readUInt32LE(116),length=lengthOf(row)
          const nextMini=async sid=>(await miniFat.read(sid*4,4)).readUInt32LE()
          found.set(name,length>=4096?regular(start,length):stream(64,chain(start,nextMini,Math.ceil(mini.length/64)),(sid,i,n)=>mini.read(sid*64+i,n),length))
        }
        break
      }
      id=row.readUInt32LE(cmp<0?68:72)
    }
  }
  return found
}
async function sheetEncrypted(book) {
  if(!book || book.length<8) return false
  const bof=await book.read(0,8)
  if(bof.readUInt16LE()!==0x0809 || bof.readUInt16LE(6)!==5) return false
  let offset=4+bof.readUInt16LE(2)
  if(offset+4>book.length) return false
  let record=await book.read(offset,4)
  // MS-XLS Globals：FilePass 紧跟 BOF，前面只允许可选的 WriteProtect。
  if(record.readUInt16LE()===0x0086) {
    offset+=4+record.readUInt16LE(2)
    if(offset+4>book.length) return false
    record=await book.read(offset,4)
  }
  return record.readUInt16LE()===0x002f && record.readUInt16LE(2)>=4 && offset+4+record.readUInt16LE(2)<=book.length
}
async function pptEncrypted(current,presentation) {
  if(!current || current.length<20) return false
  const user=await current.read(0,20)
  if(user.readUInt16LE(2)!==0x0ff6) return false
  if(user.readUInt32LE(12)===0xf3d1c4df) return true
  const at=user.readUInt32LE(16)
  if(!presentation || at+40>presentation.length) return false
  const edit=await presentation.read(at,40)
  return edit.readUInt16LE(2)===0x0ff5 && edit.readUInt32LE(4)===32 && edit.readUInt32LE(36)!==0
}
const names={'.doc':['WORDDOCUMENT'],'.xls':['WORKBOOK','BOOK'],'.ppt':['CURRENT USER','POWERPOINT DOCUMENT']}

export async function legacyEncrypted(path,ext,signal) {
  const file=await open(path,'r')
  try {
    const {size}=await file.stat()
    async function readAt(at,length) {
      signal?.throwIfAborted()
      if(at+length>size) throw invalid()
      const bytes=Buffer.alloc(length)
      if((await file.read(bytes,0,length,at)).bytesRead!==length) throw invalid()
      return bytes
    }
    const header=await readAt(0,Math.min(size,512))
    if(!header.subarray(0,8).equals(cfb)) return false
    if(header.length<512) throw invalid()
    const streams=await rootStreams(header,size,readAt,names[ext])
    if(ext==='.xls') return await sheetEncrypted(streams.get('WORKBOOK')??streams.get('BOOK'))
    if(ext==='.ppt') return await pptEncrypted(streams.get('CURRENT USER'),streams.get('POWERPOINT DOCUMENT'))
    const word=streams.get('WORDDOCUMENT')
    if(!word || word.length<32) return false
    const fib=await word.read(0,32)
    return fib.readUInt16LE()===0xa5ec && Boolean(fib.readUInt16LE(10)&0x0100)
  } finally {await file.close()}
}
