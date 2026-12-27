import { nextCall } from './fixtures/tool-call.js'
import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { GUIDE } from '../../lib/look/guide.js'
import { lazyRuntime } from '../server.js'

const server = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.js')
const modulePreload = fileURLToPath(new URL('./fixtures/module-log-preload.mjs', import.meta.url))

/** keep 为 true 时停止后保留数据目录，dir 给出时沿用这个数据目录（模拟同一用户重启入口）；nodeArgs 放在 server.js 前面传给 node。 */
async function start({ allowedRoots = dir => [dir], dir: existing, keep = false, config = {}, configText, env = {}, nodeArgs = [] } = {}) {
  const dir = existing ?? await realpath(await mkdtemp(join(tmpdir(), 'media-look-e2e-')))
  await writeFile(join(dir, 'config.json'), configText ?? JSON.stringify({ mcp: { allowedRoots: allowedRoots(dir) }, deniedPaths: [], ...config }))
  await writeFile(join(dir, 'a.png'), await sharp({ create: { width: 640, height: 480, channels: 3, background: '#4477aa' } }).png().toBuffer())
  const child = spawn(process.execPath, [...nodeArgs, server], { cwd: dir, env: { ...process.env, MEDIA_LOOK_HOME: dir, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const lines = []
  const waiting = new Map()
  let buffer = ''
  child.stdout.on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line.trim()) continue
      lines.push(line)
      const message = JSON.parse(line)
      waiting.get(message.id)?.(message)
    }
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  let nextId = 1
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => reject(Error(`${method} 没有回应；stderr：${stderr}`)), 60000)
    waiting.set(id, message => { clearTimeout(timer); resolve(message) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n')
  let stopping
  const stop = () => stopping ??= (async () => {
    const code = child.exitCode ?? await new Promise(resolve => { child.once('exit', resolve); child.stdin.end() })
    if (!keep) await rm(dir, {recursive:true,force:true})
    return code
  })()
  return { request, notify, stop, lines, dir, stderr: () => stderr }
}

test('MCP 入口：列工具、看图、放大，坏位置报错，stdout 只有协议', async t => {
  const mcp = await start()
  t.after(mcp.stop)
  const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  assert.equal(init.result.serverInfo.name, 'media-look')
  // 使用说明作为服务器说明交给客户端，客户端放进模型的系统提示。
  assert.equal(init.result.instructions, GUIDE)
  mcp.notify('notifications/initialized')

  const list = await mcp.request('tools/list', {})
  assert.deepEqual(list.result.tools.map(tool => tool.name).sort(), ['look', 'look_fetch', 'look_find', 'look_zoom'])
  for (const tool of list.result.tools) assert.equal(tool.outputSchema, undefined)
  for (const tool of list.result.tools) assert.match(tool.description, /网页/)
  // K-O01：视频网站链接用 look 看过之后，look_zoom 和 look_find 仍用原链接作为 target，不让模型改传缓存路径。
  for (const [name, wording] of [['look_zoom', /之后仍用原链接作为 target/], ['look_find', /仍用原链接/]]) assert.match(list.result.tools.find(tool => tool.name === name).description, wording)

  for (const name of ['look', 'look_zoom']) {
    const schema = list.result.tools.find(tool => tool.name === name).inputSchema
    assert.deepEqual(schema.properties.assist.enum, ['ocr', 'layout', 'cloud'])
    assert.ok(!schema.required.includes('assist'))
  }
  const look = await mcp.request('tools/call', { name: 'look', arguments: { target: 'a.png' } })
  assert.equal(look.result.content[0].type, 'text')
  assert.match(look.result.content[0].text, /640×480/)
  assert.equal(look.result.content[1].type, 'image')
  assert.equal(look.result.content[1].mimeType, 'image/png')
  assert.equal(look.result.structuredContent, undefined)
  assert.notEqual(look.result.isError, true)

  const zoom = await mcp.request('tools/call', { name: 'look_zoom', arguments: { target: 'a.png', at: '@0.5,0,0.5,0.5' } })
  assert.equal(zoom.result.content[1].type, 'image')
  assert.deepEqual(zoom.result.content[1]._meta, { 'codex/imageDetail': 'original' })

  const bad = await mcp.request('tools/call', { name: 'look_zoom', arguments: { target: 'a.png', at: '@2,0,1,1' } })
  assert.equal(bad.result.isError, true)
  assert.match(bad.result.content[0].text, /无法识别位置写法/)

  assert.equal(await mcp.stop(), 0)
  for (const line of mcp.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0')
})

test('MCP 配置无效时仍可列出四个工具，工具说明修复方法，改好后同一进程可查看图片', async t => {
  const mcp = await start({ configText: '{' })
  t.after(mcp.stop)
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'config', version: '1' } })
  mcp.notify('notifications/initialized')
  const call = (name, args = {}) => mcp.request('tools/call', { name, arguments: { target: 'a.png', ...args } })
  assert.equal((await mcp.request('tools/list', {})).result.tools.length, 4)
  for (const text of ['{', '{"mcp":{"waitSecond":40}}', '{"router":{"runLocation":"invalid"}}', '{"router.runLocation":"local","mcp.allowedRoots":["~/Documents"]}']) {
    await writeFile(join(mcp.dir, 'config.json'), text)
    const replies = await Promise.all([call('look'), call('look_zoom', { at: 'p1' }), call('look_find', { query: 'x' }), call('look_fetch')])
    const messages = replies.map(({ result }) => {
      assert.equal(result.isError, true)
      return result.content[0].text
    })
    assert.equal(new Set(messages).size, 1)
    assert.match(messages[0], /config\.json.*[\s\S]*修复/)
    if (text.includes('router.runLocation')) assert.match(messages[0], /router\.runLocation.*mcp\.allowedRoots.*嵌套/)
    assert.equal(existsSync(join(mcp.dir, 'cache')), false)
  }
  await writeFile(join(mcp.dir, 'config.json'), JSON.stringify({ mcp: { allowedRoots: [mcp.dir] } }))
  assert.match((await call('look')).result.content[0].text, /640×480/)
  assert.equal(await mcp.stop(), 0)
})

