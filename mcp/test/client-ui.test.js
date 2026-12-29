import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import Schema from '@deepseek-ai/schemastery'
import { createUploads } from '../../lib/look/uploads.js'
import { createIo } from '../../lib/io.js'
import { createSettings } from '../../lib/look/settings.js'
import { socialCookieStatus } from '../../lib/look/web/social-sites.js'
import { registerRoutes } from '../../lib/routes.js'
import { resultText } from '../../lib/look/render.js'
import { lookMeta } from '../../lib/look/meta.js'

/** 最小的 React：函数组件按在树里的位置保存 hooks；DSH 组件库的组件换成带原样属性的占位节点（类型写成 ui:组件名）。
 * render 渲染到没有新的状态变化、也没有在途请求为止，返回由 {type, props, children} 和字符串组成的树。 */
function createReact(inflight, changedState) {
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
      state.set ??= next => { state.value = typeof next === 'function' ? next(state.value) : next; dirty = true; changedState?.() }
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
async function loadClient({ fetch, inflight = () => 0, visibility, changedState, writeClipboard } = {}) {
  const { React, render } = createReact(inflight, changedState)
  const window = { localStorage: { getItem: () => null, setItem: () => {} } }
  let css = ''
  const document = Object.assign(visibility ?? {}, {
    head: { appendChild: node => { if (typeof node?.textContent === 'string') css += node.textContent } },
    createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
  })
  let loaded
  window.__ModuleLoader__ = { load: module => { loaded = module } }
  runInNewContext(await readFile(new URL('../../lib/client.js', import.meta.url), 'utf8'), { window, document, fetch, AbortController, Date, setTimeout, clearTimeout, setInterval, clearInterval })
  const ui = new Proxy({}, { get: (_, name) => (name === 'writeClipboard' ? writeClipboard : typeof name === 'string' ? 'ui:' + name : undefined) })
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
  return { render, element: React.createElement, slots, translate, css }
}

/** 打开配置页：页面是 lib/client.js 的正式注册，接口是 lib/routes.js 和临时数据目录里的 createSettings，只有运行状态 status 由测试直接给出；
 * 没给 layoutIdleSeconds 时按 ocr.layout.idleSeconds 的默认值 300。keys 是密钥文件的内容；cloud 是 DSH「模型」页的状态，给了才有（像 DSH 入口），writeDshKeys 记下写进 DSH 凭据库的修改。 */
async function openPage(t, { status, withUploads = false, cordis = {}, platform = 'darwin', arch = 'arm64', config, keys, cloud, writeDshKeys, locale = 'zh' }) {
  const dir = await mkdtemp(join(tmpdir(), 'look-config-page-'))
  t.after(async () => { await chmod(join(dir, '.media-look'), 0o700).catch(() => {}); await rm(dir, { recursive: true, force: true }) })
  const data = join(dir, '.media-look'), file = join(data, 'config.json')
  await mkdir(data, { recursive: true })
  if (config) await writeFile(file, JSON.stringify(config))
  const keysFile = join(data, 'private', 'keys.env')
  if (keys !== undefined) { await mkdir(join(data, 'private'), { recursive: true }); await writeFile(keysFile, keys) }
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: data }, Schema, cordis, platform, arch, ...(cloud ? { readCloud: async () => cloud, writeDshKeys } : {}) })
  let uploads
  if (withUploads) {
    const resolved = await settings.resolved()
    uploads = createUploads({ config: resolved, io: createIo(resolved), resolveBaseURL: async (_, url) => url })
    const [row] = await uploads.recipients()
    await uploads.settings(settings).save({ version: (await settings.read()).version, changes: {
      uploadConsent: { [row.key]: { expected: 'ask', value: 'allow' } },
    } })
  }
  const handlers = new Map(), warnings = []
  registerRoutes({ fetch: { register: route => { handlers.set(route.path, route.fetch); return () => handlers.delete(route.path) } } }, {
    settings: uploads?.settings(settings) ?? settings, status: async () => ({ uploads: await uploads?.recipients(), home: dir, dataDir: data, platform, layoutIdleSeconds: 300, social: socialCookieStatus(status?.cookies ?? []), ...status }), progress: () => ({}), openFile: async () => {},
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
  const element = client.element(client.slots.get('plugins.bundle.config:dsh-media-look'), { view: 'page', t: tr })
  return { render: () => client.render(element), file, data, keysFile, warnings, dictionary, uploads }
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
    // 本机引擎一块里的说明，不含组开头和开关下面的。
    hints: byClass(byClass(group.children, 'div', 'dml-engines')[0]?.children ?? [], 'p', 'dml-hint').map(textOf),
  }
}
const formOf = tree => nodes(tree).find(node => node.type === 'ui:SettingsForm')
/** 页面上标题为 title 的一组。 */
const groupOf = (tree, title) => byClass(tree, 'section', 'dml-group').find(section => textOf(section.children[0]) === title)
/** 放在属性里、没在树里展开的元素（菜单项）的文字。 */
const elementText = node => (node === null || node === undefined || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : Array.isArray(node) ? node.map(elementText).join('') : elementText(node.props?.children))
/** 「API 密钥」组：密钥来源的分段按钮和下面的说明。 */
function keySourceOf(tree, dictionary) {
  const group = groupOf(tree, dictionary['route.keys'])
  assert.ok(group, '页面上有「API 密钥」组')
  return { control: nodes(group.children).find(node => node.type === 'ui:SegmentedControl'), hint: textOf(byClass(group.children, 'p', 'dml-hint dml-where-note')[0]) }
}
/** 「语音转写」或「文字识别（OCR）」组里的云端几行：标签、只显示的值、下面的说明（[色调, 文字]）、两个菜单和各项的 [名字, 右边的说明]。 */
function cloudOf(tree, dictionary, kind) {
  const group = groupOf(tree, dictionary[kind === 'asr' ? 'route.asr' : 'route.ocr'])
  const block = nodes(group.children).find(node => node.type === 'div' && /^dml-cloud( dml-inactive)?$/.test(node.props.className))
  const menu = name => nodes(block.children).find(node => node.type === 'ui:Menu' && node.props.anchor.props.id === `dml-${kind}-${name}`)
  const items = list => (list ?? []).map(item => (item.type === 'label' ? ['label', item.text] : item.label.props.children.map(elementText)))
  return {
    labels: block.children.filter(child => child.props?.className === 'dml-cloud-label').map(textOf),
    values: nodes(block.children).filter(node => node.props.className === 'dml-cloud-value').map(textOf),
    notes: byClass(block.children, 'p', 'dml-hint dml-cloud-note').map(note => [note.props['data-tone'], textOf(note)]),
    provider: menu('provider'), providerItems: items(menu('provider')?.props.items), providerFooter: menu('provider')?.props.footer, modelItems: items(menu('model')?.props.items),
    secret: nodes(block.children).find(node => node.type === 'ui:SettingsSecretField'),
  }
}
/** DSH「模型」页的状态：MiMo 和 Gemini 已配置，MOSS Pro 的密钥在 DSH 凭据库里还没有。 */
const MODELS_CLOUD = {
  asr: [
    { engine: 'mimo', kind: 'model', state: 'configured', tokenPlan: false, models: [{ id: 'mimo-v2.5-asr', yuanPerHour: 0.5 }] },
    { engine: 'openai', kind: 'model', state: 'unset', models: [{ id: 'gpt-transcribe', yuanPerHour: 2.16 }] },
    { engine: 'gemini', kind: 'model', state: 'configured', models: [{ id: 'gemini-3.5-transcribe', yuanPerHour: 1.44 }] },
    { engine: 'moss-pro', kind: 'own', credential: 'MOSS_API_KEY', state: 'unset', models: [{ id: 'moss-transcribe-diarize-pro', yuanPerHour: 2 }] },
  ],
  ocr: [
    { engine: 'gemini', kind: 'model', state: 'configured', recommended: 'gemini-3.1-flash-lite', effective: 'gemini-3.1-flash-lite', models: [{ id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite', yuanPerPage: 0.02, onModelPage: true }] },
    { engine: 'openai', kind: 'model', state: 'unset', recommended: 'gpt-6.1-terra', effective: 'gpt-6.1-terra', models: [{ id: 'gpt-6.1-terra', name: 'GPT 6.1 Terra', yuanPerPage: 0.15, onModelPage: false }] },
  ],
}
const ALL = { paddle: true, 'paddle-vl': true, lighton: true }
/** 本机引擎下面的说明，版面引擎空闲 idle 后释放内存。 */
const enginesHint = idle => `PaddleOCR-VL-1.8 每页通常需要 5–10 秒，第一页另需约 5 秒启动；运行时约占 5 GB 内存，空闲后自动释放，等待时间为 ${idle}。LightOnOCR-3 每页通常需要 20–40 秒。未安装时，安装步骤和下载清单见插件说明。本页只显示状态，不会自动下载。`

test('两个版面引擎都装了：三行已安装，出现首选引擎的选择；选 LightOnOCR-3 后保存写成 [lighton, paddle-vl]，选回文件里的首选不算修改', async t => {
  // 文件里只写了一个引擎：选回它时页面恢复文件里的写法，不把另一个引擎补进去。
  const page = await openPage(t, { status: { engines: ALL, layoutEngines: ['paddle-vl'] }, config: { ocr: { layout: { runLocation: 'local', engines: ['paddle-vl'] } } } })
  let tree = await page.render()
  let ocr = ocrEngines(tree, page.dictionary)
  assert.deepEqual(ocr.rows, [['PaddleOCR（文字行识别）', '已安装'], ['PaddleOCR-VL-1.8（版面解析）', '已安装'], ['LightOnOCR-3（版面解析）', '已安装']])
  assert.equal(ocr.control.props.value, 'paddle-vl')
  assert.deepEqual(Array.from(ocr.control.props.options, option => option.label), ['PaddleOCR-VL-1.8', 'LightOnOCR-3'])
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
    assert.deepEqual(ocr.rows, [['PaddleOCR（文字行识别）', state(engines.paddle)], ['PaddleOCR-VL-1.8（版面解析）', state(engines['paddle-vl'])], ['LightOnOCR-3（版面解析）', state(engines.lighton)]])
    assert.equal(ocr.control, undefined, JSON.stringify(engines))
    assert.equal(ocr.hint, enginesHint('5 分钟'))
  }
})

test('配置把 PaddleOCR-VL 的模型目录指向 1.6 时（status.paddleVlModel），本机引擎下面写一句怎么换成默认的 1.8；1.8、没装或认不出版本时不写', async t => {
  const explains = hint => ['1.6', '1.8', 'ocr.layout.paddle-vl.modelDir'].every(part => hint.includes(part))
  const previous = await openPage(t, { status: { engines: ALL, paddleVlModel: 'PaddleOCR-VL-1.6' } })
  const ocr = ocrEngines(await previous.render(), previous.dictionary)
  assert.equal(ocr.hints.length, 2)
  assert.ok(explains(ocr.hints[0]), ocr.hints[0])
  assert.equal(ocr.hints[1], enginesHint('5 分钟'))
  assert.equal(ocr.rows[1][1], '已安装')
  for (const status of [{ engines: ALL, paddleVlModel: 'PaddleOCR-VL-1.8' }, { engines: ALL, paddleVlModel: 'PaddleOCR-VL' }, { engines: ALL },
    { engines: { ...ALL, 'paddle-vl': false }, paddleVlModel: 'PaddleOCR-VL-1.6' }]) {
    const page = await openPage(t, { status })
    assert.deepEqual(ocrEngines(await page.render(), page.dictionary).hints, [enginesHint('5 分钟')], JSON.stringify(status))
  }
  const en = await openPage(t, { locale: 'en', status: { engines: ALL, paddleVlModel: 'PaddleOCR-VL-1.6' } })
  assert.ok(explains(ocrEngines(await en.render(), en.dictionary).hints[0]))
  const intel = await openPage(t, { arch: 'x64', status: { engines: ALL, paddleVlModel: 'PaddleOCR-VL-1.6' } })
  assert.deepEqual(ocrEngines(await intel.render(), intel.dictionary).hints, [intel.dictionary['route.layoutIntel']], 'Intel Mac 不做本机版面解析，不提')
})

test('本机引擎的说明按 status.layoutIdleSeconds 写释放时间：能被 60 整除时写分钟，否则写秒', async t => {
  for (const [seconds, idle] of [[300, '5 分钟'], [60, '1 分钟'], [90, '90 秒'], [45, '45 秒']]) {
    const page = await openPage(t, { status: { engines: ALL, layoutIdleSeconds: seconds } })
    assert.equal(ocrEngines(await page.render(), page.dictionary).hint, enginesHint(idle), String(seconds))
  }
})

test('英文界面的本机引擎说明同样按 status.layoutIdleSeconds 写释放时间', async t => {
  const hint = idle => `PaddleOCR-VL-1.8 usually takes 5–10 seconds per page, plus about 5 seconds to start on the first page; while running it uses about 5 GB of memory and releases it after ${idle} idle. LightOnOCR-3 usually takes 20–40 seconds per page. To install an engine, see the steps and download list in the plugin description. This page shows status only and never downloads.`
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
  assert.equal(ocr.hint, '随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎。')
  const windows = await openPage(t, { platform: 'win32', status: { engines: ALL } })
  const cloudOnly = ocrEngines(await windows.render(), windows.dictionary)
  assert.equal(cloudOnly.rows, undefined)
  assert.equal(cloudOnly.control, undefined)
})

test('两种语言的仅本地处理说明都区分网页请求和未过期的正文缓存', async t => {
  for (const locale of ['zh', 'en']) for (const platform of ['darwin', 'win32']) {
    const page = await openPage(t, { locale, platform, status: { engines: ALL }, config: { offlineOnly: true } })
    const tree = await page.render()
    const toggle = byClass(tree, 'div', 'dml-toggle').find(node => textOf(node).includes(page.dictionary['route.offline']))
    assert.match(textOf(toggle), locale === 'zh' ? /已缓存的网页正文.*查看.*过期/ : /cached page text.*expir/i)
  }
})

test('开着「仅本地处理」：顶部写明云端设置暂不生效，首选引擎照常能选', async t => {
  const page = await openPage(t, { status: { engines: ALL }, config: { offlineOnly: true } })
  const tree = await page.render()
  assert.ok(byClass(tree, 'div', 'dml-banner').some(banner => textOf(banner) === '已开启“仅本地处理”：云端设置保留原值，但暂不生效。'))
  const ocr = ocrEngines(tree, page.dictionary)
  assert.equal(ocr.control.props.disabled, false)
  assert.equal(ocr.note, '首选引擎未安装或解析失败时，改用另一个。')
})

test('首选引擎由 DSH 配置覆盖：显示覆盖的值，控件变灰，下面写明在 DSH 的配置中修改', async t => {
  const page = await openPage(t, { status: { engines: ALL }, cordis: { ocr: { layout: { engines: ['lighton', 'paddle-vl'] } } } })
  const ocr = ocrEngines(await page.render(), page.dictionary)
  assert.equal(ocr.control.props.value, 'lighton')
  assert.equal(ocr.control.props.disabled, true)
  assert.equal(ocr.note, '由 DSH 的 Cordis 配置覆盖，请在 Cordis 配置中修改。')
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
  assert.equal(form.labels.saveFailed, '无法保存：内部错误，详情见 DSH 日志')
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
  assert.deepEqual(ocr.rows.map(row => row[0]), ['PaddleOCR (text lines)', 'PaddleOCR-VL-1.8 (layout)', 'LightOnOCR-3 (layout)'])
  assert.equal(ocr.control.props.label, 'Preferred layout engine')
  assert.deepEqual(Array.from(ocr.control.props.options, option => option.label), ['PaddleOCR-VL-1.8', 'LightOnOCR-3'])
  assert.equal(ocr.note, page.dictionary['route.layoutEngineHint'])
  const intel = await openPage(t, { locale: 'en', arch: 'x64', status: { engines: ALL } })
  assert.equal(ocrEngines(await intel.render(), intel.dictionary).hint, intel.dictionary['route.layoutIntel'])
})

test('「API 密钥」组在「运行位置」和「语音转写」之间，默认用 DSH「模型」页；选「密钥文件」后两组按密钥文件显示，多一行只显示的 API 地址，保存写进 dsh.keySource', async t => {
  const page = await openPage(t, { status: { engines: ALL }, keys: 'MIMO_API_KEY=tp-fixture\nGEMINI_API_KEY=fixture\n', config: { router: { cloudAsr:'mimo' }, asr: { mimo: { baseURL: 'https://token-plan-cn.xiaomimimo.com/v1' } } } })
  let tree = await page.render()
  assert.deepEqual(byClass(tree, 'section', 'dml-group').slice(0, 4).map(section => textOf(section.children[0])), ['运行位置', 'API 密钥', '语音转写', '文字识别（OCR）'])
  const source = keySourceOf(tree, page.dictionary)
  assert.deepEqual([source.control.props.value, source.control.props.disabled], ['models', false])
  assert.deepEqual(Array.from(source.control.props.options, option => option.label), ['DSH“模型”页', '密钥文件'])
  assert.equal(source.hint, '使用 DSH“模型”页中各提供方的 API 密钥和 API 地址。Claude Code、Codex 中的 media look 使用下方的密钥文件。')
  assert.deepEqual(cloudOf(tree, page.dictionary, 'asr').labels, ['云端提供方', '云端模型'])

  source.control.props.onChange('file')
  tree = await page.render()
  assert.equal(keySourceOf(tree, page.dictionary).hint, '使用下方密钥文件中的 API 密钥和 media look 配置中的 API 地址，与 Claude Code、Codex 中的 media look 共用。')
  const asr = cloudOf(tree, page.dictionary, 'asr')
  assert.deepEqual(asr.labels, ['云端提供方', '云端模型', 'API 地址'])
  assert.deepEqual(asr.values, ['mimo-v2.5-asr', 'https://token-plan-cn.xiaomimimo.com/v1'])
  assert.deepEqual(asr.notes, [[undefined, '使用密钥文件中的 MIMO_API_KEY：已配置。每小时约 ¥0.50。']])
  assert.deepEqual(asr.providerItems, [['Google（Gemini）', '已配置'], ['OpenAI', '未配置'], ['Xiaomi（MiMo）', '已配置'], ['MOSS Pro', '未配置']])
  assert.equal(asr.providerFooter, undefined)
  const ocr = cloudOf(tree, page.dictionary, 'ocr')
  assert.deepEqual([ocr.labels, ocr.values], [['云端提供方', '云端模型', 'API 地址'], ['https://generativelanguage.googleapis.com/v1beta']])
  assert.deepEqual(ocr.modelItems.slice(0, 4), [['label', '推荐'], ['Gemini 3.1 Flash-Lite', '每页约 ¥0.02'], ['label', 'media look 记有单价的模型'], ['gemini-flash-lite-latest', '每页约 ¥0.07']])
  assert.deepEqual(ocr.notes, [[undefined, '使用密钥文件中的 GEMINI_API_KEY：已配置。每页约 ¥0.02；版面解析也使用此模型。']])

  formOf(tree).props.onSave()
  tree = await page.render()
  assert.deepEqual(JSON.parse(await readFile(page.file, 'utf8')), { router: { cloudAsr:'mimo' }, asr: { mimo: { baseURL: 'https://token-plan-cn.xiaomimimo.com/v1' } }, dsh: { keySource: 'file' } })
  assert.deepEqual([keySourceOf(tree, page.dictionary).control.props.value, formOf(tree).props.state.dirty], ['file', false])
  const keyGroup = groupOf(tree, '密钥文件')
  assert.equal(textOf(byClass(keyGroup.children, 'p', 'dml-hint')[0]), 'Claude Code、Codex 中的 media look 使用此文件；“密钥来源”选“密钥文件”时，DSH 中的 media look 也使用此文件。文件位于 ~/.media-look/private/keys.env（权限 600）；本页不显示密钥内容，留空表示保持当前密钥。')
})

test('选「密钥文件」时照配置里选的文字识别模型显示；缺密钥或地址不对：没有 OPENAI_API_KEY、MOSS_API_KEY 时警告色写清后果和在哪里补；MiMo 的 Token Plan 密钥配了按量计费的地址时写明在 config.json 改', async t => {
  const page = await openPage(t, { status: { engines: ALL }, keys: 'MIMO_API_KEY=tp-fixture\nGEMINI_API_KEY=fixture\n', config: { dsh: { keySource: 'file' }, router: { cloudAsr: 'openai' }, ocr: { cloud: { gemini: { model: 'gemini-3.8-flash' } } } } })
  let tree = await page.render()
  // 用密钥文件时照配置里选的文字识别模型调用，不像模型页那样换成推荐模型。
  assert.deepEqual(cloudOf(tree, page.dictionary, 'ocr').notes, [[undefined, '使用密钥文件中的 GEMINI_API_KEY：已配置。每页约 ¥0.21；版面解析也使用此模型。']])
  let asr = cloudOf(tree, page.dictionary, 'asr')
  assert.equal(asr.values.at(-1), 'https://api.openai.com/v1')
  assert.deepEqual(asr.notes, [['warn', '密钥文件中没有 OPENAI_API_KEY：云端转写不可用，其他引擎仍可使用。在下方“密钥文件”一组填写。']])
  asr.provider.props.onSelect('mimo')
  tree = await page.render()
  const mismatch = cloudOf(tree, page.dictionary, 'asr').notes
  assert.equal(mismatch.length, 1)
  assert.equal(mismatch[0][0], 'warn')
  for (const part of ['MIMO_API_KEY', 'Token Plan', 'config.json', 'asr.mimo.baseURL', 'https://token-plan-cn.xiaomimimo.com/v1']) assert.ok(mismatch[0][1].includes(part), part)
  cloudOf(tree, page.dictionary, 'asr').provider.props.onSelect('moss-pro')
  asr = cloudOf(await page.render(), page.dictionary, 'asr')
  assert.equal(asr.secret, undefined)
  assert.deepEqual(asr.notes, [['warn', '密钥文件中没有 MOSS_API_KEY：云端转写不可用，其他引擎仍可使用。在下方“密钥文件”一组填写。']])
})

test('密钥文件无法读取：两组和底部一组都用错误色写原因，菜单里不写状态，密钥框变灰；别的设置照常保存', async t => {
  const page = await openPage(t, { status: { engines: ALL }, keys: 'MIMO_API_KEY=fixture\n', config: { dsh: { keySource: 'file' } } })
  await chmod(page.keysFile, 0o000)
  const tree = await page.render()
  const reason = '密钥文件 ~/.media-look/private/keys.env 无法读取（EACCES）：'
  const asr = cloudOf(tree, page.dictionary, 'asr')
  assert.deepEqual(asr.notes, [['error', reason + '云端转写不可用，其他引擎仍可使用。']])
  assert.deepEqual(cloudOf(tree, page.dictionary, 'ocr').notes, [['error', reason + '云端文字识别不可用，其他引擎仍可使用。']])
  assert.deepEqual(asr.providerItems.map(([, note]) => note), ['', '', '', ''])
  const keyGroup = groupOf(tree, '密钥文件')
  assert.deepEqual(byClass(keyGroup.children, 'p', 'dml-hint').filter(hint => hint.props['data-tone'] === 'error').map(textOf), [reason + '本页不能修改其中的密钥。'])
  assert.deepEqual(nodes(keyGroup.children).filter(node => node.type === 'ui:SettingsSecretField').map(field => [field.props.label, field.props.disabled, field.props.stateLabel]),
    [['MIMO_API_KEY', true, '无法读取'], ['OPENAI_API_KEY', true, '无法读取'], ['GEMINI_API_KEY', true, '无法读取'], ['MOSS_API_KEY', true, '无法读取']])
  asr.provider.props.onSelect('openai')
  formOf(await page.render()).props.onSave()
  await page.render()
  assert.equal(JSON.parse(await readFile(page.file, 'utf8')).router.cloudAsr, 'openai')
})

test('dsh.keySource 由 DSH 配置覆盖时分段按钮变灰，说明换成覆盖的那句；开着「仅本地处理」时也变灰', async t => {
  const pinned = await openPage(t, { status: { engines: ALL }, cordis: { dsh: { keySource: 'file' } } })
  const source = keySourceOf(await pinned.render(), pinned.dictionary)
  assert.deepEqual([source.control.props.value, source.control.props.disabled, source.hint], ['file', true, '由 DSH 的 Cordis 配置覆盖，请在 Cordis 配置中修改。'])
  const offline = await openPage(t, { status: { engines: ALL }, config: { offlineOnly: true } })
  assert.equal(keySourceOf(await offline.render(), offline.dictionary).control.props.disabled, true)
})

test('选「密钥文件」后 MOSS Pro 的 DSH 凭据框不出现，框里没保存的内容也不提交', async t => {
  const writes = []
  const page = await openPage(t, { status: { engines: ALL }, cloud: MODELS_CLOUD, writeDshKeys: async ops => { writes.push(ops) }, config: { router: { cloudAsr: 'moss-pro' } } })
  let tree = await page.render()
  const secret = cloudOf(tree, page.dictionary, 'asr').secret
  assert.equal(secret.props.label, 'MOSS Pro 的 API 密钥')
  secret.props.onEdit('fixture-moss')
  tree = await page.render()
  keySourceOf(tree, page.dictionary).control.props.onChange('file')
  tree = await page.render()
  assert.equal(cloudOf(tree, page.dictionary, 'asr').secret, undefined)
  formOf(tree).props.onSave()
  await page.render()
  assert.deepEqual(writes, [])
  assert.deepEqual(JSON.parse(await readFile(page.file, 'utf8')), { router: { cloudAsr: 'moss-pro' }, dsh: { keySource: 'file' } })
})

test('英文界面的密钥来源和密钥文件有对应的文字', async t => {
  const page = await openPage(t, { status: { engines: ALL }, keys: 'GEMINI_API_KEY=fixture\n', config: { dsh: { keySource: 'file' } }, locale: 'en' })
  const tree = await page.render()
  const source = keySourceOf(tree, page.dictionary)
  assert.deepEqual(Array.from(source.control.props.options, option => option.label), ['DSH Models page', 'Key file'])
  assert.equal(source.hint, 'Uses the API keys in the key file below and the base URLs in the media look settings, shared with media look in Claude Code and Codex.')
  const asr = cloudOf(tree, page.dictionary, 'asr')
  assert.deepEqual(asr.labels, ['Cloud provider', 'Cloud model', 'Base URL'])
  assert.deepEqual(asr.notes, [[undefined, 'Uses GEMINI_API_KEY from the key file: configured. About ¥1.44 per hour.']])
  assert.ok(groupOf(tree, 'Key file'))
})

test('卡片的「读取方式」写出版面解析用的引擎：PaddleOCR-VL-1.8（本机）', async () => {
  const client = await loadClient()
  const look = { v: 1, head: { type: 'PDF', parts: ['paper.pdf'] }, read: [{ stage: 'layout', engines: [{ id: 'PaddleOCR-VL', cloud: false }], pages: 2 }] }
  for (const [locale, expected] of [['zh', 'PaddleOCR-VL-1.8（本机） · 2 页'], ['en', 'PaddleOCR-VL-1.8 (local) · Pages: 2']]) {
    const { dictionary, t } = client.translate(locale)
    const tree = await client.render(client.element(client.slots.get('tool.call.toolview:look_zoom'), {
      toolName: 'look_zoom', callId: 'call-1', phase: 'result', block: { meta: { look }, content: [], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: true, toggle: () => {} }), t, home: '/fixture',
    }))
    const row = byClass(tree, 'li', 'dml-step').find(step => textOf(step.children[0]) === dictionary['read.layout'])
    assert.equal(textOf(row.children[1]), expected, locale)
  }
})

test('读取网页失败的卡片：找不到浏览器或浏览器未能启动时，建议操作写对应的办法，其余失败仍是另存为 PDF 和登记 Cookie 副本', async () => {
  const client = await loadClient()
  const failed = (reason, extra = []) => lookMeta({ kind: 'error', code: 'fetch_failed', title: '【查看失败】', lines: [], ui: { steps: [{ rung: 'direct', state: 'failed', reason: 'http_403', ms: 10 }, { rung: 'chrome', state: 'failed', reason, ms: 0 }, ...extra] } }).look
  const actions = async (look, locale) => {
    const { dictionary, t } = client.translate(locale)
    const tree = await client.render(client.element(client.slots.get('tool.call.toolview:look'), {
      toolName: 'look', callId: 'call-1', phase: 'result', block: { isError: true, meta: { look }, content: [], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: true, toggle: () => {} }), t, home: '/fixture',
    }))
    const section = byClass(tree, 'div', 'dml-section').find(node => textOf(node.children[0]) === dictionary['section.actions'])
    return section && nodes(section.children).filter(node => node.type === 'li').map(textOf)
  }
  const expected = {
    zh: { browser_missing: ['安装 Chrome 或 Edge，或在 config.json 的 web.chrome.path 中填写浏览器可执行文件的绝对路径', '在浏览器中将此页另存为 PDF 或截图，再拖入对话'],
      browser_failed: ['确认此浏览器可正常打开，或在 config.json 的 web.chrome.path 中改填其他 Chrome 或 Edge 的绝对路径', '在浏览器中将此页另存为 PDF 或截图，再拖入对话'],
      browser_error: ['在浏览器中将此页另存为 PDF 或截图，再拖入对话', '需要登录的网站：在 config.json 的 web.cookies 中登记该网站的 Cookie 副本'] },
    en: { browser_missing: ['Install Chrome or Edge, or enter the absolute path of the browser executable in web.chrome.path in config.json', 'Save the page as PDF or a screenshot in your browser and drop it into the conversation'],
      browser_failed: ['Check that this browser opens normally, or enter the absolute path of another Chrome or Edge in web.chrome.path in config.json', 'Save the page as PDF or a screenshot in your browser and drop it into the conversation'],
      browser_error: ['Save the page as PDF or a screenshot in your browser and drop it into the conversation', 'For sites that need login: register a cookie copy in web.cookies in config.json'] },
  }
  for (const locale of ['zh', 'en']) for (const [reason, lines] of Object.entries(expected[locale])) assert.deepEqual(await actions(failed(reason), locale), lines, `${locale} ${reason}`)
})

