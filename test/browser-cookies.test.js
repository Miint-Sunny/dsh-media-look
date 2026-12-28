import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { KEYCHAIN, PASSWORDS, binaryCookies, browserFixture, chromiumTime } from './support/browser-fixture.js'
import { cookieSources, detectCookieSource, exportBrowserCookies, parseBinaryCookies } from '../lib/browser-cookies.js'

const NOW = Date.UTC(2026, 11, 4)
const DAY = 86400000
const HOSTS = ['www.bilibili.com', 'bilibili.com', 'b23.tv']
const ORDER = ['ego lite:日常', 'chrome', 'safari', 'edge']
const LOGIN = { host: '.bilibili.com', name: 'SESSDATA', value: 'a1b2%2C1796000000%2Cc3d4*b1', httpOnly: 1 }
const VISITOR = { host: '.bilibili.com', name: 'buvid3', value: 'visitor' }
const states = result => result.checks.map(check => [check.label, check.state])

/** 用假钥匙串导出：按命令里的钥匙串项目返回对应的假密钥；keychain 换成会失败的函数时模拟拒绝授权。 */
function exporter(paths, workDir, { keychain = async args => ({ stdout: `${PASSWORDS[Object.keys(KEYCHAIN).find(key => KEYCHAIN[key].slice(1).join(' ') === args.join(' '))]}\n` }) } = {}) {
  const calls = [], file = join(workDir, 'cookies.txt')
  const run = async (command, args, options) => { calls.push([command, ...args]); assert.equal(options.timeoutMs, 900000); return keychain(args) }
  const exportFrom = async (source, extra = {}) => {
    const { chosen } = await detectCookieSource({ sources: cookieSources(source, 'darwin'), hosts: HOSTS, workDir, now: NOW, paths })
    assert.ok(chosen, `${source} 有登录 Cookie`)
    return exportBrowserCookies({ check: chosen, file, workDir, hosts: HOSTS, run, timeoutMs: 900000, now: NOW, platform: 'darwin', ...extra })
  }
  return { calls, file, exportFrom }
}

test('download.cookiesFromBrowser 写一个或按顺序写几个浏览器：ego lite、chrome、edge、safari 由插件读取，其他浏览器名只能单独写，原样交给 yt-dlp', () => {
  assert.deepEqual(cookieSources('', 'darwin'), [])
  assert.deepEqual(cookieSources(['  ', ''], 'darwin'), [])
  assert.deepEqual(cookieSources('Ego Lite: 日常 ', 'darwin'), [{ browser: 'ego lite', profile: '日常' }])
  assert.deepEqual(cookieSources(ORDER, 'darwin'), [{ browser: 'ego lite', profile: '日常' }, { browser: 'chrome', profile: '' }, { browser: 'safari', profile: '' }, { browser: 'edge', profile: '' }])
  assert.deepEqual(cookieSources('chrome:Profile 1', 'darwin'), [{ browser: 'chrome', profile: 'Profile 1' }])
  assert.deepEqual(cookieSources('firefox', 'darwin'), [{ browser: 'yt-dlp', value: 'firefox' }])
  assert.deepEqual(cookieSources('chrome', 'win32'), [{ browser: 'yt-dlp', value: 'chrome' }])
  assert.throws(() => cookieSources(['ego lite', 'firefox'], 'darwin'), /按顺序检测只支持 ego lite、chrome、edge、safari：firefox/)
  assert.throws(() => cookieSources(['chrome', 'edge'], 'win32'), /download\.cookiesFromBrowser：只有 macOS 支持按顺序检测多个浏览器/)
  assert.throws(() => cookieSources('ego lite', 'linux'), /ego lite 只支持 macOS/)
  assert.throws(() => cookieSources('safari:工作', 'darwin'), /safari 不接受个人资料名称/)
  assert.throws(() => cookieSources(['chrome', 'Chrome '], 'darwin'), /重复的一项：Chrome/)
  assert.throws(() => cookieSources(['chrome', null], 'darwin'), /每一项都必须是字符串/)
})

