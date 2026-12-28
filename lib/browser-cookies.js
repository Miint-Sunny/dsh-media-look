/** 下载用的浏览器 Cookie。download.cookiesFromBrowser 写一个浏览器，或按检测顺序写几个：插件依次检查哪个浏览器有允许下载的网站的登录 Cookie
 * （只看 Cookie 的域名、名称和到期时间，不解密、不读取钥匙串），再导出第一个有登录 Cookie 的浏览器里这些网站的 Cookie，写成 Netscape 格式的临时文件交给 yt-dlp。
 * ego lite、Chrome、Edge 按 Chromium 在 macOS 上的格式读取并用钥匙串密钥解密（yt-dlp 不认识 ego lite 的钥匙串项目名，而且会读入整个浏览器的 Cookie）；
 * Safari 读取 Cookies.binarycookies。其他浏览器名只能单独填写，原样交给 yt-dlp 的 --cookies-from-browser。 */
import { existsSync } from 'node:fs'
import { copyFile, readFile, stat, writeFile } from 'node:fs/promises'
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { LookError } from './look/errors.js'
import { cookiePairValid } from './look/web/cookies.js'

const SUPPORT = join(homedir(), 'Library', 'Application Support')

/** 插件自己读取的浏览器（仅 macOS）：Chromium 系记数据目录和加密 Cookie 的钥匙串项目（账户、服务），Safari 记 Cookie 文件。 */
const BROWSERS = Object.freeze({
  'ego lite': Object.freeze({ label: 'ego lite', dir: join(SUPPORT, 'Citro Labs', 'ego lite'), account: 'ego', service: 'ego safe storage' }),
  chrome: Object.freeze({ label: 'Chrome', dir: join(SUPPORT, 'Google', 'Chrome'), account: 'Chrome', service: 'Chrome Safe Storage' }),
  edge: Object.freeze({ label: 'Edge', dir: join(SUPPORT, 'Microsoft Edge'), account: 'Microsoft Edge', service: 'Microsoft Edge Safe Storage' }),
  safari: Object.freeze({ label: 'Safari', file: join(homedir(), 'Library', 'Containers', 'com.apple.Safari', 'Data', 'Library', 'Cookies', 'Cookies.binarycookies') }),
})

// 已知网站的登录 Cookie：访客也有哔哩哔哩的 buvid3 等 Cookie，登录后才有 SESSDATA。表里没有的网站，有未过期的 Cookie 就算。
const LOGIN_COOKIES = Object.freeze({ 'bilibili.com': Object.freeze(['SESSDATA']) })
const READ_BY_PLUGIN = /^(ego lite|chrome|edge|safari)(?::(.*))?$/i
const IV = Buffer.alloc(16, 0x20)
// Chromium 的 expires_utc 以 1601-01-01 起的微秒计；Safari 的到期时间以 2001-01-01 起的秒计。
const CHROMIUM_EPOCH_OFFSET_SECONDS = 11644473600
const MAC_EPOCH_OFFSET_SECONDS = 978307200
// Cookie 数据库 meta 版本 24 起，明文前 32 字节是 host_key 的 SHA-256。
const HOST_HASH_VERSION = 24
// 供同一次临时目录内的 exportBrowserCookies 复用刚复制的 SQLite 副本，不对外暴露在 check 的枚举属性上。
const SQLITE_COPY = Symbol('sqlite-copy')

/** 浏览器名放进中文句子时用：以英文字母或数字结尾的后面加一个空格，以「」结尾的不加，例如「读取 Safari 的」「读取 ego lite「日常」的」。
 * @param {string} label detectCookieSource 给出的 label，或用顿号连起来的几个。
 * @returns {string} 可以直接接中文的文字。
 */
export const beforeChinese = label => (/[A-Za-z0-9]$/.test(label) ? label + ' ' : label)

/** 解析 download.cookiesFromBrowser。
 * @param {string|string[]} value 一个浏览器，或按检测顺序排列的几个，例如 'ego lite:日常'、['ego lite', 'chrome', 'safari', 'edge']。
 * @param {string} platform 运行平台。
 * @returns {Array<{browser:string,profile:string}|{browser:'yt-dlp',value:string}>} 按检测顺序；未设置时为空数组。browser 是 BROWSERS 的键时由插件读取，profile 为空表示最近使用的个人资料。
 * @throws {Error} 有一项不是字符串、ego lite 或多个浏览器不在 macOS 上、多个浏览器中有插件不读取的、safari 写了个人资料名称、同一项重复。
 */