test('读取网页失败的卡片：跳转过多、压缩格式不支持和 Cookie 请求头不安全各写自己的原因', async () => {
  const client = await loadClient()
  const texts = { zh: { too_many_redirects: '网页跳转次数超过 web.maxRedirects', unsupported_compression: '网页使用了不支持的压缩格式', cookie_header_invalid: 'Cookie 副本含有不安全字符' },
    en: { too_many_redirects: 'Redirects exceeded web.maxRedirects', unsupported_compression: 'Page uses an unsupported compression format', cookie_header_invalid: 'Cookie copy contains unsafe characters' } }
  for (const locale of ['zh', 'en']) for (const [reason, text] of Object.entries(texts[locale])) {
    const { t } = client.translate(locale)
    const look = lookMeta({ kind: 'error', code: 'fetch_failed', title: '【查看失败】', lines: [], ui: { steps: [{ rung: 'direct', state: 'failed', reason, ms: 10 }] } }).look
    const tree = await client.render(client.element(client.slots.get('tool.call.toolview:look'), {
      toolName: 'look', callId: 'call-1', phase: 'result', block: { isError: true, meta: { look }, content: [], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: true, toggle: () => {} }), t, home: '/fixture',
    }))
    assert.ok(byClass(tree, 'li', 'dml-step').some(step => textOf(step).includes(text)), `${locale} ${reason}`)
  }
})