test('MCP 入口：只列工具时不加载处理媒体的部分、不建临时目录，第一次调用才加载，退出时删掉临时目录', async t => {
  const scratch = await realpath(await tempDir('look-lazy-'))
  const modules = join(scratch, 'modules.txt')
  const tmp = join(scratch, 'tmp')
  await mkdir(tmp)
  await writeFile(modules, '')
  const mcp = await start({ nodeArgs: ['--import', modulePreload], env: { MEDIA_LOOK_TEST_MODULES: modules, TMPDIR: tmp } })
  t.after(mcp.stop)
  const loaded = async () => (await readFile(modules, 'utf8')).split('\n').filter(Boolean)
  const scratchDirs = async () => (await readdir(tmp)).filter(name => name.startsWith('media-look-'))
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  mcp.notify('notifications/initialized')
  assert.equal((await mcp.request('tools/list', {})).result.tools.length, 4)

  const idle = await loaded()
  assert.ok(idle.some(url => url.endsWith('/mcp/server.js')), '记录里应有入口本身')
  assert.ok(!idle.some(url => url.endsWith('/mcp/runtime.js')), '只列工具时不应加载 runtime.js')
  assert.ok(!idle.some(url => url.includes('/node_modules/sharp/')), '只列工具时不应加载 sharp')
  assert.deepEqual(await scratchDirs(), [])

  const look = await mcp.request('tools/call', { name: 'look', arguments: { target: 'a.png' } })
  assert.notEqual(look.result.isError, true)
  assert.match(look.result.content[0].text, /640×480/)
  const used = await loaded()
  assert.ok(used.some(url => url.endsWith('/mcp/runtime.js')))
  assert.ok(used.some(url => url.includes('/node_modules/sharp/')))
  assert.equal((await scratchDirs()).length, 1)

  assert.equal(await mcp.stop(), 0)
  assert.deepEqual(await scratchDirs(), [])
})