export function cookieSources(value, platform) {
  const items = Array.isArray(value) ? value : [value ?? '']
  if (items.some(item => typeof item !== 'string')) throw Error('download.cookiesFromBrowser 的每一项都必须是字符串')
  const texts = items.map(item => item.trim()).filter(Boolean)
  if (texts.length > 1 && platform !== 'darwin') throw Error('download.cookiesFromBrowser：只有 macOS 支持按顺序检测多个浏览器')
  const seen = new Set()
  return texts.map(text => {
    const match = READ_BY_PLUGIN.exec(text)
    const browser = match?.[1].toLowerCase(), profile = (match?.[2] ?? '').trim()
    if (browser === 'ego lite' && platform !== 'darwin') throw Error('download.cookiesFromBrowser 的 ego lite 只支持 macOS')
    if (!match || platform !== 'darwin') {
      if (texts.length > 1) throw Error(`download.cookiesFromBrowser 按顺序检测只支持 ego lite、chrome、edge、safari：${text}`)
      return { browser: 'yt-dlp', value: text }
    }
    if (browser === 'safari' && profile) throw Error(`download.cookiesFromBrowser 的 safari 不接受个人资料名称：${text}`)
    if (seen.has(browser + ':' + profile)) throw Error(`download.cookiesFromBrowser 中有重复的一项：${text}`)
    seen.add(browser + ':' + profile)
    return { browser, profile }
  })
}

/** 按顺序检查各浏览器有没有 hosts 中网站的登录 Cookie：只看 Cookie 的域名、名称和到期时间，不解密、不读取钥匙串。
 * @param {object} options 检查参数。
 * @param {Array<{browser:string,profile:string}>} options.sources cookieSources 的结果中由插件读取的项。
 * @param {string[]} options.hosts 允许下载的主机。
 * @param {string} options.workDir 调用方的私有临时目录，Cookie 数据库的副本放在这里。
 * @param {boolean} [options.all] true 时检查每一个浏览器（配置页）；默认找到第一个有登录 Cookie 的就停（下载）。
 * @param {number} [options.now] 当前 Unix 毫秒，过期的 Cookie 不算。
 * @param {object} [options.paths] 各浏览器的数据目录（Safari 为 Cookie 文件），缺省用 BROWSERS 中的位置。
 * @returns {Promise<{checks:Array<{source:object,label:string,state:string}>,chosen?:object}>} 每个检查过的浏览器一项：label 是浏览器名加个人资料名称；state 为 login_cookie（有未过期的登录 Cookie）、
 * no_login_cookie（没有）、not_installed（未安装）、no_profile（找不到个人资料）、denied（没有读取权限）或 unreadable（无法读取）。只看本机的 Cookie，无法判断登录在网站上是否已失效。chosen 是第一个有登录 Cookie 的一项，交给 exportBrowserCookies。
 */
export async function detectCookieSource({ sources, hosts, workDir, all = false, now = Date.now(), paths = {} }) {
  if (all) {
    const checks = await Promise.all(sources.map((source, index) => inspect(source, { hosts, now, copy: join(workDir, `detect-${index}.sqlite`), paths })))
    return { checks, chosen: checks.find(check => check.state === 'login_cookie') }
  }
  const checks = []
  for (const [index, source] of sources.entries()) {
    const check = await inspect(source, { hosts, now, copy: join(workDir, `detect-${index}.sqlite`), paths })
    checks.push(check)
    if (check.state === 'login_cookie') break
  }
  return { checks, chosen: checks.find(check => check.state === 'login_cookie') }
}

/** 导出 detectCookieSource 选中的浏览器里 hosts 相关网站的有效 Cookie，写成 Netscape 格式；Cookie 的值只写入 file，不进入返回值、错误和日志。
 * @param {object} options 导出参数。
 * @param {object} options.check detectCookieSource 返回的 chosen。
 * @param {string} options.file 要写入的 Cookie 文件，调用方负责在下载结束后删除。
 * @param {string} options.workDir 调用方的私有临时目录，Cookie 数据库的副本放在这里。
 * @param {string[]} options.hosts 允许下载的主机；只导出与这些主机同域或上级域的 Cookie。
 * @param {Function} options.run 子进程执行器，用 /usr/bin/security 读取钥匙串。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @param {number} options.timeoutMs 等待钥匙串授权的上限毫秒数。
 * @param {number} [options.now] 当前 Unix 毫秒，过期的 Cookie 不导出。
 * @param {string} [options.platform] 运行平台，只支持 darwin。
 * @returns {Promise<{count:number}>} 写入的 Cookie 条数。
 */