test('「视频下载的 Cookie」组：浏览器按检测顺序一行一个，下载时使用的那一个写明；副本文件写路径和在不在；未设置时写怎么设置；「Cookie 副本」组不再列下载用的文件', async t => {
  const factsOf = (tree, title) => byClass(groupOf(tree, title).children, 'dl', 'dml-facts-list').flatMap(list => list.children.map(row => row.children.map(textOf)))
  const hintsOf = (tree, title) => byClass(groupOf(tree, title).children, 'p', 'dml-hint').map(textOf)
  const checks = [{ label: 'ego lite「日常」', state: 'no_login_cookie' }, { label: 'Chrome「默认」', state: 'login_cookie' }, { label: 'Safari', state: 'login_cookie' }, { label: 'Edge', state: 'not_installed' }]
  const browser = await openPage(t, { status: { engines: ALL, download: { kind: 'browser', chosen: 1, checks } } })
  const tree = await browser.render(), d = browser.dictionary
  assert.deepEqual(factsOf(tree, d['web.download']), [['ego lite「日常」', '没有登录 Cookie'], ['Chrome「默认」', '有登录 Cookie · 下载时使用'], ['Safari', '有登录 Cookie'], ['Edge', '未安装']])
  assert.deepEqual(hintsOf(tree, d['web.download']), [d['web.downloadOrder'], d['web.downloadAccess']])
  const states = ['no_profile', 'denied', 'unreadable'].map(state => ({ label: 'Chrome', state }))
  assert.deepEqual(factsOf(await (await openPage(t, { status: { engines: ALL, download: { kind: 'browser', chosen: -1, checks: states } } })).render(), d['web.download']), [['Chrome', '未找到该个人资料'], ['Chrome', '没有读取权限'], ['Chrome', '无法读取']])

  const file = await openPage(t, { status: { engines: ALL, cookies: [], download: { kind: 'file', file: '/fixture/bilibili.txt', exists: false } } })
  const fileTree = await file.render()
  assert.deepEqual(factsOf(fileTree, d['web.download']), [['副本文件/fixture/bilibili.txt', '文件不存在']])
  assert.deepEqual(factsOf(fileTree, d['web.cookies']), [])
  assert.deepEqual(factsOf(await (await openPage(t, { status: { engines: ALL, download: { kind: 'yt-dlp', value: 'firefox' } } })).render(), d['web.download']), [['firefox', '由 yt-dlp 读取']])
  assert.deepEqual(hintsOf(await (await openPage(t, { status: { engines: ALL, download: { kind: 'none' } } })).render(), d['web.download']), [d['web.downloadNone']])

  const en = await openPage(t, { locale: 'en', status: { engines: ALL, download: { kind: 'browser', chosen: 1, checks } } })
  const enTree = await en.render()
  assert.deepEqual(factsOf(enTree, en.dictionary['web.download']), [['ego lite「日常」', 'No sign-in cookie'], ['Chrome「默认」', 'Has a sign-in cookie · Used for downloads'], ['Safari', 'Has a sign-in cookie'], ['Edge', 'Not installed']])
})