test('MCP 入口：处理媒体的部分起不来时照常应答，调用返回错误、stderr 写明原因，下一次调用重新加载', async t => {
  const dir = await realpath(await tempDir('look-broken-'))
  // a.png 是文件，缓存目录建在它下面必然失败。
  const mcp = await start({ dir, config: { cache: { dir: join(dir, 'a.png', 'cache') } } })
  t.after(mcp.stop)
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  mcp.notify('notifications/initialized')
  assert.equal((await mcp.request('tools/list', {})).result.tools.length, 4)
  for (let attempt = 1; attempt <= 2; attempt++) {
    const look = await mcp.request('tools/call', { name: 'look', arguments: { target: 'a.png' } })
    assert.equal(look.result.isError, true)
    assert.equal(mcp.stderr().match(/处理媒体的部分没能启动/g)?.length, attempt)
  }
  assert.equal(await mcp.stop(), 0)
})

test('lazyRuntime：同时到达的调用共用一次加载；加载失败不留结果，下一次调用重新加载', async () => {
  let loads = 0
  const runtime = lazyRuntime(async () => {
    loads++
    if (loads === 1) throw new Error('第一次加载失败')
    return { service: { look: async args => `look ${args.target}`, zoom: async () => 'zoom', find: async () => 'find', fetch: async () => 'fetch' } }
  })
  assert.equal(runtime.pending(), undefined)
  await assert.rejects(runtime.service.look({ target: 'a.png' }), /第一次加载失败/)
  assert.equal(runtime.pending(), undefined)
  assert.equal(runtime.current(), undefined)
  assert.deepEqual(await Promise.all([runtime.service.look({ target: 'a.png' }), runtime.service.zoom({}), runtime.service.find({}), runtime.service.fetch({})]), ['look a.png', 'zoom', 'find', 'fetch'])
  assert.equal(loads, 2)
  assert.ok(runtime.current())
})

test('MCP 入口：现做的无声测试片能 look，返回宫格图', { skip: !existsSync('/opt/homebrew/bin/ffmpeg') }, async t => {
  const mcp = await start()
  t.after(mcp.stop)
  const video = join(mcp.dir, 'clip.mp4')
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=10', '-pix_fmt', 'yuv420p', video])
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  mcp.notify('notifications/initialized')
  const look = await mcp.request('tools/call', { name: 'look', arguments: { target: 'clip.mp4' } })
  assert.notEqual(look.result.isError, true, look.result.content[0].text)
  assert.match(look.result.content[0].text, /【视频】0:03｜320×240｜没有声音/)
  assert.equal(look.result.content[1].type, 'image')
  assert.equal(look.result.content[1].mimeType, 'image/jpeg')
  assert.equal(await mcp.stop(), 0)
})

test('MCP 入口：末帧的计划时间取整后越过最后一帧，look 仍返回宫格图', { skip: !existsSync('/opt/homebrew/bin/ffmpeg') }, async t => {
  const mcp = await start()
  t.after(mcp.stop)
  // 12 fps、0.5 秒的片子末帧在 5/12≈0.41667 秒；计划时间取整到毫秒是 0.417，ffmpeg 从这里取不到帧，退出码 234。
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=0.5:size=320x240:rate=12', '-pix_fmt', 'yuv420p', join(mcp.dir, 'tail.mp4')])
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  mcp.notify('notifications/initialized')
  const look = await mcp.request('tools/call', { name: 'look', arguments: { target: 'tail.mp4' } })
  assert.notEqual(look.result.isError, true, look.result.content[0].text)
  assert.equal(look.result.content[1].type, 'image')
  assert.equal(await mcp.stop(), 0)
})

