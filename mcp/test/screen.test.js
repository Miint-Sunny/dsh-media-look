import { nextCall } from './fixtures/tool-call.js'
import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { parseHTML } from 'linkedom'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createPathGuard } from '../../lib/look/paths.js'
import { createLookService } from '../../lib/look/service.js'
import { createScreen, createScreenStore, parseScreenTarget } from '../../lib/look/screen.js'

const STATE = {
  screenCapture: true,
  self: 1,
  displays: [{ id: 1, main: true }, { id: 2, main: false }],
  windows: [
    { id: 101, pid: 11, app: 'ZCode', name: 'screen.test.js', width: 1200, height: 800 },
    { id: 102, pid: 12, app: 'Finder', name: 'media-look', width: 900, height: 600 },
    { id: 103, pid: 13, app: '备忘录', name: undefined, width: 700, height: 500 },
  ],
}

/** 执行客户端插件的正式注册；React 和 UI 只提供禁止渲染的占位，DOM 仅供样式 effect 使用。 */
async function clientRegistration(t) {
  const { window, document } = parseHTML('<html><head></head><body></body></html>')
  let loaded
  window.__ModuleLoader__ = { load: module => { loaded = module } }
  runInNewContext(await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8'), { window, document })
  const noRender = new Proxy({}, { get: () => () => { throw Error('注册测试不执行 React 渲染') } })
  const plugin = loaded.factory(name => {
    if (name === 'react' || name === '@deepseek-ai/dsh-client-ui-primitives') return noRender
    throw Error('未声明的客户端依赖：' + name)
  })
  const locales = new Map(), slots = [], disposers = []
  t.after(() => { for (const dispose of disposers.reverse()) dispose?.() })
  plugin.apply({
    locale: { register: (namespace, dictionaries) => { locales.set(namespace, dictionaries); return () => locales.delete(namespace) } },
    effect: callback => { disposers.push(callback()) },
    slots: {
      register: (slot, component) => { slots.push({ ...slot, component }); return () => {} },
      inject: (_name, factory) => {
        const result = factory()
        if (result?.[Symbol.iterator]) disposers.push(...result)
        else disposers.push(result)
      },
    },
  })
  return { locales, slots }
}

/** 注入的子进程：osascript 返回状态，screencapture 往最后一个参数写一张真的 PNG。 */
function fakeRun(overrides = {}) {
  const captures = []
  const run = async (command, args, options) => {
    if (command === '/usr/bin/osascript') {
      const state = typeof overrides.state === 'function' ? await overrides.state() : overrides.state ?? STATE
      return { stdout: JSON.stringify(state), stderr: '' }
    }
    if (command === '/usr/sbin/screencapture') {
      captures.push([...args])
      const out = args.at(-1)
      await sharp({ create: { width: 800, height: 500, channels: 3, background: '#778899' } }).png().toFile(out)
      return { stdout: '', stderr: '' }
    }
    throw Error('意外的子进程：' + command)
  }
  return { run, captures }
}

async function setup({ allowedRoots, config: overrideConfig, state } = {}) {
  const dir = await realpath(await tempDir('media-look-screen-'))
  const config = createConfig(Schema).resolveConfig({ deniedPaths: [], ...(overrideConfig ?? {}) })
  const guard = createPathGuard({ allowedRoots: allowedRoots ?? [dir], deniedPaths: [], cwd: dir, home: dir, configFile: join(dir, 'config.json') })
  const store = createScreenStore({ dir: join(dir, 'screens'), ttlMs: config.cache.mediaFileTtlHours * 3600000 })
  const { run, captures } = fakeRun({ state })
  const service = createLookService({
    config, guard, sharp, run, jobs: createJobs({ keepMs: 60000 }), tmpDir: dir, waitMs: 40000,
    av: {}, web: undefined, screen: createScreen({ config, run, store, sharp }),
    docs: {}, guardWrite: async path => guard.resolveWritable(path),
  })
  return { dir, service, guard, store, config, captures }
}

test('屏幕和窗口的目标写法', () => {
  assert.deepEqual(parseScreenTarget('screen'), { kind: 'screen', display: 1 })
  assert.deepEqual(parseScreenTarget(' screen:2 '), { kind: 'screen', display: 2 })
  assert.deepEqual(parseScreenTarget('window'), { kind: 'windows' })
  assert.deepEqual(parseScreenTarget('window:12'), { kind: 'window', index: 12 })
  // 不是这几种写法的按路径解析；screen:0、window:x 也不算窗口编号。
  assert.equal(parseScreenTarget('screens'), undefined)
  assert.equal(parseScreenTarget('/tmp/screen'), undefined)
  assert.equal(parseScreenTarget('screen:0'), undefined)
  assert.equal(parseScreenTarget('window:x'), undefined)
  assert.equal(parseScreenTarget('screen 2'), undefined)
})

test('look(target="window") 列出屏幕上的窗口', async () => {
  const { service } = await setup()
  const result = await service.look({ target: 'window' })
  assert.equal(result.title, '【窗口列表】3 个窗口')
  assert.deepEqual(result.material, [
    'window:1｜ZCode｜screen.test.js｜1200×800',
    'window:2｜Finder｜media-look｜900×600',
    'window:3｜备忘录｜（无标题）｜700×500',
  ])
  assert.deepEqual(nextCall(result.next[0]),{name:'look',target:'window:1'})
  assert.deepEqual(result.ui.toc.map(row => row.anchor), ['window:1', 'window:2', 'window:3'])
})

test('look(target="screen") 截主屏：截图进缓存，路径能再放大', async () => {
  const { service, dir } = await setup()
  const result = await service.look({ target: 'screen' })
  assert.equal(result.title, '【屏幕】显示器 1（主屏）｜800×500')
  assert.equal(result.images.length, 1)
  const saved = result.ui.files[0].path
  assert.ok(saved.startsWith(join(dir, 'screens/')) && saved.endsWith('/screenshot.png'))
  assert.ok(result.lines.some(line => line.includes(`截图已保存到 ${saved}`)))
  assert.ok(result.next.some(step => nextCall(step)?.name==='look_zoom' && nextCall(step).target===saved))
  assert.deepEqual(result.ui.read, [{ stage: 'source', route: 'screen' }])
  // 保存的路径走普通图片流程：按区域放大能拿到图。
  const zoomed = await service.zoom({ target: saved, at: '@0,0,0.5,0.5' })
  assert.equal(zoomed.kind, 'image')
  assert.equal(zoomed.images.length, 1)
})

test('屏幕结果的读取路线在卡片注册的中英文词典中有对应文案', async t => {
  const { locales, slots } = await clientRegistration(t)
  const card = slots.find(slot => slot.name === 'tool.call.toolview' && slot.key === 'look')
  const dictionaries = locales.get(card?.locale)
  assert.ok(dictionaries, 'look 卡片必须指向已注册的词典')
  const { service, dir } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [target, route, zh, en] of [
    ['screen', 'screen', '屏幕截图', 'Screen capture'],
    ['window:1', 'window', '窗口截图', 'Window capture'],
    ['window', 'windows', '系统窗口列表', 'System window list'],
  ]) {
    const result = await service.look({ target })
    const source = result.ui.read.find(row => row.stage === 'source')
    assert.equal(source?.route, route, target)
    assert.equal(dictionaries.zh['via.' + source.route], zh, target + ' 中文文案')
    assert.equal(dictionaries.en['via.' + source.route], en, target + ' 英文文案')
  }
})

