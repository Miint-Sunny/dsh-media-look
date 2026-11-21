import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import Schema from '@deepseek-ai/schemastery'
import { createSettings } from '../../lib/look/settings.js'
import { registerRoutes } from '../../lib/routes.js'

/** 最小的 React：函数组件按在树里的位置保存 hooks；DSH 组件库的组件换成带原样属性的占位节点（类型写成 ui:组件名）。
 * render 渲染到没有新的状态变化、也没有在途请求为止，返回由 {type, props, children} 和字符串组成的树。 */
function createReact(inflight) {
  const Fragment = Symbol('Fragment')
  const instances = new Map(), effects = []
  let current, dirty = false
  const slot = init => { const hooks = current.hooks, index = current.index++; return (hooks[index] ??= init()) }
  const changed = (before, after) => !before || before.length !== after.length || before.some((item, index) => !Object.is(item, after[index]))
  const React = {
    Fragment,
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useState(initial) {
      const state = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      state.set ??= next => { state.value = typeof next === 'function' ? next(state.value) : next; dirty = true }
      return [state.value, state.set]
    },
    useEffect(effect, deps) {
      const state = slot(() => ({}))
      if (changed(state.deps, deps)) { state.deps = deps; effects.push(() => { state.cleanup?.(); state.cleanup = effect() }) }
    },
    useCallback(fn, deps) {
      const state = slot(() => ({}))
      if (changed(state.deps, deps)) { state.deps = deps; state.fn = fn }
      return state.fn
    },
  }
  function expand(node, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (Array.isArray(node)) return node.flatMap((child, index) => expand(child, `${path}.${index}`))
    if (typeof node !== 'object') return [String(node)]
    const { type, props } = node
    const here = `${path}/${props.key ?? ''}:${typeof type === 'function' ? type.name : String(type)}`
    if (type === Fragment) return expand(props.children, here)
    if (typeof type !== 'function') return [{ type, props, children: expand(props.children, here) }]
    if (!instances.has(here)) instances.set(here, { hooks: [] })
    const outer = current
    current = instances.get(here); current.index = 0
    try { return expand(type(props), here) } finally { current = outer }
  }
  async function render(element) {
    for (let round = 0; round < 50; round++) {
      dirty = false
      const tree = expand(element, '')
      while (effects.length) effects.shift()()
      do await new Promise(resolve => setImmediate(resolve)); while (!dirty && inflight() > 0)
      if (!dirty) return tree
    }
    throw Error('配置页渲染 50 轮后仍在变化')
  }
  return { React, render }
}

const nodes = tree => tree.flatMap(node => (typeof node === 'string' ? [] : [node, ...nodes(node.children)]))
const textOf = node => (typeof node === 'string' ? node : node.children.map(textOf).join(''))
const byClass = (tree, type, className) => nodes(tree).filter(node => node.type === type && node.props.className === className)

/** 执行 lib/client.js 的正式注册：React 是上面的最小实现，组件库是占位节点，fetch 由调用方给出。
 * @returns {{render:Function,element:Function,slots:Map<string,Function>,translate:(locale:'zh'|'en')=>{dictionary:object,t:Function}}} */
async function loadClient({ fetch, inflight = () => 0 } = {}) {
  const { React, render } = createReact(inflight)
  const window = { localStorage: { getItem: () => null, setItem: () => {} } }
  const document = { head: { appendChild: () => {} }, createElement: () => ({ dataset: {}, remove: () => {} }) }
  let loaded
  window.__ModuleLoader__ = { load: module => { loaded = module } }
  runInNewContext(await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8'), { window, document, fetch })
  const ui = new Proxy({}, { get: (_, name) => (typeof name === 'string' ? 'ui:' + name : undefined) })
  const plugin = loaded.factory(name => ({ react: React, '@deepseek-ai/dsh-client-ui-primitives': ui })[name])
  const slots = new Map()
  let dictionaries
  plugin.apply({
    locale: { register: (_namespace, value) => { dictionaries = value } },
    effect: callback => { callback() },
    slots: {
      register: (slot, component) => { slots.set(slot.name + ':' + slot.key, component) },
      inject: (_name, factory) => { const result = factory(); if (result?.[Symbol.iterator]) [...result] },
    },
  })
  const translate = locale => {
    const dictionary = dictionaries[locale]
    const t = (key, params = {}) => {
      assert.ok(Object.hasOwn(dictionary, key), `${locale} 词典缺少 ${key}`)
      return dictionary[key].replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '')
    }
    return { dictionary, t }
  }
  return { render, element: React.createElement, slots, translate }
}