test('MCP 入口：允许目录不含缓存时，先看过别的文件，之后的截图仍能用 look_zoom 放大', async t => {
  const mcp = await start({ allowedRoots: dir => [join(dir, 'files')] })
  t.after(mcp.stop)
  await mkdir(join(mcp.dir, 'files'))
  await writeFile(join(mcp.dir, 'files', 'b.png'), await sharp({ create: { width: 320, height: 240, channels: 3, background: '#aa7744' } }).png().toBuffer())
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  mcp.notify('notifications/initialized')
  const first = await mcp.request('tools/call', { name: 'look', arguments: { target: join(mcp.dir, 'files', 'b.png') } })
  assert.notEqual(first.result.isError, true, first.result.content[0].text)
  // 截图目录在入口第一次检查路径之后才出现：这里按 screen.js 的存储格式放一张图，不真截屏。
  const shot = join(mcp.dir, 'cache', 'screens', '1-test', 'screenshot.png')
  await mkdir(dirname(shot), { recursive: true })
  await writeFile(shot, await sharp({ create: { width: 640, height: 400, channels: 3, background: '#778899' } }).png().toBuffer())
  const zoom = await mcp.request('tools/call', { name: 'look_zoom', arguments: { target: shot, at: '@0.5,0,0.5,0.5' } })
  assert.notEqual(zoom.result.isError, true, zoom.result.content[0].text)
  assert.equal(await mcp.stop(), 0)
})

test('MCP 入口：允许目录不含数据目录时，解压出的 ZIP 条目和下载目录里的文件仍能按「下一步」查看', async t => {
  const mcp = await start({ allowedRoots: dir => [join(dir, 'files')] })
  t.after(mcp.stop)
  const files = join(mcp.dir, 'files')
  await mkdir(files)
  await writeFile(join(files, 'b.png'), await sharp({ create: { width: 320, height: 240, channels: 3, background: '#aa7744' } }).png().toBuffer())
  execFileSync('/usr/bin/zip', ['-q', '-0', join(files, 'pack.zip'), 'b.png'], { cwd: files })
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  mcp.notify('notifications/initialized')
  const text = message => message.result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
  const zoomed = await mcp.request('tools/call', { name: 'look_zoom', arguments: { target: join(files, 'pack.zip'), at: 'item1' } })
  assert.notEqual(zoomed.result.isError, true, text(zoomed))
  const extracted = text(zoomed).split('\n').filter(line=>line.includes('look_zoom(')).map(nextCall).find(call=>call?.target.includes('/zip-entries/'))?.target
  assert.ok(extracted, text(zoomed))
  const follow = await mcp.request('tools/call', { name: 'look_zoom', arguments: { target: extracted, at: '@0,0,0.5,0.5' } })
  assert.notEqual(follow.result.isError, true, text(follow))
  // 下载的视频在 cache.dir 同级的 downloads 目录里，音视频结果的「下一步」直接引用它；这里放一张图代替，不真下载。
  const downloaded = join(mcp.dir, 'downloads', 'clip.png')
  await mkdir(dirname(downloaded), { recursive: true })
  await writeFile(downloaded, await sharp({ create: { width: 320, height: 240, channels: 3, background: '#335577' } }).png().toBuffer())
  const fromDownloads = await mcp.request('tools/call', { name: 'look_zoom', arguments: { target: downloaded, at: '@0,0,0.5,0.5' } })
  assert.notEqual(fromDownloads.result.isError, true, text(fromDownloads))
  assert.equal(await mcp.stop(), 0)
})