export async function exportBrowserCookies({ check, file, workDir, hosts, run, signal, timeoutMs, now = Date.now(), platform = process.platform }) {
  if (platform !== 'darwin') throw new LookError('bad_config', '浏览器的 Cookie 只能在 macOS 上由插件读取')
  const records = check.source.browser === 'safari' ? await safariRecords(check) : await chromiumRecords(check, { hosts, copy: join(workDir, 'cookies.sqlite'), run, signal, timeoutMs })
  const lines = records
    .filter(record => hosts.some(host => domainOverlaps(record.host, host)) && (record.expires === 0 || record.expires > now))
    .filter(record => /^\.?[a-z0-9.-]+$/i.test(record.host) && /^\/[\x21-\x7e]*$/.test(record.path) && cookiePairValid(record.name, record.value))
    .map(record => `${record.httpOnly ? '#HttpOnly_' : ''}${record.host}\t${record.host.startsWith('.') ? 'TRUE' : 'FALSE'}\t${record.path}\t${record.secure ? 'TRUE' : 'FALSE'}\t${Math.floor(record.expires / 1000)}\t${record.name}\t${record.value}\n`)
  await writeFile(file, '# Netscape HTTP Cookie File\n' + lines.join(''), { mode: 0o600 })
  return { count: lines.length }
}

/** 解析 Safari 的 Cookies.binarycookies：文件头大端，页和记录小端，到期时间是 2001-01-01 起的秒。
 * @param {Buffer} data 文件内容。
 * @returns {Array<{host:string,name:string,value:string,path:string,expires:number,secure:boolean,httpOnly:boolean}>} expires 为 Unix 毫秒。
 * @throws {Error} 文件头或页头不对、偏移越界、字符串没有结尾。
 */
export function parseBinaryCookies(data) {
  if (data.subarray(0, 4).toString('latin1') !== 'cook') throw Error('不是 Safari 的 Cookie 文件')
  const pages = data.readUInt32BE(4), records = []
  let offset = 8 + pages * 4
  for (let index = 0; index < pages; index++) {
    const size = data.readUInt32BE(8 + index * 4), page = data.subarray(offset, offset + size)
    if (page.length !== size || page.readUInt32BE(0) !== 0x100) throw Error('Safari 的 Cookie 文件页头格式无效')
    for (let cookie = 0, count = page.readUInt32LE(4); cookie < count; cookie++) {
      const start = page.readUInt32LE(8 + cookie * 4), entry = page.subarray(start, start + page.readUInt32LE(start))
      const flags = entry.readUInt32LE(8)
      const text = at => {
        const from = entry.readUInt32LE(at), end = entry.indexOf(0, from)
        if (end < 0) throw Error('Safari 的 Cookie 记录中的字符串没有结尾')
        return entry.toString('utf8', from, end)
      }
      records.push({ host: text(16), name: text(20), path: text(24), value: text(28), expires: Math.round((entry.readDoubleLE(40) + MAC_EPOCH_OFFSET_SECONDS) * 1000), secure: Boolean(flags & 1), httpOnly: Boolean(flags & 4) })
    }
    offset += size
  }
  return records
}

async function inspect(source, { hosts, now, copy, paths }) {
  const browser = BROWSERS[source.browser]
  if (source.browser === 'safari') {
    const file = paths.safari ?? browser.file
    let records
    try { records = parseBinaryCookies(await readFile(file)) }
    catch (error) { return { source, label: browser.label, state: error.code === 'ENOENT' ? 'no_login_cookie' : denied(error) ? 'denied' : 'unreadable' } }
    return { source, label: browser.label, file, state: signedIn(records, hosts, now) ? 'login_cookie' : 'no_login_cookie' }
  }
  const profile = await chromiumProfile(paths[source.browser] ?? browser.dir, source.profile)
  const label = profile.name ? `${browser.label}「${profile.name}」` : browser.label
  if (profile.state) return { source, label, state: profile.state }
  let rows
  try { ({ rows } = await chromiumRows(profile.dir, copy, 'host_key, name, expires_utc', { hosts })) }
  catch (error) { return { source, label, state: denied(error) ? 'denied' : 'unreadable' } }
  const records = rows.map(row => ({ host: row.host_key, name: row.name, expires: chromiumExpires(row.expires_utc) }))
  const result = { source, label, profileDir: profile.dir, state: signedIn(records, hosts, now) ? 'login_cookie' : 'no_login_cookie' }
  if (result.state === 'login_cookie' && existsSync(copy)) result[SQLITE_COPY] = copy
  return result
}