test('只下载音频的卡片：收起那一行写「已保存 音频」，不露出词条名', async () => {
  const client = await loadClient()
  const look = lookMeta({ kind: 'media', title: '【音频】talk.m4a', lines: [], ui: { files: [{ path: '/fixture/talk.m4a', role: 'audio', cached: true, bytes: 1000 }] } }).look
  for (const [locale, expected] of [['zh', '已保存 音频'], ['en', 'Saved audio']]) {
    const { t } = client.translate(locale)
    const tree = await client.render(client.element(client.slots.get('tool.call.toolview:look_fetch'), {
      toolName: 'look_fetch', callId: 'call-1', phase: 'result', block: { meta: { look }, content: [], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: false, toggle: () => {} }), t, home: '/fixture',
    }))
    // 收起那一行在 DisclosureRow 的 collapsedContent 里，单独渲染。
    const row = nodes(tree).find(node => node.type === 'ui:DisclosureRow')
    const collapsed = await client.render(row.props.collapsedContent)
    assert.equal(textOf(byClass(collapsed, 'span', 'dml-summary')[0]), expected, locale)
  }
})

test('收起那一行按界面语言写：类型、有没有声音、页数都有英文；搜图片没有页码时不留空冒号', async () => {
  const client = await loadClient()
  const summaryOf = async (look, toolName, locale) => {
    const { t } = client.translate(locale)
    const tree = await client.render(client.element(client.slots.get('tool.call.toolview:' + toolName), {
      toolName, callId: 'call-1', phase: 'result', block: { meta: { look }, content: [], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: false, toggle: () => {} }), t, home: '/fixture',
    }))
    const collapsed = await client.render(nodes(tree).find(node => node.type === 'ui:DisclosureRow').props.collapsedContent)
    return textOf(byClass(collapsed, 'span', 'dml-summary')[0])
  }
  const video = lookMeta({ kind: 'media', title: '【视频】0:39｜1280×720｜有声音｜735 KB', lines: [], ui: {} }).look
  assert.equal(await summaryOf(video, 'look', 'zh'), '视频 · 0:39 · 1280×720 · 有声音 · 735 KB')
  assert.equal(await summaryOf(video, 'look', 'en'), 'Video · 0:39 · 1280×720 · with sound · 735 KB')
  const pdf = lookMeta({ kind: 'doc', title: '【PDF】q3.pdf｜4 页｜244 KB', lines: [], ui: {} }).look
  assert.equal(await summaryOf(pdf, 'look', 'en'), 'PDF · pages: 4 · 244 KB')
  const found = { ...lookMeta({ kind: 'image', title: '【图片】receipt.jpg', lines: [], ui: {} }).look, hits: { total: 1, items: [{ anchor: '@0.2,0.6,0.4,0.1', text: 'Wi-Fi' }] } }
  assert.equal(await summaryOf(found, 'look_find', 'zh'), '找到 1 处')
  assert.equal(await summaryOf(found, 'look_find', 'en'), '1 found')
})