test('MCP 入口：重启后，上一个进程解压出的 ZIP 条目仍能按「下一步」查看', async t => {
  const allowedRoots = dir => [join(dir, 'files')]
  const first = await start({ allowedRoots, keep: true })
  t.after(() => rm(first.dir, { recursive: true, force: true }))
  const files = join(first.dir, 'files')
  await mkdir(files)
  await writeFile(join(files, 'b.png'), await sharp({ create: { width: 320, height: 240, channels: 3, background: '#aa7744' } }).png().toBuffer())
  execFileSync('/usr/bin/zip', ['-q', '-0', join(files, 'pack.zip'), 'b.png'], { cwd: files })
  const text = message => message.result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
  const ready = async mcp => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
    mcp.notify('notifications/initialized')
  }
  await ready(first)
  const zoomed = await first.request('tools/call', { name: 'look_zoom', arguments: { target: join(files, 'pack.zip'), at: 'item1' } })
  const extracted = text(zoomed).split('\n').filter(line=>line.includes('look_zoom(')).map(nextCall).find(call=>call?.target.includes('/zip-entries/'))?.target
  assert.ok(extracted, text(zoomed))
  assert.equal(await first.stop(), 0)
  const second = await start({ allowedRoots, dir: first.dir, keep: true })
  t.after(second.stop)
  await ready(second)
  const follow = await second.request('tools/call', { name: 'look_zoom', arguments: { target: extracted, at: '@0,0,0.5,0.5' } })
  assert.notEqual(follow.result.isError, true, text(follow))
  assert.equal(await second.stop(), 0)
})

for (const [ending, cacheDir] of [['完成', undefined], ['完成', '~/custom-cache'], ['取消', 'relative-cache']]) {
  test(`TM-001 返工：MCP 后台下载临时目录和 Cookie 拒读，${ending}清理（${cacheDir ?? '默认缓存'}）`,
    { timeout: 120000, skip: process.platform === 'win32' || !existsSync('/opt/homebrew/bin/ffmpeg') }, async t => {
      const home = await realpath(await mkdtemp(join(tmpdir(), 'look-private-download-')))
      let mcp
      t.after(async () => { try { await mcp?.stop() } finally { await rm(home, { recursive: true, force: true }) } })
      const secret = 'fixture-temp-tm001'
      const original = join(home, 'synthetic-cookie.txt'), command = join(home, 'fake-yt-dlp.mjs')
      await writeFile(original, `example.test\tFALSE\t/\tFALSE\t0\tsession\t${secret}\n`)
      await writeFile(command, `#!${process.execPath}\n` + await readFile(new URL('./fixtures/paused-yt-dlp.mjs', import.meta.url), 'utf8'), { mode: 0o700 })
      await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x120:rate=4', '-pix_fmt', 'yuv420p', join(home, 'fixture.mp4')])
      mcp = await start({ dir: home, keep: true, env: { HOME: home }, config: {
        mcp: { allowedRoots: ['~'], waitSeconds: 0.01 },
        ...(cacheDir ? { cache: { dir: cacheDir } } : {}),
        download: { command, cookiesFile: original }, router: { power: 'ac' },
      } })
      await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'private-download', version: '1' } })
      mcp.notify('notifications/initialized')
      const look = target => mcp.request('tools/call', { name: 'look', arguments: { target } })
      const text = response => response.result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
      const target = 'https://www.bilibili.com/video/BVsynthetic/'
      assert.match(text(await look(target)), /后台运行中/)
      const marker = await eventually(async () => {
        try { return JSON.parse(await readFile(join(home, 'download-copy.json'), 'utf8')) }
        catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error }
      })
      const copy = marker.cookie, jobDir = dirname(copy), tmpRoot = dirname(jobDir)
      const expectedCache = join(home, cacheDir === '~/custom-cache' ? 'custom-cache' : cacheDir ?? 'cache')
      assert.equal(tmpRoot, join(expectedCache, 'tmp'))
      assert.equal((await stat(jobDir)).mode & 0o777, 0o700)
      assert.equal((await stat(copy)).mode & 0o777, 0o600)
      assert.equal(await readFile(copy, 'utf8'), await readFile(original, 'utf8'))
      const metadata = JSON.parse(await readFile(join(home, 'metadata-copy.json'), 'utf8'))
      assert.equal(existsSync(dirname(metadata.cookie)), false, '元信息探测用完的 Cookie 目录应已清理')
      const alias = join(home, 'copy-alias.txt'), dirAlias = join(home, 'job-alias')
      await symlink(copy, alias)
      await symlink(jobDir, dirAlias)
      const results = []
      for (const path of [original, tmpRoot, jobDir, copy, alias, dirAlias]) results.push(await look(path))
      if (ending === '完成') {
        await writeFile(join(home, 'release-download'), '')
        const finished = await eventually(async () => { const result = await look(target); return /后台运行中/.test(text(result)) ? null : result })
        assert.notEqual(finished.result.isError, true, text(finished))
        assert.match(text(finished), /没有声音/)
        assert.ok(finished.result.content.some(item => item.type === 'image'), '内部临时快照和抽帧必须仍能使用')
      }
      assert.equal(await mcp.stop(), 0)
      assert.equal(existsSync(jobDir), false, '完成或取消后不能留下下载 Cookie 副本')
      assert.deepEqual(await readdir(tmpRoot), [])
      assert.ok(results.every(result => result.result.isError === true && /禁止读取/.test(text(result))),
        '登记原件、临时根、任务目录、副本及真实符号链接别名均应拒读：' + JSON.stringify(results.map(result => ({ denied: result.result.isError === true, leaked: text(result).includes(secret) }))))
      assert.ok(results.every(result => !text(result).includes(secret)), 'Cookie 值不能进入 MCP 内容块')
    })
}

