/** 合成 DOS 中央目录，保留旧代码页的文件名字节和可选 Unicode Path 字段。 */
import { crc32, deflateRawSync } from 'node:zlib'

export function unicodePath(rawName, text, checksum = crc32(rawName)) {
  const value = Buffer.from(text)
  const field = Buffer.alloc(9 + value.length)
  field.writeUInt16LE(0x7075)
  field.writeUInt16LE(5 + value.length, 2)
  field[4] = 1
  field.writeUInt32LE(checksum, 5)
  value.copy(field, 9)
  return field
}

export function windowsZip(entries) {
  const parts = [], directory = []
  let offset = 0
  for (const { name, extra = Buffer.alloc(0), data, method = 8, flags = 0, descriptor = false } of entries) {
    const rawName = Buffer.from(name), plain = Buffer.from(data)
    const compressed = method === 8 ? deflateRawSync(plain) : plain
    const crc = crc32(plain)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags | (descriptor ? 8 : 0), 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(rawName.length, 26)
    local.writeUInt16LE(extra.length, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20, 4) // DOS
    local.copy(central, 6, 4, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(plain.length, 24)
    central.writeUInt16LE(rawName.length, 28)
    central.writeUInt16LE(extra.length, 30)
    central.writeUInt32LE(offset, 42)
    if (!descriptor) central.copy(local, 14, 16, 28)
    parts.push(local, rawName, extra, compressed)
    directory.push(central, rawName, extra)
    offset += local.length + rawName.length + extra.length + compressed.length
    if (descriptor) {
      if (descriptor === 'signed') { parts.push(Buffer.from('504b0708','hex')); offset += 4 }
      parts.push(central.subarray(16, 28))
      offset += 12
    }
  }
  const records = Buffer.concat(directory), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(records.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, records, end])
}