async function runningCard(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  const visibility = new EventTarget(), requests = [], updates = []
  const client = await loadClient({ visibility, changedState: () => updates.push(Date.now()), fetch: () => {
    const pending = Promise.withResolvers()
    requests.push(stage => pending.resolve(Response.json({ ok: true, running: true, progress: { stage } })))
    return pending.promise
  } })
  const card = phase => client.render(client.element(client.slots.get('tool.call.toolview:look'), {
    toolName: 'look', phase, callId: 'fixture', block: { time: 1000, args: { text: () => '' } },
    useDisclosure: () => ({ expanded: false }), t: client.translate('zh').t,
  }))
  await card('start')
  return { requests, updates, end: () => card('result'), show(visible) {
    visibility.hidden = !visible
    visibility.dispatchEvent(new Event('visibilitychange'))
  } }
}

test('卡片回到前台时立即补查，忽略在途旧响应，计时和超时重试继续', async t => {
  const { requests, updates, show, end } = await runningCard(t)
  assert.equal(requests.length, 1)
  show(false)
  t.mock.timers.tick(5000)
  assert.equal(requests.length, 1)
  show(true)
  assert.equal(requests.length, 2)
  const count = updates.length
  requests[0]('download')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(updates.length, count)
  t.mock.timers.tick(1000)
  assert.ok(updates.length > count)
  t.mock.timers.tick(15000)
  assert.ok(requests.length > 2)
  await end()
  const finished = [requests.length, updates.length]
  t.mock.timers.tick(30000)
  assert.deepEqual([requests.length, updates.length], finished)
})