/** 打开配置页：页面是 lib/client.js 的正式注册，接口是 lib/routes.js 和临时数据目录里的 createSettings，只有运行状态 status 由测试直接给出；
 * 没给 layoutIdleSeconds 时按 ocr.layout.idleSeconds 的默认值 300。 */
async function openPage(t, { status, cordis = {}, platform = 'darwin', arch = 'arm64', config, locale = 'zh' }) {
  const dir = await mkdtemp(join(tmpdir(), 'look-config-page-'))
  t.after(async () => { await chmod(join(dir, '.media-look'), 0o700).catch(() => {}); await rm(dir, { recursive: true, force: true }) })
  const data = join(dir, '.media-look'), file = join(data, 'config.json')
  await mkdir(data, { recursive: true })
  if (config) await writeFile(file, JSON.stringify(config))
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: data }, Schema, cordis, platform, arch })
  const handlers = new Map(), warnings = []
  registerRoutes({ fetch: { register: route => { handlers.set(route.path, route.fetch); return () => handlers.delete(route.path) } } }, {
    settings, status: async () => ({ home: dir, dataDir: data, platform, layoutIdleSeconds: 300, ...status }), progress: () => ({}), openFile: async () => {},
    saved: () => ({ dsh: 'now', keys: false }), logger: { warn: message => warnings.push(message) },
  })
  let pending = 0
  const fetch = async (url, init = {}) => {
    pending++
    try {
      const response = await handlers.get('/' + url)(new Request('http://127.0.0.1/' + url, { ...init, headers: { ...init.headers, host: '127.0.0.1' } }))
      const body = await response.json()
      return { ok: response.ok, status: response.status, headers: response.headers, json: async () => body }
    } finally { pending-- }
  }
  const client = await loadClient({ fetch, inflight: () => pending })
  const { dictionary, t: tr } = client.translate(locale)
  const element = client.element(client.slots.get('plugins.bundle.config:@miint-sunny/dsh-media-look'), { view: 'page', t: tr })
  return { render: () => client.render(element), file, data, warnings, dictionary }
}

/** 「文字识别（OCR）」组里本机引擎的状态行、首选引擎的选择和下面的说明。 */
function ocrEngines(tree, dictionary) {
  const group = byClass(tree, 'section', 'dml-group').find(section => textOf(section.children[0]) === dictionary['route.ocr'])
  assert.ok(group, '页面上有「文字识别（OCR）」组')
  const facts = byClass(group.children, 'dl', 'dml-facts-list')
  const choice = byClass(group.children, 'div', 'dml-cloud dml-engine-choice')[0]
  const control = nodes(group.children).find(node => node.type === 'ui:SegmentedControl' && node.props.label === dictionary['route.layoutEngine'])
  const hints = byClass(group.children, 'p', 'dml-hint')
  return {
    rows: facts.length ? facts[0].children.map(row => row.children.map(textOf)) : undefined,
    control, note: choice && textOf(byClass(choice.children, 'p', 'dml-hint dml-cloud-note')[0]),
    hint: hints.length ? textOf(hints.at(-1)) : undefined,
  }
}
const formOf = tree => nodes(tree).find(node => node.type === 'ui:SettingsForm')
const ALL = { paddle: true, 'paddle-vl': true, lighton: true }
/** 本机引擎下面的说明，版面引擎空闲 idle 后释放内存。 */
const enginesHint = idle => `PaddleOCR-VL-1.6 每页通常需要 5–10 秒，第一页另需约 5 秒启动；运行时约占 5 GB 内存，闲置 ${idle}后释放。LightOnOCR-3 每页通常需要 20–40 秒。未安装时，安装步骤和下载清单见插件说明。本页只显示状态，不会自动下载。`