test('按顺序检测：只有访客 Cookie 的 ego lite 不算，使用第一个有登录 Cookie 的 Chrome，之后的浏览器不再检查；全部检查时照实写每一个', async () => {
  const { paths, workDir } = await browserFixture({ ego: { cookies: [VISITOR] }, chrome: { cookies: [LOGIN] }, safari: { cookies: [LOGIN] } })
  const sources = cookieSources(ORDER, 'darwin')
  const first = await detectCookieSource({ sources, hosts: HOSTS, workDir, now: NOW, paths })
  assert.deepEqual(states(first), [['ego lite「日常」', 'no_login_cookie'], ['Chrome「默认」', 'login_cookie']])
  assert.equal(first.chosen.label, 'Chrome「默认」')
  const all = await detectCookieSource({ sources, hosts: HOSTS, workDir, now: NOW, paths, all: true })
  assert.deepEqual(states(all), [['ego lite「日常」', 'no_login_cookie'], ['Chrome「默认」', 'login_cookie'], ['Safari', 'login_cookie'], ['Edge', 'not_installed']])
  assert.equal(all.chosen.label, 'Chrome「默认」')
})

test('过期的登录 Cookie 和其他网站的登录 Cookie 都不算；不写名称时检查最近使用的个人资料；找不到个人资料、没有权限和读不了的文件照实写', async t => {
  const { paths, workDir } = await browserFixture({
    ego: { profileDir: 'Profile 2', cookies: [{ ...LOGIN, expires: chromiumTime(NOW - 1000) }] },
    chrome: { cookies: [{ host: '.example.com', name: 'SESSDATA', value: 'x' }, VISITOR] },
    safari: { cookies: [LOGIN] },
  })
  const sources = cookieSources(['ego lite', 'ego lite:不存在', 'chrome', 'edge'], 'darwin')
  const result = await detectCookieSource({ sources, hosts: HOSTS, workDir, now: NOW, paths, all: true })
  assert.deepEqual(states(result), [['ego lite「Codex」', 'no_login_cookie'], ['ego lite「不存在」', 'no_profile'], ['Chrome「默认」', 'no_login_cookie'], ['Edge', 'not_installed']])
  assert.equal(result.chosen, undefined)
  await writeFile(join(paths.chrome, 'Local State'), '{')
  assert.deepEqual(states(await detectCookieSource({ sources: cookieSources('chrome', 'darwin'), hosts: HOSTS, workDir, now: NOW, paths })), [['Chrome', 'unreadable']])
  if (process.getuid?.() === 0) return t.skip('root 不受文件权限限制')
  await chmod(paths.safari, 0)
  t.after(() => chmod(paths.safari, 0o600))
  assert.deepEqual(states(await detectCookieSource({ sources: cookieSources('safari', 'darwin'), hosts: HOSTS, workDir, now: NOW, paths })), [['Safari', 'denied']])
})

test('Safari 的 Cookie 文件：解析出域名、名称、路径、值、到期时间和标志；文件头不对或记录越界时报错', () => {
  const expires = Date.UTC(2027, 3, 26, 12)
  assert.deepEqual(parseBinaryCookies(binaryCookies([{ ...LOGIN, expires }, { host: 'api.bilibili.com', name: 'h', value: '1', path: '/x', secure: false, expires }])), [
    { host: '.bilibili.com', name: 'SESSDATA', path: '/', value: LOGIN.value, expires, secure: true, httpOnly: true },
    { host: 'api.bilibili.com', name: 'h', path: '/x', value: '1', expires, secure: false, httpOnly: false },
  ])
  assert.throws(() => parseBinaryCookies(Buffer.from('nope')), /不是 Safari 的 Cookie 文件/)
  assert.throws(() => parseBinaryCookies(binaryCookies([LOGIN]).subarray(0, 40)), /页头格式无效/)
})

