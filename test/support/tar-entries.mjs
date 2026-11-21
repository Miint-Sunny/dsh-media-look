/** Split decompressed tar bytes into entries; each keeps its raw header, PAX and content bytes for byte-level checks. */
export function tarEntries(tar) {
  const entries = []
  let pax = [], paxPath
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const field = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '')
    const size = Number.parseInt(field(124, 12).trim() || '0', 8), end = offset + 512 + Math.ceil(size / 512) * 512
    if (!Number.isSafeInteger(size) || end > tar.length) throw new Error(`Invalid tar entry size at byte ${offset}`)
    const bytes = tar.subarray(offset, end), kind = field(156, 1) || '0'
    if (kind === 'x') {
      // A PAX header names the entry that follows it when the path does not fit the ustar fields.
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(bytes.subarray(512, 512 + size).toString('utf8'))?.[1] ?? paxPath
      pax.push(bytes)
    } else if (kind === '0' || kind === '5') {
      entries.push({ path: paxPath ?? [field(345, 155), field(0, 100)].filter(Boolean).join('/'), bytes: Buffer.concat([...pax, bytes]) })
      pax = []
      paxPath = undefined
    } else throw new Error(`Unexpected tar entry type ${kind} at byte ${offset}`)
    offset = end
  }
  return entries
}
