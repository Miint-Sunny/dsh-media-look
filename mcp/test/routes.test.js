import test from 'node:test'
import assert from 'node:assert/strict'
import { LookError } from '../../lib/look/errors.js'
import { registerRoutes } from '../../lib/routes.js'

/** 记下注册的路由，按路径直接调用 fetch；DSH 自己的登录检查不在这里，只测插件加的那一层。 */
function setup(overrides = {}) {
  const routes = new Map(), warnings = []
  const connection = { fetch: { register: route => { routes.set(route.path, route); return async () => { routes.delete(route.path) } } } }
  const calls = []
  registerRoutes(connection, {
    settings: {
      read: async () => ({ version: 'v1', values: {} }),
      save: async (request, published) => { calls.push(['save', request]); if (overrides.save) return overrides.save(request, published); return { version: 'v2', values: {} } },
      restore: async () => ({ version: 'v3', values: {} }),
    },
    status: overrides.status ?? (async () => ({ environment: { power: 'ac', online: true } })),
    progress: callId => (callId === 'c1' ? { running: true, elapsedMs: 5, progress: { stage: 'ocr', done: 1, total: 3 } } : { running: false }),
    openFile: async which => { calls.push(['open', which]) },
    saved: overrides.saved ?? (request => ({
      dsh: 'now',
      keys: Boolean(Object.keys(request?.keys?.set ?? {}).length || request?.keys?.unset?.length),
      ...(Object.keys(request?.dshKeys?.set ?? {}).length || request?.dshKeys?.unset?.length ? { dshKeys: true } : {}),
    })),
    logger: { warn: message => warnings.push(message) },
  })
  const call = (path, { method = 'GET', host = '127.0.0.1:3091', body, headers = {} } = {}) => routes.get('/api/media-look.' + path.split('?')[0]).fetch(new Request('http://' + host + '/api/media-look.' + path, {
    method, headers: { host, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body }),
  }))
  return { routes, call, calls, warnings }
}

test('只注册 /api/media-look.* 这五条路由', () => {
  assert.deepEqual([...setup().routes.keys()].sort(), ['/api/media-look.open', '/api/media-look.progress', '/api/media-look.restore', '/api/media-look.save', '/api/media-look.settings'])
})

test('只收本机地址：localhost、127.x 和 [::1] 放行，隧道或局域网的主机名一律 403', async () => {
  const { call } = setup()
  for (const host of ['127.0.0.1:3091', 'localhost:3091', '[::1]:3091']) assert.equal((await call('settings', { host })).status, 200, host)
  for (const host of ['evil.example', '192.168.1.20:3091', 'mac.tailnet.ts.net']) {
    const response = await call('settings', { host })
    assert.equal(response.status, 403, host)
    assert.equal((await response.json()).code, 'denied')
  }
})

test('保存：请求体超过 64 KB 是 413，不是 JSON 是 400，都不调用读写器', async () => {
  const { call, calls } = setup()
  assert.equal((await call('save', { method: 'POST', body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }) })).status, 413)
  assert.equal((await call('save', { method: 'POST', body: '{坏' })).status, 400)
  assert.deepEqual(calls, [])
  const ok = await call('save', { method: 'POST', body: JSON.stringify({ changes: { offlineOnly: true }, version: 'v1', keys: { set: {}, unset: [] } }) })
  assert.equal(ok.status, 200)
  assert.deepEqual((await ok.json()).applied, { dsh: 'now', keys: false })
  assert.deepEqual(calls[0][1], { changes: { offlineOnly: true }, version: 'v1', keys: { set: {}, unset: [] }, dshKeys: {}, force: false })
  const withDshKeys = await call('save', { method: 'POST', body: JSON.stringify({ version: 'v1', dshKeys: { set: { MOSS_API_KEY: 'fake-moss' }, unset: [] } }) })
  assert.equal(withDshKeys.status, 200)
  assert.deepEqual((await withDshKeys.json()).applied, { dsh: 'now', keys: false, dshKeys: true })
  assert.deepEqual(calls[1][1].dshKeys, { set: { MOSS_API_KEY: 'fake-moss' }, unset: [] })
})

test('读写器的错误按代码回给页面：冲突 409，逐项原因带 errors；其他错误只说内部错误，详情只进日志', async () => {
  const conflict = setup({ save: async () => { throw new LookError('conflict', '配置文件已在其他位置修改') } })
  assert.equal((await conflict.call('save', { method: 'POST', body: '{}' })).status, 409)
  const invalid = setup({ save: async () => { throw Object.assign(new LookError('bad_config', '有 1 处需要修改'), { errors: { 'cloud.maxCostPerDay': { code: 'invalid', message: '要大于等于 0' } } }) } })
  const body = await (await invalid.call('save', { method: 'POST', body: '{}' })).json()
  assert.deepEqual(body.errors, { 'cloud.maxCostPerDay': { code: 'invalid', message: '要大于等于 0' } })
  const crash = setup({ save: async () => { throw Error('/Users/someone/secret path') } })
  const response = await crash.call('save', { method: 'POST', body: '{}' })
  assert.equal(response.status, 500)
  assert.equal(JSON.stringify(await response.json()).includes('secret'), false)
  assert.match(crash.warnings[0], /secret path/)
})

test('进度按调用 id 查，没在跑的调用只说不在运行', async () => {
  const { call } = setup()
  assert.deepEqual(await (await call('progress?callId=c1')).json(), { ok: true, running: true, elapsedMs: 5, progress: { stage: 'ocr', done: 1, total: 3 } })
  assert.deepEqual(await (await call('progress?callId=other')).json(), { ok: true, running: false })
})

test('打开文件：默认打开配置文件，file 为 sources 时打开视频来源清单，别的值是 400 且不打开', async () => {
  const { call, calls } = setup()
  assert.equal((await call('open', { method: 'POST', body: '{}' })).status, 200)
  assert.equal((await call('open', { method: 'POST', body: '{"file":"sources"}' })).status, 200)
  assert.equal((await call('open', { method: 'POST', body: '{"file":"/etc/hosts"}' })).status, 400)
  assert.deepEqual(calls, [['open', 'config'], ['open', 'sources']])
})

for (const method of ['save', 'restore']) test(method + ' 持久化成功后即使状态查询失败也安排应用配置', async () => {
  const events = []
  const { call } = setup({
    status: async () => { events.push('status'); throw Error('EIO') },
    saved: () => { events.push('apply'); return { dsh: 'now' } },
  })
  const response = await call(method, { method: 'POST', body: '{}' })
  assert.deepEqual(events, ['apply', 'status'])
  assert.equal(response.status, 200)
  const page = await response.json()
  assert.equal(page.version, method === 'save' ? 'v2' : 'v3')
  assert.equal(page.applied.dsh, 'now')
  assert.equal(page.statusWarning, true)
})

test('写盘成功立即应用且不重复，持久化失败不应用', async () => {
  for (const committed of [true, false]) {
    const events = []
    const { call } = setup({
      save: async (_request, published) => {
        if (!committed) throw Error('EIO')
        published()
        events.push('snapshot')
        return { version: 'v3', values: {} }
      },
      saved: () => { events.push('apply'); return { dsh: 'now' } },
    })
    const response = await call('save', { method: 'POST', body: '{}' })
    assert.equal(response.status, committed ? 200 : 500)
    assert.deepEqual(events, committed ? ['apply', 'snapshot'] : [])
  }
})