test('导出 Chrome 的 Cookie：钥匙串读「Chrome Safe Storage」，只解密并导出允许下载的网站的有效 Cookie，文件只有本人可读', async () => {
  const { paths, workDir } = await browserFixture({ chrome: { expires: chromiumTime(NOW + DAY), cookies: [
    LOGIN,
    { host: 'api.bilibili.com', name: 'host_only', value: 'h1', secure: 0 },
    { host: '.b23.tv', name: 'b23', value: 'v' },
    { host: '.bilibili.com', name: 'session', value: 's', expires: 0n },
    { host: '.example.com', name: 'other_site', value: 'must-not-export' },
    { host: '.bilibili.com', name: 'expired', value: 'old', expires: chromiumTime(NOW - 1000) },
    { host: '.bilibili.com', name: 'unsafe', value: 'has space' },
  ] } })
  const { calls, file, exportFrom } = exporter(paths, workDir)
  assert.deepEqual(await exportFrom('chrome'), { count: 4 })
  assert.deepEqual(calls, [KEYCHAIN.chrome])
  const day = Math.floor((NOW + DAY) / 1000)
  const lines = (await readFile(file, 'utf8')).split('\n')
  assert.equal(lines[0], '# Netscape HTTP Cookie File')
  assert.deepEqual(lines.slice(1).filter(Boolean).sort(), [
    `#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t${day}\tSESSDATA\t${LOGIN.value}`,
    `.b23.tv\tTRUE\t/\tTRUE\t${day}\tb23\tv`,
    '.bilibili.com\tTRUE\t/\tTRUE\t0\tsession\ts',
    `api.bilibili.com\tFALSE\t/\tFALSE\t${day}\thost_only\th1`,
  ])
  assert.equal((await stat(file)).mode & 0o777, 0o600)
})

test('导出 Safari 的 Cookie：不读取钥匙串，只导出允许下载的网站的未过期 Cookie', async () => {
  const expires = NOW + DAY
  const { paths, workDir } = await browserFixture({ safari: { cookies: [{ ...LOGIN, expires }, { host: '.example.com', name: 'other_site', value: 'x', expires }, { ...VISITOR, expires: NOW - 1000 }] } })
  const { calls, file, exportFrom } = exporter(paths, workDir)
  assert.deepEqual(await exportFrom('safari'), { count: 1 })
  assert.deepEqual(calls, [])
  assert.equal(await readFile(file, 'utf8'), `# Netscape HTTP Cookie File\n#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t${Math.floor(expires / 1000)}\tSESSDATA\t${LOGIN.value}\n`)
})

test('允许下载的网站的 Cookie 一条都解不开时报错（其他网站的能解开也一样），不写出 Cookie 文件', async () => {
  const { paths, workDir } = await browserFixture({ ego: { cookies: [{ ...LOGIN, password: 'another-key' }, { host: '.example.com', name: 'other_site', value: 'x' }] } })
  const { file, exportFrom } = exporter(paths, workDir)
  await assert.rejects(exportFrom('ego lite:日常'), error => error.code === 'bad_config' && /ego lite「日常」的 Cookie 无法解密：钥匙串项目「ego safe storage」/.test(error.message))
  await assert.rejects(stat(file), { code: 'ENOENT' })
})

test('钥匙串拒绝或超时时报需要授权，写明钥匙串项目和「始终允许」；不在 macOS 上不导出', async () => {
  const { paths, workDir } = await browserFixture({ edge: { cookies: [LOGIN] } })
  const { calls, exportFrom } = exporter(paths, workDir, { keychain: async () => { throw Object.assign(Error('User canceled'), { exitCode: 128 }) } })
  await assert.rejects(exportFrom('edge'), error => error.code === 'needs_permission' && /^无法读取登录钥匙串中的“Microsoft Edge Safe Storage”，不能解密 Edge「默认」的 Cookie/.test(error.message) && /始终允许/.test(error.message))
  assert.deepEqual(calls, [KEYCHAIN.edge])
  await assert.rejects(exportFrom('edge', { platform: 'linux' }), error => error.code === 'bad_config' && /macOS/.test(error.message))
  assert.equal(calls.length, 1)
})

test('1050 个允许下载的主机仍能识别登录并只导出匹配项', async () => {
  const { paths, workDir } = await browserFixture({ chrome: { cookies: [LOGIN, { host: '.other.invalid', name: 'other', value: 'omit' }] } })
  const hosts = [...Array.from({ length: 1049 }, (_, i) => 'host' + i + '.example.com'), 'www.bilibili.com']
  const result = await detectCookieSource({ sources: cookieSources('chrome', 'darwin'), hosts, workDir, now: NOW, paths })
  assert.equal(result.checks[0].state, 'login_cookie')
  const out = exporter(paths, workDir)
  await out.exportFrom('chrome', { hosts })
  const data = await readFile(out.file, 'utf8')
  assert.match(data, /SESSDATA/)
  assert.doesNotMatch(data, /other.invalid/)
})