test('进度响应每次耗时 800 毫秒，仍逐秒刷新耗时', async t => {
  const { requests, updates, end } = await runningCard(t)
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(800)
    requests[i]?.('download')
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(200)
  }
  for (const second of [2000, 3000, 4000, 5000]) assert.ok(updates.includes(second), updates.join(', '))
  await end()
})

test('只有 cookies 的旧宿主仍显示两个网站和缺少副本的提示', async t => {
  const page = await openPage(t, {
    config: { web: { social: { enabled: true, sites: ['weibo', 'xiaohongshu'] } } },
    status: { social: undefined, cookies: [{ hosts: ['WEIBO.CN.'], exists: true, file: '/fixture/copy' }] },
  })
  const tree = await page.render()
  const rows = byClass(tree, 'div', 'dml-social-row')
  assert.equal(rows.length, 2)
  assert.equal(textOf(rows[0]), page.dictionary['web.socialConfigured'].replace('{host}', 'WEIBO.CN.'))
  assert.ok(textOf(rows[1]).includes('未配置'))
  assert.ok(tree.map(textOf).join('').includes('weibo.cn'))
})

test('宿主只返回微博时，取消微博并保存仍保留原先的小红书选择', async t => {
  const page = await openPage(t, {
    config: { web: { social: { enabled: true, sites: ['weibo', 'xiaohongshu'] } } },
    status: { social: [{ site: 'weibo', state: 'Configured', host: 'weibo.cn' }] },
  })
  const rows = byClass(await page.render(), 'div', 'dml-social-row')
  nodes(rows).find(node => node.type === 'ui:Checkbox' && node.props.label === '微博').props.onChange(false)
  formOf(await page.render()).props.onSave()
  await page.render()
  assert.deepEqual(JSON.parse(await readFile(page.file)).web.social.sites, ['xiaohongshu'])
})

async function expandedCard(client, value, toolName = 'look_zoom', locale = 'zh') {
  const result = { title: '测试', kind: 'doc', lines: [], next: [], images: [], elapsedMs: 10, ...value }
  return client.render(client.element(client.slots.get('tool.call.toolview:' + toolName), {
    toolName, phase: 'result', block: { meta: lookMeta(result), content: [{ type: 'text', text: resultText(result) }], args: { text: () => '' } },
    useDisclosure: () => ({ expanded: true }), t: client.translate(locale).t, home: '/fixture',
  }))
}

test('needs_permission 卡片只在错误带自动化标记或屏幕标记时显示对应办法', async () => {
  const client = await loadClient()
  const actions = async ui => {
    const result = { kind: 'error', code: 'needs_permission', title: '【查看失败】', lines: ['原因'], images: [], next: [], elapsedMs: 1, ui }
    const { t } = client.translate('zh')
    const tree = await client.render(client.element(client.slots.get('tool.call.toolview:look'), {
      toolName: 'look', callId: 'call-1', phase: 'result', block: { isError: true, meta: lookMeta(result), content: [{ type: 'text', text: resultText(result) }], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: true }), t, home: '/fixture',
    }))
    const dictionary = client.translate('zh').dictionary
    const section = byClass(tree, 'div', 'dml-section').find(node => textOf(node.children[0]) === dictionary['section.actions'])
    return section && nodes(section.children).filter(node => node.type === 'li').map(textOf)
  }
  assert.deepEqual(await actions({ permission: 'automation' }), client.translate('zh').dictionary['action.needs_permission'].split('\n'))
  assert.equal(await actions({}), undefined)
  assert.equal(await actions({ permission: 'other' }), undefined)
  assert.deepEqual(await actions({ screen: true }), client.translate('zh').dictionary['action.needs_permission_screen'].split('\n'))
})