test('两个版面引擎都装了：三行已安装，出现首选引擎的选择；选 LightOnOCR-3 后保存写成 [lighton, paddle-vl]，选回文件里的首选不算修改', async t => {
  // 文件里只写了一个引擎：选回它时页面恢复文件里的写法，不把另一个引擎补进去。
  const page = await openPage(t, { status: { engines: ALL, layoutEngines: ['paddle-vl'] }, config: { ocr: { layout: { runLocation: 'local', engines: ['paddle-vl'] } } } })
  let tree = await page.render()
  let ocr = ocrEngines(tree, page.dictionary)
  assert.deepEqual(ocr.rows, [['PaddleOCR（文字行识别）', '已安装'], ['PaddleOCR-VL-1.6（版面解析）', '已安装'], ['LightOnOCR-3（版面解析）', '已安装']])
  assert.equal(ocr.control.props.value, 'paddle-vl')
  assert.deepEqual(Array.from(ocr.control.props.options, option => option.label), ['PaddleOCR-VL-1.6', 'LightOnOCR-3'])
  assert.equal(ocr.control.props.disabled, false)
  assert.equal(ocr.note, '首选引擎未安装或解析失败时，改用另一个。')
  assert.equal(ocr.hint, enginesHint('5 分钟'))
  assert.equal(formOf(tree).props.state.dirty, false)

  ocr.control.props.onChange('lighton')
  tree = await page.render()
  assert.equal(ocrEngines(tree, page.dictionary).control.props.value, 'lighton')
  assert.equal(formOf(tree).props.state.dirty, true)
  ocrEngines(tree, page.dictionary).control.props.onChange('paddle-vl')
  tree = await page.render()
  assert.equal(formOf(tree).props.state.dirty, false, '选回文件里的首选不算修改')

  ocrEngines(tree, page.dictionary).control.props.onChange('lighton')
  formOf(await page.render()).props.onSave()
  tree = await page.render()
  assert.deepEqual(JSON.parse(await readFile(page.file, 'utf8')), { ocr: { layout: { runLocation: 'local', engines: ['lighton', 'paddle-vl'] } } })
  assert.equal(ocrEngines(tree, page.dictionary).control.props.value, 'lighton')
  assert.equal(formOf(tree).props.state.dirty, false)
  assert.match(textOf(byClass(tree, 'div', 'dml-banner')[0]), /^已保存。/)
})

test('只装了一个版面引擎或都没装：状态照实写，不出现首选引擎的选择，说明不变', async t => {
  for (const engines of [
    { paddle: true, 'paddle-vl': true, lighton: false },
    { paddle: true, 'paddle-vl': false, lighton: true },
    { paddle: false, 'paddle-vl': false, lighton: false },
  ]) {
    const page = await openPage(t, { status: { engines, layoutEngines: ['paddle-vl', 'lighton'] } })
    const ocr = ocrEngines(await page.render(), page.dictionary)
    const state = ok => (ok ? '已安装' : '未安装')
    assert.deepEqual(ocr.rows, [['PaddleOCR（文字行识别）', state(engines.paddle)], ['PaddleOCR-VL-1.6（版面解析）', state(engines['paddle-vl'])], ['LightOnOCR-3（版面解析）', state(engines.lighton)]])
    assert.equal(ocr.control, undefined, JSON.stringify(engines))
    assert.equal(ocr.hint, enginesHint('5 分钟'))
  }
})

test('本机引擎的说明按 status.layoutIdleSeconds 写释放时间：能被 60 整除时写分钟，否则写秒', async t => {
  for (const [seconds, idle] of [[300, '5 分钟'], [60, '1 分钟'], [90, '90 秒'], [45, '45 秒']]) {
    const page = await openPage(t, { status: { engines: ALL, layoutIdleSeconds: seconds } })
    assert.equal(ocrEngines(await page.render(), page.dictionary).hint, enginesHint(idle), String(seconds))
  }
})

test('英文界面的本机引擎说明同样按 status.layoutIdleSeconds 写释放时间', async t => {
  const hint = idle => `PaddleOCR-VL-1.6 usually takes 5–10 seconds per page, plus about 5 seconds to start on the first page; while running it uses about 5 GB of memory and releases it after ${idle} idle. LightOnOCR-3 usually takes 20–40 seconds per page. To install an engine, see the steps and download list in the plugin description. This page shows status only and never downloads.`
  for (const [seconds, idle] of [[300, '5 min'], [120, '2 min'], [45, '45 s']]) {
    const page = await openPage(t, { locale: 'en', status: { engines: ALL, layoutIdleSeconds: seconds } })
    assert.equal(ocrEngines(await page.render(), page.dictionary).hint, hint(idle), String(seconds))
  }
})

test('Intel Mac：本机引擎只留文字行识别一行，写明不支持本机版面解析，没有首选引擎的选择；Windows 不显示本机引擎', async t => {
  const intel = await openPage(t, { arch: 'x64', status: { engines: ALL, layoutEngines: ['paddle-vl', 'lighton'] } })
  const ocr = ocrEngines(await intel.render(), intel.dictionary)
  assert.deepEqual(ocr.rows, [['PaddleOCR（文字行识别）', '已安装']])
  assert.equal(ocr.control, undefined)
  assert.equal(ocr.hint, 'Intel Mac 不支持本机版面解析：PaddleOCR-VL-1.6 和 LightOnOCR-3 需要 Apple 芯片。版面解析按「运行位置」使用云端。')
  const windows = await openPage(t, { platform: 'win32', status: { engines: ALL } })
  const cloudOnly = ocrEngines(await windows.render(), windows.dictionary)
  assert.equal(cloudOnly.rows, undefined)
  assert.equal(cloudOnly.control, undefined)
})

