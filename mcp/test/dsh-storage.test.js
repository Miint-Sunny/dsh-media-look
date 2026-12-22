import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, rename, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createScreenStore } from '../../lib/look/screen.js'
import { tempDir } from '../../test/support/temp-dir.js'

// 宿主只提供注册接口，实际走插件入口、路径校验、账本和读写器。
const sharpUrl = pathToFileURL(createRequire(import.meta.url).resolve('sharp')).href
const hook = registerHooks({
  resolve(id, context, next) {
    if (id === 'sharp') return { url: sharpUrl, shortCircuit: true }
    const peers = { '@deepseek-ai/dsh-tools': 'export const defineTool = x => x', '@deepseek-ai/dsh-credentials': 'export const credentialRef = x => x' }
    if (Object.hasOwn(peers, id)) return { url: 'data:text/javascript,' + encodeURIComponent(peers[id]), shortCircuit: true }
    return next(id, context)
  },
})
const { apply } = await import('../../lib/index.js')
// 入口用到图片时才加载 sharp，所以钩子留到这个文件的测试跑完。
after(() => hook.deregister())

async function host(t, dir, config, services = {}) {
  const dispose = [], routes = new Map(), tools = new Map()
  const old = process.env.MEDIA_LOOK_HOME
  process.env.MEDIA_LOOK_HOME = dir
  t.after(async () => {
    for (const close of dispose.reverse()) await close?.()
    if (old === undefined) delete process.env.MEDIA_LOOK_HOME
    else process.env.MEDIA_LOOK_HOME = old
  })
  await writeFile(join(dir, 'config.json'), JSON.stringify({ offlineOnly: true, router: { power: 'ac' }, keysFile: join(dir, 'fixture.values'), ...config }))
  await apply({
    workingDirectory: { ensure: async () => dir },
    get: name => services[name],
    provide(name, service) { services[name] = service },
    effect(fn) { dispose.push(fn()) },
    tools: { register(tool) { tools.set(tool.name, tool) } }, on() {}, logger: { warn() {} }, fiber: services.fiber ?? { restart: async () => {} },
    inject(deps, fn) {
      if (deps.includes('connection')) fn({ connection: { fetch: { register: route => routes.set(route.path, route) } } })
    },
  }, {})
  async function call(name, body) {
    const path = '/api/media-look.' + name
    const response = await routes.get(path).fetch(new Request('http://localhost' + path, {
      headers: { host: 'localhost' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    }))
    assert.equal(response.status, 200)
    return response.json()
  }
  return { service: services.mediaLens, call, tools }
}

test('加载时拒绝符号链接缓存根，设置页无法越过校验读取账本', async t => {
  const dir = await tempDir('look-dsh-root-')
  await mkdir(join(dir, 'other'))
  await symlink('other', join(dir, 'cache'))
  await assert.rejects(host(t, dir, {}), /缓存目录不能是符号链接/)
})

test('缓存父目录别名改指后，缓存与用量仍使用已核对的目录', async t => {
  const dir = await realpath(await tempDir('look-dsh-parent-'))
  const alias = join(dir, 'alias')
  await mkdir(join(dir, 'a'))
  await symlink('a', alias)
  const { service, call } = await host(t, dir, { cache: { dir: join(alias, 'cache') } })
  await assert.rejects(service.download({ url: 'https://b23.tv/test' }), /offlineOnly/)
  const date = (await call('settings')).status.usage.days[0].date
  await mkdir(join(dir, 'b/cache/usage'), { recursive: true })
  await writeFile(join(dir, 'b/cache/usage', date + '.json'), '{"minutes":17,"yuan":0}')
  await unlink(alias)
  await symlink('b', alias)
  await service.cache.put('fixture', 42)
  assert.equal((await call('settings')).status.usage.days[0].minutes, 0)
  assert.equal(JSON.parse(await readFile(join(dir, 'a/cache/entries/fixture.json'))).value, 42)
})

test('默认下载目录使用缓存父目录的真实路径', async t => {
  const dir = await realpath(await tempDir('look-dsh-download-'))
  await mkdir(join(dir, 'a'))
  await symlink('a', join(dir, 'alias'))
  const command = join(dir, 'download.cjs')
  await writeFile(command, `#!${process.execPath}
    const args = process.argv
    if (args.includes('--dump-single-json')) console.log(JSON.stringify({duration:2,filesize:4}))
    else {
      const file = args[args.indexOf('-o')+1].replace('%(ext)s','mp4')
      require('node:fs').writeFileSync(file,'test')
      console.log(file)
    }`, { mode: 0o700 })
  const { service } = await host(t, dir, { offlineOnly: false, cache: { dir: join(dir, 'alias/cache') }, download: { command } })
  const result = await service.download({ url: 'https://b23.tv/test' })
  assert.ok(result.path.startsWith(join(dir, 'a/downloads/')))
  assert.equal(await readFile(result.path, 'utf8'), 'test')
})

for (const change of ['save', 'restore']) {
  test(change + ' 开启仅本地处理后，先前的设置请求不再探测网络', async t => {
    const dir = await tempDir('look-dsh-status-')
    const started = Promise.withResolvers(), resume = Promise.withResolvers()
    const requests = []
    t.mock.method(globalThis, 'fetch', async (_url, options) => { requests.push(options.method); return new Response() })
    let first = true
    const llm = { async listConfigurableProviders() {
      if (first) { first = false; started.resolve(); await resume.promise }
      return []
    } }
    const { call } = await host(t, dir, { offlineOnly: false, dsh: { keySource: 'file' } }, { llm })
    const pending = call('settings')
    await started.promise
    if (change === 'restore') await writeFile(join(dir, 'config.json.prev'), '{"offlineOnly":true}')
    const saved = await call(change, { changes: { offlineOnly: true }, force: true })
    resume.resolve()
    const late = await pending
    assert.equal(saved.values.offlineOnly, true)
    assert.deepEqual(requests, [])
    assert.equal(late.status.environment.online, null)
  })
}

test('只加载插件也执行首轮清理，直接使用服务后仍定期清理', async t => {
  const dir = await realpath(await tempDir('look-dsh-maintenance-'))
  const root = join(dir, 'cache')
  const old = new Date(Date.now() - 48 * 3600000)
  const store = createScreenStore({ dir: join(root, 'screens'), now: () => old.getTime() })
  async function expired() {
    const file = await store.path()
    await writeFile(file, 'fixture')
    await utimes(file, old, old)
    await utimes(dirname(file), old, old)
    return file
  }
  const first = await expired()
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const { service } = await host(t, dir, { download: { cleanupIntervalSeconds: 60 } })
  async function checkRemoved(file, periodic = false) {
    t.mock.timers.tick(30000)
    const deadline = Date.now() + 3000
    while (existsSync(file) && Date.now() < deadline) {
      await new Promise(resolve => setImmediate(resolve))
      // 截图删完时首轮还可能在清理 ZIP，未结束的一轮不会重入。
      if (periodic) t.mock.timers.tick(60000)
    }
    assert.equal(existsSync(file), false)
  }
  await checkRemoved(first)
  await assert.rejects(service.download({ url: 'https://b23.tv/test' }), /offlineOnly/)
  await checkRemoved(await expired(), true)
  assert.equal(existsSync(join(root, 'look-tmp')), false)
})

test('连续保存只安排一次重载，延迟期间启动查看时等调用结束', async t => {
  const dir = await realpath(await tempDir('look-dsh-reload-'))
  const target = join(dir, 'clip.wav')
  await writeFile(target, 'fixture')
  let restarts = 0
  const { tools, service, call } = await host(t, dir, { allowedRoots: [dir] }, {
    fiber: { async restart() { restarts++ } },
  })
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  service.withMediaSession = async () => { started.resolve(); await release.promise; throw Error('fixture') }
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  for (const limit of [2, 3]) await call('save', { changes: { 'cloud.maxCostPerDay': limit }, force: true })
  const pending = tools.get('look').execute({ target }, { signal: new AbortController().signal })
  await started.promise
  t.mock.timers.tick(300)
  const early = restarts
  release.resolve()
  await pending
  t.mock.timers.tick(2500)
  assert.equal(early, 0)
  assert.equal(restarts, 1)
})

for (const active of [true, false]) test('首轮调度保留换入的普通目录，已开始查看=' + active, { skip: process.platform !== 'darwin' }, async t => {
  const dir = await realpath(await tempDir('look-dsh-replaced-'))
  const cache = join(dir, 'cache'), root = join(cache, 'look-tmp')
  await mkdir(root, { recursive: true })
  const old = new Date(Date.now() - 48 * 3600000)
  const marker = await createScreenStore({ dir: join(cache, 'screens'), now: () => old.getTime() }).path()
  await writeFile(marker, 'expired')
  await utimes(marker, old, old)
  await utimes(dirname(marker), old, old)
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const { tools } = await host(t, dir, { allowedRoots: [dir] })
  if (active) {
    const target = join(dir, 'test.txt')
    await writeFile(target, 'fixture')
    await tools.get('look').execute({ target }, { signal: new AbortController().signal })
    assert.ok((await readdir(root)).some(name => name.startsWith('host-')))
  }
  await rename(root, root + '-original')
  const outside = join(root, 'host-2147483000-Xx1199', 'outside.txt')
  await mkdir(dirname(outside), { recursive: true })
  await writeFile(outside, 'keep')
  await utimes(outside, old, old)
  await utimes(dirname(outside), old, old)
  t.mock.timers.tick(30000)
  const deadline = Date.now() + 5000
  while (existsSync(marker) && Date.now() < deadline) await new Promise(done => setImmediate(done))
  assert.equal(existsSync(marker), false)
  assert.equal(await readFile(outside, 'utf8'), 'keep')
})

for (const change of ['save', 'restore']) {
  test(change + ' 写盘后快照尚未返回时，旧设置请求不能联网', async t => {
    const dir = await tempDir('look-dsh-after-write-')
    const first = Promise.withResolvers(), written = Promise.withResolvers()
    const resumeRead = Promise.withResolvers(), finishWrite = Promise.withResolvers()
    const requests = []
    t.mock.method(globalThis, 'fetch', async (_url, options) => { requests.push(options.method); return new Response() })
    let count = 0
    const llm = { async listConfigurableProviders() {
      count++
      if (count === 1) { first.resolve(); await resumeRead.promise }
      else if (count === 3) { written.resolve(); await finishWrite.promise }
      return []
    } }
    const { call } = await host(t, dir, { offlineOnly: false, dsh: { keySource: 'file' } }, { llm })
    const pending = call('settings')
    await first.promise
    if (change === 'restore') await writeFile(join(dir, 'config.json.prev'), '{"offlineOnly":true}')
    const writing = call(change, { changes: { offlineOnly: true }, force: true })
    let late
    try {
      await Promise.race([written.promise, writing])
      assert.equal(JSON.parse(await readFile(join(dir, 'config.json'))).offlineOnly, true)
      resumeRead.resolve()
      late = await pending
    } finally { resumeRead.resolve(); finishWrite.resolve() }
    assert.equal((await writing).values.offlineOnly, true)
    assert.deepEqual(requests, [])
    assert.equal(late.status.environment.online, null)
  })
}

for (const name of ['look', 'look_zoom']) test(name + ' 普通图片附件保存中取消不交付引用', async t => {
  const dir = await realpath(await tempDir('look-dsh-image-'))
  const target = join(dir, 'sample.png')
  const { default: sharp } = await import(sharpUrl)
  await sharp({ create: { width: 128, height: 64, channels: 3, background: 'white' } }).png().toFile(target)
  const controller = new AbortController()
  let saves = 0
  const { tools } = await host(t, dir, { offlineOnly: false }, {
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
    attachments: {
      imageLimits: { maxImagesPerMessage: 10 },
      async saveImages(images) {
        saves++
        controller.abort()
        return images.map(() => ({ attachmentId: 'fixture' }))
      },
    },
  })
  const agent = { session: { requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture' } }) } }
  const args = name === 'look' ? { target } : { target, at: '@0,0,1,1' }
  await assert.rejects(tools.get(name).execute(args, { agent, signal: controller.signal }), { name: 'AbortError' })
  assert.equal(saves, 1)
})

for (const change of ['save', 'restore']) test(change + ' 发布成功后备份读取失败仍只重载一次并返回刷新提示', async t => {
  const dir = await realpath(await tempDir('look-dsh-committed-'))
  const file = join(dir, 'config.json')
  let restarts = 0
  const { call } = await host(t, dir, { offlineOnly: false }, { fiber: { async restart() { restarts++ } } })
  await writeFile(file + '.prev', '{"offlineOnly":true}')
  const read = fs.readFile
  const mock = t.mock.method(fs, 'readFile', async (path, ...args) => {
    if (path === file + '.prev' && JSON.parse(await read(file, 'utf8')).offlineOnly) {
      throw Object.assign(Error('模拟写后读取失败'), { code: 'EIO' })
    }
    return read(path, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = await call(change, { changes: { offlineOnly: true }, force: true }).catch(e => e)
  assert.equal(JSON.parse(await read(file, 'utf8')).offlineOnly, true)
  t.mock.timers.tick(350)
  assert.equal(restarts, 1)
  assert.equal(result.ok, true)
  assert.equal(result.snapshotWarning, true)
  assert.equal(result.applied.dsh, 'now')
  assert.equal(result.values, undefined)
})

test('DSH 下一次调用重建守卫也不信任已改指的截图目录', { skip: process.platform === 'win32' }, async t => {
  const dir = await realpath(await tempDir('look-output-dsh-'))
  const other = join(dir, 'other'), root = join(dir, 'cache/screens')
  await mkdir(other)
  const target = join(other, 'other.txt')
  await writeFile(target, 'outside')
  const { tools } = await host(t, dir, { allowedRoots: [] })
  const look = () => tools.get('look').execute({ target }, { signal: new AbortController().signal })
  assert.equal((await look()).code, 'outside_roots')
  await rename(root, root + '-old')
  await symlink(other, root)
  assert.equal((await look()).code, 'outside_roots')
})