test('放大卡片的原始 Unicode 转义与真实尖括号都能往返', async () => {
  const text = String.raw`raw \u003c<\u003e>\u005c</media_material>`
  const tree = await expandedCard(await loadClient(), { material: [text] })
  assert.equal(textOf(byClass(tree, 'pre', 'dml-pre')[0]), text)
})

test('下一步只取第一个完整调用，忽略标题括号并保留引号内的括号', async () => {
  const calls = ['look(target="window:1")', 'look_zoom(target="a)b(c", at=\'sec1\')']
  const tree = await expandedCard(await loadClient(), { next: calls.map(call => call + ' 截取：Editor｜memo (2)') }, 'look')
  assert.deepEqual(byClass(tree, 'span', 'dml-code').map(textOf), calls)
})

test('本机慢任务阈值在编辑时拒绝小数与非安全整数', async t => {
  const page = await openPage(t, { status: { engines: ALL } })
  const input = async () => nodes(await page.render()).find(node => node.props.id === 'dml-router-slowSeconds').props
  for (const [text, invalid] of [['1.5', true], ['9007199254740992', true], ['2', false]]) {
    ;(await input()).onEdit(text)
    assert.equal((await input()).invalid, invalid)
  }
})

test('卡片耗时四舍五入跨分钟时余秒归零', async () => {
  for (const [locale, expected] of [['zh', '2 分 0 秒'], ['en', '2 min 0 s']]) {
    const tree = await expandedCard(await loadClient(), { elapsedMs: 119700 }, 'look', locale)
    assert.ok(textOf(byClass(tree, 'div', 'dml-footer')[0]).includes(expected))
  }
})

for (const restore of [false, true]) test('写后配置刷新失败显示' + (restore ? '已恢复' : '已保存') + '且不交付旧表单', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'look-config-reload-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const settings = createSettings({ home: dir, env: { MEDIA_LOOK_HOME: dir }, Schema })
  const initial = { ...await settings.read(), ok: true, readOnly: restore, hasPrevious: restore }
  for (const locale of ['zh', 'en']) {
    const client = await loadClient({ fetch: async url => Response.json(url.endsWith('.settings') ? initial : { ok: true, snapshotWarning: true, applied: { dsh: 'now' } }) })
    const { dictionary, t: tr } = client.translate(locale)
    const element = client.element(client.slots.get('plugins.bundle.config:dsh-media-look'), { view: 'page', t: tr })
    const page = await client.render(element)
    if (restore) nodes(page).find(n => n.type === 'ui:Button' && textOf(n) === dictionary['page.restore']).props.onClick()
    else formOf(page).props.onSave()
    const result = await client.render(element)
    assert.equal(formOf(result), undefined)
    const alert = nodes(result).find(n => n.props.role === 'alert')
    assert.ok(textOf(alert).includes(dictionary[restore ? 'page.restored' : 'page.saved']))
    assert.match(textOf(alert), locale === 'zh' ? /重新打开配置页/ : /Reopen the settings page/)
  }
})

test('上传许可与密钥来源同组，显示接收方和当前选择，切换密钥文件后隐藏',async t=>{
  for(const locale of ['zh','en']){
    const uploads=[{provider:'gemini',origin:'https://google.example',key:'gemini https://google.example',value:'ask'},
      {provider:'openai',origin:'https://other.example',key:'openai https://other.example',value:'local'}]
    const page=await openPage(t,{status:{engines:ALL,uploads},locale})
    const menus=tree=>nodes(groupOf(tree,page.dictionary['route.keys']).children).filter(node=>node.type==='ui:Menu')
    const row=tree=>menus(tree).map(node=>node.props)
    let tree=await page.render()
    const [provider,permission]=row(tree)
    assert.equal(provider.selectedId,'gemini')
    assert.equal(permission.selectedId,'ask')
    assert.match(textOf(groupOf(tree,page.dictionary['route.keys'])),/google\.example/)
    assert.equal(permission.anchor.props['aria-labelledby'],'dml-upload-label dml-upload-value')
    permission.onSelect('allow')
    tree=await page.render()
    assert.equal(row(tree)[1].selectedId,'allow')
    assert.ok(formOf(tree).props.state.dirty)
    provider.onSelect('openai')
    tree=await page.render()
    assert.equal(row(tree)[1].selectedId,'local')
    assert.match(textOf(groupOf(tree,page.dictionary['route.keys'])),/other\.example/)
    keySourceOf(tree,page.dictionary).control.props.onChange('file')
    assert.equal(menus(await page.render()).length,0)
  }
})

test('旧页面遇到恢复版本冲突时停用恢复按钮，只能重新载入', async t => {
  for (const locale of ['zh', 'en']) {
    const page = await openPage(t, { locale, config: { router: { runLocation: 'invalid' } } })
    await writeFile(page.file + '.prev', '{"offlineOnly":false}')
    const button = (tree, key) => nodes(tree).find(node => node.type === 'ui:Button' && textOf(node) === page.dictionary[key])
    const initial = await page.render()
    await writeFile(page.file, '{"offlineOnly":true}')
    button(initial, 'page.restore').props.onClick()
    const conflict = await page.render()
    assert.equal(JSON.parse(await readFile(page.file, 'utf8')).offlineOnly, true)
    assert.equal(button(conflict, 'page.overwrite'), undefined)
    assert.equal(button(conflict, 'page.restore').props.disabled, true)
    assert.ok(nodes(conflict).some(node => node.props.role === 'alert' && textOf(node).includes(page.dictionary['page.restoreConflict'])))
    button(conflict, 'page.reloadConfig').props.onClick()
    assert.equal(button(await page.render(), 'page.restore'), undefined)
  }
})

test('恢复按钮提交页面版本，成功时显示恢复后的设置', async t => {
  const page = await openPage(t, { config: { router: { runLocation: 'invalid' } } })
  await writeFile(page.file + '.prev', '{"offlineOnly":true}')
  const initial = await page.render()
  nodes(initial).find(node => node.type === 'ui:Button' && textOf(node) === page.dictionary['page.restore']).props.onClick()
  const result = await page.render()
  assert.equal(JSON.parse(await readFile(page.file, 'utf8')).offlineOnly, true)
  assert.equal(formOf(result).props.state.writable, true)
})

test('配置页用当前语言显示忽略的字段，其他设置仍可修改', async t => {
  for (const locale of ['zh', 'en']) {
    const page = await openPage(t, { locale, config: { web: { newerKey: 'fixture-hidden-value' } } })
    const tree = await page.render()
    const warning = nodes(tree).find(node => node.props.role === 'alert' && textOf(node).includes('web.newerKey'))
    assert.match(textOf(warning), locale === 'zh' ? /忽略/ : /ignored/i)
    assert.doesNotMatch(textOf(warning), /fixture-hidden-value/)
    assert.equal(formOf(tree).props.state.writable, true)
  }
})

