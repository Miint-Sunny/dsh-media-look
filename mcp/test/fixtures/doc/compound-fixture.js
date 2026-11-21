/** 自造 MS-CFB 第 3 版文件。小流在根目录的 mini stream，大流在普通 FAT 里。 */
export function compound(streams) {
  const end=0xfffffffe, free=0xffffffff, sectors=[]
  const allocate=(fill=0)=>{sectors.push(Buffer.alloc(512,fill)); return sectors.length-1}
  const fat=allocate(255), directory=allocate(), miniFat=allocate(255), miniParts=[]
  const header=Buffer.alloc(512)
  Buffer.from('d0cf11e0a1b11ae1','hex').copy(header)
  header.writeUInt16LE(0x3e,24);header.writeUInt16LE(3,26);header.writeUInt16LE(0xfffe,28)
  header.writeUInt16LE(9,30);header.writeUInt16LE(6,32)
  for(const [at,n] of [[44,1],[48,directory],[56,4096],[60,miniFat],[64,1],[68,end]]) header.writeUInt32LE(n,at)
  header.fill(255,76);header.writeUInt32LE(fat,76)
  const setFat=(id,next)=>sectors[fat].writeUInt32LE(next,id*4)
  setFat(fat,0xfffffffd);setFat(directory,end);setFat(miniFat,end)
  function regular(bytes) {
    let first=end,last=end
    for(let at=0;at<bytes.length;at+=512) {
      const id=allocate()
      if(last===end) first=id;else setFat(last,id)
      bytes.copy(sectors[id],0,at,at+512);last=id
    }
    if(last!==end) setFat(last,end)
    return first
  }
  function dirEntry(id,name,type,start,size,right=free,child=free) {
    const row=sectors[directory].subarray(id*128,(id+1)*128)
    const label=Buffer.from(name+'\0','utf16le');label.copy(row);row.writeUInt16LE(label.length,64)
    row[66]=type;row[67]=1
    for(const [at,n] of [[68,free],[72,right],[76,child],[116,start],[120,size]]) row.writeUInt32LE(n,at)
  }
  const items=Object.entries(streams).sort(([a],[b])=>a.length-b.length||a.localeCompare(b))
  if(items.length>3) throw Error('样张的一个目录扇区最多放三个流')
  for(const [i,[name,bytes]] of items.entries()) {
    let start
    if(bytes.length>=4096) start=regular(bytes)
    else {
      start=miniParts.length
      for(let at=0;at<bytes.length;at+=64) {
        const part=Buffer.alloc(64);bytes.copy(part,0,at,at+64);miniParts.push(part)
        sectors[miniFat].writeUInt32LE(at+64<bytes.length?miniParts.length:end,(miniParts.length-1)*4)
      }
    }
    dirEntry(i+1,name,2,start,bytes.length,i+1<items.length?i+2:free)
  }
  const mini=Buffer.concat(miniParts)
  dirEntry(0,'Root Entry',5,regular(mini),mini.length,free,1)
  return Buffer.concat([header,...sectors])
}