/** 按 Local State 找个人资料目录：写了名称按显示名称或目录名找，没写用最近使用的。 */
async function chromiumProfile(dataDir, profile) {
  let state
  try { state = JSON.parse(await readFile(join(dataDir, 'Local State'), 'utf8')) }
  catch (error) { return { name: profile, state: ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'not_installed' : denied(error) ? 'denied' : 'unreadable' } }
  const cache = state?.profile?.info_cache ?? {}
  const dir = profile ? Object.keys(cache).find(key => cache[key]?.name === profile) ?? (Object.hasOwn(cache, profile) ? profile : undefined)
    : state?.profile?.last_used ?? 'Default'
  // 目录名来自 Local State，只接受 Chromium 的个人资料目录名，防止指到数据目录之外。
  if (typeof dir !== 'string' || !/^(?:Default|Profile \d+)$/.test(dir)) return { name: profile, state: 'no_profile' }
  return { dir: join(dataDir, dir), name: cache[dir]?.name || profile || dir }
}

/** 为 hosts 生成与 domainOverlaps 等价的超集 SQL WHERE 条件，避免把整库上万条无关域名的加密 BLOB 读进 JS。 */
function hostFilterSql(hosts) {
  const exact = new Set(), likes = new Set()
  for (const raw of hosts ?? []) {
    const host = String(raw).toLowerCase().replace(/^\./, '')
    if (!host) continue
    likes.add('%.' + host.replace(/[\\%_]/g, '\\$&'))
    const parts = host.split('.')
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join('.')
      exact.add(suffix)
      exact.add('.' + suffix)
    }
  }
  if (!exact.size) return { where: '0', params: [] }
  // 控制 SQLite 的绑定参数数量和 OR 表达式深度。超出时仍由下游按域名精确筛选。
  if (exact.size + likes.size > 900) return undefined
  const exactList = [...exact], likeList = [...likes]
  const clauses = [
    `LOWER(host_key) IN (${exactList.map(() => '?').join(', ')})`,
    ...likeList.map(() => "LOWER(host_key) LIKE ? ESCAPE '\\'"),
  ]
  return { where: clauses.join(' OR '), params: [...exactList, ...likeList] }
}

/** 复制个人资料的 Cookie 数据库再读（浏览器运行时会写它），日志文件一起复制，SQLite 打开副本时合并或回滚；没有数据库时没有行。 */
async function chromiumRows(profileDir, copy, columns, { hosts, existingCopy } = {}) {
  let target = existingCopy
  if (!target) {
    const candidates = await Promise.all(['Cookies', join('Network', 'Cookies')].map(name => stat(join(profileDir, name)).then(info => [join(profileDir, name), info.mtimeMs], () => undefined)))
    const source = candidates.filter(Boolean).sort((a, b) => b[1] - a[1])[0]?.[0]
    if (!source) return { rows: [], version: 0 }
    await copyFile(source, copy)
    for (const suffix of ['-wal', '-journal']) await copyFile(source + suffix, copy + suffix).catch(error => { if (error.code !== 'ENOENT') throw error })
    target = copy
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(target)
  try {
    const filter = hosts ? hostFilterSql(hosts) : undefined
    const query = db.prepare(filter ? `SELECT ${columns} FROM cookies WHERE ${filter.where}` : `SELECT ${columns} FROM cookies`)
    // expires_utc 超过 Number 的安全整数范围，按 BigInt 读取。
    query.setReadBigInts(true)
    const rows = filter ? query.all(...filter.params) : query.all()
    return { rows, version: Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value ?? 0) }
  } finally { db.close() }
}