test('配置页用当前语言指出拼写错误，修复前不显示默认配置', async t => {
  for (const locale of ['zh', 'en']) {
    const page = await openPage(t, { locale, config: { offlineOnyl: true } })
    const tree = await page.render()
    const alert = textOf(nodes(tree).find(node => node.props.role === 'alert'))
    assert.equal(formOf(tree), undefined)
    assert.match(alert, /offlineOnyl/)
    assert.match(alert, locale === 'zh' ? /拼写/ : /spelling/)
    assert.ok(!alert.includes(page.file))
  }
})

test('配置页在两种语言下都提示按层级填写设置，不显示原值', async t => {
  for (const locale of ['zh', 'en']) {
    const page = await openPage(t, { locale, config: { 'mcp.allowedRoots': ['/fixture/hidden'] } })
    const tree = await page.render()
    assert.equal(formOf(tree), undefined)
    const alert = textOf(nodes(tree).find(node => node.props.role === 'alert'))
    assert.match(alert, locale === 'zh' ? /嵌套/ : /nested/i)
    assert.match(alert, /mcp\.allowedRoots.*"mcp".*"allowedRoots"/)
    assert.doesNotMatch(alert, /hidden/)
  }
})

for (const option of ['plain', 'offline', 'file']) test('保存时保留刚撤销的上传许可：' + option, async t => {
  const page = await openPage(t, { withUploads: true, status: { engines: ALL } })
  let tree = await page.render()
  const permission = nodes(tree).find(node => node.props.anchor?.props.id === 'dml-upload')
  assert.equal(permission.props.selectedId, 'allow')
  permission.props.onSelect('local')
  tree = await page.render()
  if (option === 'offline') nodes(tree).find(node => node.type === 'ui:Switch' && node.props.label === page.dictionary['route.offline']).props.onChange(true)
  if (option === 'file') keySourceOf(tree, page.dictionary).control.props.onChange('file')
  formOf(await page.render()).props.onSave()
  const saved = await page.render()
  assert.equal((await page.uploads.recipients())[0].value, 'local')
  const message = byClass(saved, 'div', 'dml-banner').map(textOf).join(' ')
  assert.ok(message.includes(page.dictionary['page.saved']))
  assert.equal(message.includes(page.dictionary['page.applied.mcp']), option !== 'plain')
})

test('下一步复制按钮的名称包含可见状态和命令，每次复制成功都更新 role=status', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const copiedCalls = []
  for (const locale of ['zh', 'en']) {
    const client = await loadClient({ writeClipboard: async text => { copiedCalls.push(text); return true } })
    const { dictionary, t: tr } = client.translate(locale)
    const call = 'look_zoom(target="report.pdf", at="p2")'
    const look = { v: 1, head: { type: 'PDF', parts: ['report.pdf'] }, next: [call, 'look_zoom(target="report.pdf", at="p3")'] }
    const element = client.element(client.slots.get('tool.call.toolview:look'), {
      toolName: 'look', callId: 'copy-' + locale, phase: 'result',
      block: { meta: { look }, content: [], args: { text: () => '' } },
      useDisclosure: () => ({ expanded: true, toggle: () => {} }), t: tr, home: '/fixture',
    })
    let tree = await client.render(element)
    const item = byClass(tree, 'li', 'dml-next')[0]
    const code = byClass(item.children, 'span', 'dml-code')[0]
    const button = nodes(item.children).find(node => node.type === 'ui:Button')
    const status = nodes(item.children).find(node => node.props.role === 'status')
    /** 按 aria-labelledby 引用的元素拼出按钮的名称。 */
    const nameOf = row => {
      const target = nodes(row.children).find(node => node.type === 'ui:Button')
      return target.props['aria-labelledby'].split(' ').map(id => textOf(nodes(row.children).find(node => node.props.id === id))).join(' ')
    }
    const names = byClass(tree, 'li', 'dml-next').map(nameOf)
    assert.equal(button.props['aria-label'], undefined, '不能用静态 aria-label 遮盖按钮的复制/已复制状态')
    assert.ok(names[0].startsWith(dictionary['next.copy']) && names[0].includes(textOf(code)), names[0])
    assert.equal(new Set(names).size, 2, '同一张卡片中的复制按钮名称不同')
    assert.equal(textOf(button), dictionary['next.copy'])
    assert.ok(status && status.props.className === 'dml-hidden', '应常驻视觉隐藏的 role=status 区域')
    assert.equal(textOf(status), '')

    await button.props.onClick()
    tree = await client.render(element)
    const after = byClass(tree, 'li', 'dml-next')[0]
    assert.equal(textOf(nodes(after.children).find(node => node.type === 'ui:Button')), dictionary['next.copied'])
    assert.equal(textOf(nodes(after.children).find(node => node.props.role === 'status')), dictionary['next.copied'])
    assert.ok(nameOf(after).startsWith(dictionary['next.copied']), nameOf(after))

    // 1.5 秒内再次复制：状态区域换成新的内容，读屏软件才会再次播报。
    const messageKey = row => nodes(row.children).find(node => node.props.role === 'status').children.find(child => typeof child !== 'string')?.props.key
    const first = messageKey(after)
    await nodes(after.children).find(node => node.type === 'ui:Button').props.onClick()
    tree = await client.render(element)
    const again = byClass(tree, 'li', 'dml-next')[0]
    assert.equal(textOf(nodes(again.children).find(node => node.props.role === 'status')), dictionary['next.copied'])
    assert.notEqual(messageKey(again), first)

    t.mock.timers.tick(1500)
    tree = await client.render(element)
    const reset = byClass(tree, 'li', 'dml-next')[0]
    assert.equal(textOf(nodes(reset.children).find(node => node.type === 'ui:Button')), dictionary['next.copy'])
    assert.equal(textOf(nodes(reset.children).find(node => node.props.role === 'status')), '')
  }
  assert.equal(copiedCalls.length, 4)
})

test('自定义交互控件仅在键盘聚焦（:focus-visible）时显示使用 DSH 主题变量的聚焦边框', async () => {
  const { css } = await loadClient()
  for (const selector of ['.dml-target:focus-visible', '.dml-thumb:focus-visible', '.dml-select:focus-visible']) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = new RegExp(`(^|[,\\n}])${escaped}[^{]*\\{([^}]*)\\}`).exec(css)
    assert.ok(match, `样式表缺少 ${selector} 规则`)
    assert.match(match[2], /outline\s*:\s*var\(--dsw-focus-ring-width/, `${selector} 应使用 --dsw-focus-ring-width`)
    assert.match(match[2], /var\(--dsw-focus-ring-color,\s*var\(--dsw-alias-state-business-primary\)\)/, `${selector} 应使用 DSH 聚焦色变量`)
  }
  assert.doesNotMatch(css, /\.(?:dml-target|dml-thumb|dml-select):focus(?!-visible)/, '不能使用 :focus 影响鼠标点击的外观')
})