test('screen:2 选第二块显示器，超出数量报 not_found', async () => {
  const { service, captures } = await setup()
  await service.look({ target: 'screen:2' })
  const args = captures.at(-1)
  assert.deepEqual([args[args.indexOf('-D')], args[args.indexOf('-D') + 1]], ['-D', '2'])
  const failed = await service.look({ target: 'screen:3' })
  assert.equal(failed.kind, 'error')
  assert.equal(failed.code, 'not_found')
})

test('window:2 按窗口编号截取，编号超出报 not_found', async () => {
  const { service, captures } = await setup()
  const result = await service.look({ target: 'window:2' })
  assert.equal(result.title, '【窗口】Finder｜media-look｜800×500')
  const args = captures.at(-1)
  assert.deepEqual([args[args.indexOf('-l')], args[args.indexOf('-l') + 1]], ['-l', '102'])
  assert.ok(args.includes('-o'))
  const failed = await service.look({ target: 'window:4' })
  assert.equal(failed.code, 'not_found')
  assert.match(failed.lines.join(''), /有 3 个可见窗口，没有第 4 个/)
})

test('系统确认有屏幕录制权限时，窗口都没有标题也照常截图', async () => {
  const { service } = await setup({ state: { ...STATE, screenCapture: true, windows: STATE.windows.map(window => ({ ...window, name: undefined })) } })
  const result = await service.look({ target: 'screen' })
  assert.equal(result.title, '【屏幕】显示器 1（主屏）｜800×500')
})

