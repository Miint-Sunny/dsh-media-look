/** 测试用的浏览器数据：Chromium 系浏览器的数据目录（Local State 加按 macOS 格式加密的 Cookie 数据库）和 Safari 的 Cookies.binarycookies。 */
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tempDir } from './temp-dir.js'

/** 假钥匙串里各浏览器「Safe Storage」项目的值。 */
export const PASSWORDS = Object.freeze({ 'ego lite': 'fixture-ego-storage', chrome: 'fixture-chrome-storage', edge: 'fixture-edge-storage' })

/** 读取各浏览器的钥匙串项目时插件运行的命令。 */
export const KEYCHAIN = Object.freeze({
  'ego lite': Object.freeze(['/usr/bin/security', 'find-generic-password', '-w', '-a', 'ego', '-s', 'ego safe storage']),
  chrome: Object.freeze(['/usr/bin/security', 'find-generic-password', '-w', '-a', 'Chrome', '-s', 'Chrome Safe Storage']),
  edge: Object.freeze(['/usr/bin/security', 'find-generic-password', '-w', '-a', 'Microsoft Edge', '-s', 'Microsoft Edge Safe Storage']),
})

/**
 * @param ms Unix 毫秒。
 * @returns Chromium 的 expires_utc：1601-01-01 起的微秒。
 */
export const chromiumTime = ms => BigInt(ms) * 1000n + 11644473600000000n

// 照 Chromium 在 macOS 上的存法加密：v10 前缀、AES-128-CBC、16 个空格作 IV，meta 版本 24 起明文前 32 字节是 host_key 的 SHA-256。
function encrypt(host, value, password) {
  const cipher = createCipheriv('aes-128-cbc', pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1'), Buffer.alloc(16, 0x20))
  return Buffer.concat([Buffer.from('v10'), cipher.update(Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(value)])), cipher.final()])
}

/** 建一个 Chromium 系浏览器的数据目录，cookies 写进 profileDir 的 Cookies 数据库；每条 Cookie 可以用自己的 password 加密，模拟解不开的那几条。 */
async function chromium(dataDir, { profiles, lastUsed, profileDir, cookies = [], password, expires }) {
  for (const name of Object.keys(profiles)) await mkdir(join(dataDir, name), { recursive: true })
  await writeFile(join(dataDir, 'Local State'), JSON.stringify({ profile: { last_used: lastUsed, info_cache: Object.fromEntries(Object.entries(profiles).map(([dir, name]) => [dir, { name }])) } }))
  const db = new DatabaseSync(join(dataDir, profileDir, 'Cookies'))
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('version', '24');")
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER)')
  const insert = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  for (const cookie of cookies) {
    insert.run(cookie.host, cookie.name, '', encrypt(cookie.host, cookie.value, cookie.password ?? password), cookie.path ?? '/', cookie.expires ?? expires, cookie.secure ?? 1, cookie.httpOnly ?? 0)
  }
  db.close()
}

/**
 * 按 Safari 的格式写 Cookies.binarycookies：文件头大端，一页，页和记录小端，到期时间是 2001-01-01 起的秒。
 * @param records host、name、value，可选 path、expires（Unix 毫秒）、secure、httpOnly。
 * @returns 文件内容。
 */
export function binaryCookies(records) {
  const entries = records.map(record => {
    const strings = [record.host, record.name, record.path ?? '/', record.value].map(text => Buffer.from(text + '\0'))
    const head = Buffer.alloc(56)
    let offset = head.length
    strings.forEach((text, index) => { head.writeUInt32LE(offset, 16 + index * 4); offset += text.length })
    head.writeUInt32LE(offset, 0)
    head.writeUInt32LE((record.secure ?? true ? 1 : 0) | (record.httpOnly ? 4 : 0), 8)
    head.writeDoubleLE((record.expires ?? Date.UTC(2100, 0, 1)) / 1000 - 978307200, 40)
    return Buffer.concat([head, ...strings])
  })
  const header = Buffer.alloc(8 + entries.length * 4 + 4)
  header.writeUInt32BE(0x100, 0)
  header.writeUInt32LE(entries.length, 4)
  let offset = header.length
  entries.forEach((entry, index) => { header.writeUInt32LE(offset, 8 + index * 4); offset += entry.length })
  const page = Buffer.concat([header, ...entries])
  const file = Buffer.alloc(12)
  file.write('cook', 0, 'latin1')
  file.writeUInt32BE(1, 4)
  file.writeUInt32BE(page.length, 8)
  return Buffer.concat([file, page, Buffer.alloc(8)])
}

/**
 * 建 ego lite、Chrome、Edge、Safari 的测试数据，只建给了的那几个。ego lite 有「日常」（Profile 1）和「Codex」（Profile 2，最近使用）；Chrome 和 Edge 只有「默认」（Default）。
 * @param browsers 每个浏览器的 cookies（写进 profileDir，ego lite 默认 Profile 1）和可选的 password、profileDir；Cookie 没写 expires 时到 expires（默认 2100 年）。
 * @returns 各浏览器的路径（交给 detectCookieSource 的 paths）和一个私有工作目录。
 */
export async function browserFixture({ ego, chrome, edge, safari, expires = chromiumTime(Date.UTC(2100, 0, 1)) } = {}) {
  const dir = await tempDir('look-browsers-')
  const workDir = join(dir, 'work')
  await mkdir(workDir)
  const paths = { 'ego lite': join(dir, 'ego lite'), chrome: join(dir, 'Chrome'), edge: join(dir, 'Edge'), safari: join(dir, 'Cookies.binarycookies') }
  if (ego) await chromium(paths['ego lite'], { profiles: { 'Profile 1': '日常', 'Profile 2': 'Codex' }, lastUsed: 'Profile 2', profileDir: 'Profile 1', password: PASSWORDS['ego lite'], expires, ...ego })
  for (const [key, options] of [['chrome', chrome], ['edge', edge]]) {
    if (options) await chromium(paths[key], { profiles: { Default: '默认' }, lastUsed: 'Default', profileDir: 'Default', password: PASSWORDS[key], expires, ...options })
  }
  if (safari) await writeFile(paths.safari, binaryCookies(safari.cookies))
  return { paths, workDir }
}