test('开着「仅本地处理」：顶部写明云端设置暂不生效，首选引擎照常能选', async t => {
  const page = await openPage(t, { status: { engines: ALL }, config: { offlineOnly: true } })
  const tree = await page.render()
  assert.ok(byClass(tree, 'div', 'dml-banner').some(banner => textOf(banner) === '已开启「仅本地处理」：云端设置保留原值，但暂不生效。'))
  const ocr = ocrEngines(tree, page.dictionary)
  assert.equal(ocr.control.props.disabled, false)
  assert.equal(ocr.note, '首选引擎未安装或解析失败时，改用另一个。')
})

test('首选引擎由 DSH 配置覆盖：显示覆盖的值，控件变灰，下面写明在 DSH 的配置中修改', async t => {
  const page = await openPage(t, { status: { engines: ALL }, cordis: { ocr: { layout: { engines: ['lighton', 'paddle-vl'] } } } })
  const ocr = ocrEngines(await page.render(), page.dictionary)
  assert.equal(ocr.control.props.value, 'lighton')
  assert.equal(ocr.control.props.disabled, true)
  assert.equal(ocr.note, '由 DSH 配置覆盖，请在 DSH 的配置中修改。')
})

test('保存失败：表单写「未保存」和原因，选择留在刚选的那一项，修复后再保存写入文件', async t => {
  const page = await openPage(t, { status: { engines: ALL } })
  let tree = await page.render()
  ocrEngines(tree, page.dictionary).control.props.onChange('lighton')
  await chmod(page.data, 0o500)
  formOf(await page.render()).props.onSave()
  tree = await page.render()
  const form = formOf(tree).props
  assert.equal(form.state.failed, true)
  assert.equal(form.labels.saveFailed, '未保存：内部错误，详情见 DSH 日志')
  assert.match(page.warnings.join('\n'), /EACCES/)
  assert.equal(ocrEngines(tree, page.dictionary).control.props.value, 'lighton')
  assert.equal(form.state.dirty, true)
  await chmod(page.data, 0o700)
  form.onSave()
  await page.render()
  assert.deepEqual(JSON.parse(await readFile(page.file, 'utf8')).ocr.layout.engines, ['lighton', 'paddle-vl'])
})

test('英文界面的本机引擎和首选引擎有对应的文字', async t => {
  const page = await openPage(t, { locale: 'en', status: { engines: ALL } })
  const ocr = ocrEngines(await page.render(), page.dictionary)
  assert.deepEqual(ocr.rows.map(row => row[0]), ['PaddleOCR (text lines)', 'PaddleOCR-VL-1.6 (layout)', 'LightOnOCR-3 (layout)'])
  assert.equal(ocr.control.props.label, 'Preferred layout engine')
  assert.deepEqual(Array.from(ocr.control.props.options, option => option.label), ['PaddleOCR-VL-1.6', 'LightOnOCR-3'])
  assert.equal(ocr.note, page.dictionary['route.layoutEngineHint'])
  const intel = await openPage(t, { locale: 'en', arch: 'x64', status: { engines: ALL } })
  assert.equal(ocrEngines(await intel.render(), intel.dictionary).hint, intel.dictionary['route.layoutIntel'])
})

test('卡片的「读取方式」写出版面解析用的引擎：PaddleOCR-VL-1.6（本机）', async () => {
  const client = await loadClient()
  const look = { v: 1, head: { type: 'PDF', parts: ['paper.pdf'] }, read: [{ stage: 'layout', engines: [{ id: 'PaddleOCR-VL', cloud: false }], pages: 2 }] }
  for (const [locale, expected] of [['zh', 'PaddleOCR-VL-1.6（本机） · 2 页'], ['en', 'PaddleOCR-VL-1.6 (local) · Pages: 2']]) {
    const { dictionary, t } = client.translate(locale)
    const tree = await client.render(client.element(client.slots.get('tool.call.toolview:look_zoom'), {
      toolName: 'look_zoom', callId: 'call-1', phase: 'result', block: { meta: { look }, content: [], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: true, toggle: () => {} }), t, home: '/fixture',
    }))
    const row = byClass(tree, 'li', 'dml-step').find(step => textOf(step.children[0]) === dictionary['read.layout'])
    assert.equal(textOf(row.children[1]), expected, locale)
  }
})