/** 只解密 hosts 相关网站的 Cookie；一条都解不开时说明钥匙串密钥不对。 */
async function chromiumRecords(check, { hosts, copy, run, signal, timeoutMs }) {
  const browser = BROWSERS[check.source.browser]
  const existingCopy = check[SQLITE_COPY] && existsSync(check[SQLITE_COPY]) ? check[SQLITE_COPY] : undefined
  let rows, version
  try { ({ rows, version } = await chromiumRows(check.profileDir, copy, 'host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly', { hosts, existingCopy })) }
  catch (error) { throw new LookError('bad_config', `${beforeChinese(check.label)}的 Cookie 数据库无法读取：${error.code ?? error.message}`) }
  const wanted = rows.filter(row => hosts.some(host => domainOverlaps(row.host_key, host)))
  if (!wanted.length) return []
  const key = pbkdf2Sync(await keychainPassword(browser, check.label, { run, signal, timeoutMs }), 'saltysalt', 1003, 16, 'sha1')
  const records = []
  for (const row of wanted) {
    const value = decryptValue(row, key, version)
    if (value !== undefined) records.push({ host: row.host_key, name: row.name, value, path: row.path, expires: chromiumExpires(row.expires_utc), secure: Boolean(row.is_secure), httpOnly: Boolean(row.is_httponly) })
  }
  if (!records.length) throw new LookError('bad_config', `${beforeChinese(check.label)}的 Cookie 无法解密：钥匙串项目「${browser.service}」与这个个人资料的 Cookie 不匹配`)
  return records
}

async function safariRecords(check) {
  try { return parseBinaryCookies(await readFile(check.file)) }
  catch (error) {
    if (denied(error)) throw new LookError('needs_permission', '读取 Safari 的 Cookie 需要完全磁盘访问权限：在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」中允许运行 media look 的应用，或从 download.cookiesFromBrowser 中删除 safari。')
    throw new LookError('bad_config', `Safari 的 Cookie 文件无法读取：${error.code ?? error.message}`)
  }
}

async function keychainPassword(browser, label, { run, signal, timeoutMs }) {
  let stdout
  try { ({ stdout } = await run('/usr/bin/security', ['find-generic-password', '-w', '-a', browser.account, '-s', browser.service], { signal, timeoutMs })) }
  catch {
    signal?.throwIfAborted()
    throw new LookError('needs_permission', `无法读取登录钥匙串中的“${browser.service}”，不能解密 ${beforeChinese(label)}的 Cookie。如果出现钥匙串窗口，请选择“始终允许”后重试；不使用这个浏览器的 Cookie 时，请从 download.cookiesFromBrowser 中删除它。`)
  }
  const password = String(stdout ?? '').trim()
  if (!password) throw new LookError('needs_permission', `钥匙串项目「${browser.service}」为空，无法解密 ${beforeChinese(label)}的 Cookie`)
  return password
}

function decryptValue(row, key, version) {
  const encrypted = Buffer.from(row.encrypted_value ?? [])
  if (!encrypted.length) return typeof row.value === 'string' && row.value ? row.value : undefined
  if (encrypted.subarray(0, 3).toString('latin1') !== 'v10') return undefined
  let plain
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, IV)
    plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()])
  } catch { return undefined } // 填充不对：密钥与这条 Cookie 不匹配，计入无法解密的条数。
  if (version >= HOST_HASH_VERSION) {
    // 前 32 字节应是 host_key 的 SHA-256；不一致说明密钥不对。
    if (!plain.subarray(0, 32).equals(createHash('sha256').update(row.host_key).digest())) return undefined
    plain = plain.subarray(32)
  }
  return plain.toString('utf8')
}

const chromiumExpires = value => (value > 0n ? (Number(value / 1000000n) - CHROMIUM_EPOCH_OFFSET_SECONDS) * 1000 : 0)
const denied = error => error.code === 'EPERM' || error.code === 'EACCES'

/** records 中有没有 hosts 里某个网站未过期的登录 Cookie（expires 为 0 是会话 Cookie）。 */
function signedIn(records, hosts, now) {
  return records.some(record => (record.expires === 0 || record.expires > now) && hosts.some(host => domainOverlaps(record.host, host)) && loginCookie(record))
}

function loginCookie(record) {
  const domain = record.host.toLowerCase().replace(/^\./, '')
  const site = Object.keys(LOGIN_COOKIES).find(name => domain === name || domain.endsWith('.' + name))
  return site ? LOGIN_COOKIES[site].includes(record.name) : true
}

function domainOverlaps(hostKey, host) {
  const domain = hostKey.toLowerCase().replace(/^\./, ''), target = host.toLowerCase()
  return domain === target || domain.endsWith('.' + target) || target.endsWith('.' + domain)
}