async function eventually(check) {
  const until = Date.now() + 60000
  while (Date.now() < until) {
    const value = await check()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw Error('等待合成下载状态超时')
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('/opt/homebrew/bin/ffmpeg', args, { stdio: 'ignore' })
    child.on('exit', code => code === 0 ? resolve() : reject(Error(`ffmpeg 退出码 ${code}`)))
  })
}

test('MCP 首次工具结果提示忽略的字段，不重复提示或显示字段值', async t => {
  const mcp = await start({ config: { web: { newerKey: 'fixture-hidden-value' } } })
  t.after(mcp.stop)
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'config', version: '1' } })
  mcp.notify('notifications/initialized')
  const run = async () => (await mcp.request('tools/call', { name: 'look', arguments: { target: 'a.png' } })).result
  const first = await run()
  assert.notEqual(first.isError, true)
  assert.match(first.content[0].text, /忽略.*web\.newerKey/)
  assert.doesNotMatch(first.content[0].text, /fixture-hidden-value/)
  assert.doesNotMatch((await run()).content[0].text, /newerKey/)
})

test('MCP 即使获准访问数据目录也不能读取或改写上传许可',async t=>{
  const mcp=await start({config:{offlineOnly:true}})
  t.after(mcp.stop)
  const target=join(mcp.dir,'private','upload-consent.json'),source=join(mcp.dir,'sample.txt')
  await mkdir(dirname(target),{recursive:true})
  const record=JSON.stringify({version:1,choices:{'gemini https://fixture.example':'local'}})
  await writeFile(target,record)
  await writeFile(source,'fixture')
  await mcp.request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}})
  mcp.notify('notifications/initialized')
  for(const [name,args] of [['look',{target}],['look_zoom',{target,at:'sec1'}],['look_find',{target,query:'local'}],['look_fetch',{target:source,saveTo:target}]]){
    const {result}=await mcp.request('tools/call',{name,arguments:args})
    assert.equal(result.isError,true,name)
    assert.match(result.content[0].text,/deniedPaths/,name)
    assert.doesNotMatch(result.content[0].text,/fixture\.example/)
  }
  assert.equal(await readFile(target,'utf8'),record)
})