test('系统查询不可用或答否时，能读到其他应用的窗口标题就按有权限处理', async () => {
  for (const screenCapture of [null, false]) {
    const { service } = await setup({ state: { ...STATE, screenCapture } })
    const result = await service.look({ target: 'screen' })
    assert.equal(result.title, '【屏幕】显示器 1（主屏）｜800×500', String(screenCapture))
  }
  // 只有自己（osascript）的窗口有标题不算。
  const own = { ...STATE, screenCapture: false, windows: STATE.windows.map((window, index) => ({ ...window, pid: index ? window.pid : 1, name: index ? undefined : window.name })) }
  const { service } = await setup({ state: own })
  assert.equal((await service.look({ target: 'screen' })).code, 'needs_permission')
})

test('没有屏幕录制权限时报 needs_permission，原因写明设置位置', async () => {
  const { service } = await setup({ state: { ...STATE, screenCapture: false, windows: STATE.windows.map(window => ({ ...window, name: undefined })) } })
  for (const target of ['screen', 'screen:2', 'window', 'window:1']) {
    const failed = await service.look({ target })
    assert.equal(failed.code, 'needs_permission', target)
    assert.match(failed.lines[0], /系统设置 → 隐私与安全性 → 屏幕与系统录音/)
    assert.match(failed.lines[0], /DeepSeek Harness/)
    assert.equal(failed.ui.screen, true, target)
  }
})

test('配置关闭时报错并说明开启位置', async () => {
  const { service } = await setup({ config: { look: { screen: { enabled: false } } } })
  const failed = await service.look({ target: 'screen' })
  assert.equal(failed.code, 'bad_config')
  assert.match(failed.lines[0], /允许查看屏幕和窗口/)
  assert.match(failed.lines[0], /look\.screen\.enabled/)
})

test('屏幕目标不支持 look_zoom、look_find 和 look_fetch', async () => {
  const { service } = await setup()
  assert.equal((await service.zoom({ target: 'screen', at: '@0,0,0.5,0.5' })).code, 'not_yet')
  assert.equal((await service.find({ target: 'screen', query: '文字' })).code, 'not_yet')
  assert.equal((await service.fetch({ target: 'window:1' })).code, 'not_yet')
})

test('会话模型不支持图片输入时保存截图但不附图', async () => {
  const { service } = await setup()
  const result = await service.look({ target: 'screen' }, { images: false })
  assert.equal(result.kind, 'image')
  assert.deepEqual(result.images, [])
  assert.match(result.lines.join(''), /不支持图片输入/)
  assert.ok(result.ui.files[0].path.endsWith('/screenshot.png'))
})

test('截图缓存到保留期后清理，别的名字不动', async () => {
  const dir = await realpath(await tempDir('media-look-screenstore-'))
  const clock = Date.now(), hour = 3_600_000
  const store = createScreenStore({ dir, ttlMs: hour, now: () => clock })
  const old = await store.path()
  await writeFile(old, 'x')
  const past = new Date(clock - 2 * hour)
  await utimes(old, past, past); await utimes(dirname(old), past, past)
  const recent = await store.path()
  await writeFile(recent, 'x')
  await store.cleanup()
  await assert.rejects(readFile(old))
  assert.equal(await readFile(recent, 'utf8'), 'x')
  // 清理不认识的条目留在原地。
  const other = join(dir, 'keep-me')
  await writeFile(other, 'x')
  await store.cleanup()
  assert.equal(await readFile(other, 'utf8'), 'x')
  await rm(dir, { recursive: true, force: true })
})

test('仅探测屏幕、窗口和窗口清单时不截取、不保存、不交付画面', async () => {
  const { service, captures, store } = await setup()
  for (const target of ['screen', 'screen:2', 'window:3', 'window']) {
    const result = await service.look({ target, dryRun: true })
    assert.deepEqual(captures, [])
    assert.equal(result.kind, 'probe')
    assert.deepEqual(result.images, [])
    await assert.rejects(realpath(store.dir), { code: 'ENOENT' })
  }
})
