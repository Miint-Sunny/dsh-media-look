import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createFolderViews } from '../../lib/look/folder.js'

async function fixture(t, { metadataConcurrency = 2, maxItems = 5 } = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'look-folder-concurrency-')))
  const names = ['a.wav', 'b.wav', 'c.wav', 'd.wav', 'e.wav', 'f.wav', 'g.wav']
  for (const name of [...names].reverse()) await fs.writeFile(join(dir, name), 'synthetic')
  const gates = new Map(names.map(name => [name, Promise.withResolvers()]))
  const closed = new Map(names.map(name => [name, Promise.withResolvers()]))
  const observed = new Set(), started = [], operations = []
  const controller = new AbortController()
  let active = 0, peak = 0
  const nativeOpen = fs.open
  const opened = t.mock.method(fs, 'open', async (path, ...args) => {
    const handle = await nativeOpen(path, ...args)
    if (String(path).startsWith(dir + '/')) {
      const close = handle.close.bind(handle)
      handle.close = async () => { await close(); closed.get(basename(path))?.resolve() }
    }
    return handle
  })
  syncBuiltinESMExports()
  t.after(async () => {
    controller.abort()
    for (const gate of gates.values()) gate.resolve()
    await Promise.allSettled(operations)
    opened.mock.restore(); syncBuiltinESMExports()
    await fs.rm(dir, { recursive: true, force: true })
  })
  const config = createConfig(Schema).resolveConfig({ look: { folder: { metadataConcurrency, maxItems } } })
  const api = createFolderViews({ config, probe: async (path, options) => {
    const name = basename(path)
    active++; peak = Math.max(peak, active); started.push(name)
    for (const changed of observed) changed()
    try {
      await gates.get(name).promise
      options.signal?.throwIfAborted()
      return { durationSec: names.indexOf(name) + 1, hasVideo: false }
    } finally { active-- }
  } })
  return {
    dir, names, gates, closed, started, controller,
    active: () => active, peak: () => peak,
    look() {
      const operation = api.lookFolder({ realPath: dir }, { denyFilter: async () => async () => false }, { signal: controller.signal })
      operations.push(operation)
      operation.catch(() => {})
      return operation
    },
    async waitStarted(count) {
      if (started.length >= count) return
      const ready = Promise.withResolvers()
      const changed = () => { if (started.length >= count) ready.resolve() }
      observed.add(changed)
      // 仅为缺少进展的实现结束测试；并发与完成顺序由闸门决定。
      const deadline = setTimeout(ready.resolve, 20000)
      try { await ready.promise; assert.ok(started.length >= count, `已启动 ${started.length} 项，预期至少 ${count} 项`) }
      finally { clearTimeout(deadline); observed.delete(changed) }
    },
  }
}

test('元数据最多并发指定项数，乱序完成仍保留排序、编号与 maxItems', async t => {
  const f = await fixture(t)
  const work = f.look()
  await f.waitStarted(2)
  assert.deepEqual([...f.started].sort(), ['a.wav', 'b.wav'])
  for (const [name, next] of [['b.wav', 3], ['c.wav', 4], ['d.wav', 5]]) {
    f.gates.get(name).resolve()
    await f.waitStarted(next)
    assert.equal(f.active(), 2)
  }
  f.gates.get('e.wav').resolve()
  await f.closed.get('e.wav').promise
  f.gates.get('a.wav').resolve()
  const result = await work
  assert.equal(f.peak(), 2)
  assert.equal(f.active(), 0)
  assert.deepEqual([...f.started].sort(), ['a.wav', 'b.wav', 'c.wav', 'd.wav', 'e.wav'])
  assert.deepEqual(result.material, [
    'item1｜a.wav｜音频｜0:01｜1 KB', 'item2｜b.wav｜音频｜0:02｜1 KB',
    'item3｜c.wav｜音频｜0:03｜1 KB', 'item4｜d.wav｜音频｜0:04｜1 KB', 'item5｜e.wav｜音频｜0:05｜1 KB',
  ])
  assert.deepEqual(result.ui.toc, f.names.slice(0, 5).map((label, index) => ({ anchor: `item${index + 1}`, label })))
  assert.equal(result.partial, true)
  assert.match(result.lines.join(' '), /共 7 项，列出前 5 项，还有 2 项未列出/)
})

for (const interrupted of ['failure', 'cancel']) test(`元数据 ${interrupted} 后停止排队项，等待已启动任务与文件描述符结束`, async t => {
  const f = await fixture(t)
  let settled = false
  const work = f.look().finally(() => { settled = true })
  work.catch(() => {})
  await f.waitStarted(2)
  const reason = interrupted === 'failure'
    ? Object.assign(new Error('fixture timeout'), { code: 'PROCESS_INTERRUPTED', interruption: 'timeout' })
    : new Error('fixture cancellation')
  if (interrupted === 'cancel') { f.controller.abort(reason); f.gates.get('a.wav').resolve() }
  else f.gates.get('a.wav').reject(reason)
  await f.closed.get('a.wav').promise
  await turn()
  assert.equal(settled, false, '另一项尚未结束时不能结束目录查询')
  assert.equal(f.active(), 1)
  assert.deepEqual([...f.started].sort(), ['a.wav', 'b.wav'])
  f.gates.get('b.wav').resolve()
  await assert.rejects(work, error => error === reason)
  await f.closed.get('b.wav').promise
  assert.equal(f.active(), 0)
  assert.deepEqual([...f.started].sort(), ['a.wav', 'b.wav'])
})

test('普通格式错误仅省略该项元数据，其余项继续完成', async t => {
  const f = await fixture(t, { maxItems: 3 })
  const work = f.look()
  await f.waitStarted(2)
  f.gates.get('a.wav').reject(new Error('invalid media format'))
  f.gates.get('b.wav').resolve()
  f.gates.get('c.wav').resolve()
  const result = await work
  assert.deepEqual(result.material, ['item1｜a.wav｜1 KB', 'item2｜b.wav｜音频｜0:02｜1 KB', 'item3｜c.wav｜音频｜0:03｜1 KB'])
  assert.equal(f.active(), 0)
})
