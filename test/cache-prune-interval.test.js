import test from 'node:test'
import assert from 'node:assert/strict'
import { Cache } from '../lib/cache.js'
import { createIo } from '../lib/io.js'
import { resolveConfig } from '../lib/dsh-config.js'
import { cacheFiles } from './support/cache-files.js'

test('一段时间内多次写入缓存只回收一次，过了间隔再写入时回收', async () => {
  let now = 0
  const pruned = [], written = []
  const store = { write: async key => { written.push(key) }, read: async () => undefined, remove: async () => {}, pruneArtifacts: async policy => { pruned.push(policy.now) } }
  const cache = new Cache({ store, now: () => now, ttlMs: 1e9, maxBytes: 1e9, pruneIntervalMs: 60_000 })
  await cache.put('a', 1); await cache.put('b', 2)
  now = 59_999; await cache.put('c', 3)
  now = 60_000; await cache.put('d', 4)
  assert.deepEqual(written, ['a', 'b', 'c', 'd'])
  assert.deepEqual(pruned, [0, 60_000])
})

test('距上次回收不足间隔时导出不回收，过了间隔再导出时按容量回收', async t => {
  const files = await cacheFiles(t)
  let now = Date.now()
  const io = createIo(resolveConfig({ cache: { dir: files.root, maxGB: 0.001, pruneIntervalSeconds: 60 } }), { now: () => now, env: {}, lock: async (_key, _signal, work) => work() })
  const data = { json: '{}', markdown: '#', srt: '' }
  await io.export('a', data)
  await files.write('media/b/image.jpg', 'x'.repeat(1_100_000), now - 1000)
  now += 59_000
  await io.export('a', data)
  assert.equal(await files.exists('media/b/image.jpg'), true)
  now += 1000
  await io.export('a', data)
  assert.equal(await files.exists('media/b/image.jpg'), false)
})

test('损坏的 null、版本和时间无效的缓存均可在读取或回收时移除', async () => {
  const { FileStore } = await import('../lib/io.js')
  const { tempDir } = await import('./support/temp-dir.js')
  const store = new FileStore(await tempDir('look-invalid-cache-'))
  const cache = new Cache({ store, now: () => 100, ttlMs: 1000, maxBytes: 10000 })
  for (const [i, raw] of ['null', '{"createdAt":10,"version":2}', '{"createdAt":null,"version":1}'].entries()) {
    await store.write('read-' + i, raw)
    assert.equal(await cache.get('read-' + i), undefined)
    assert.equal(await store.read('read-' + i), undefined)
    await store.write('prune-' + i, raw)
  }
  await cache.prune()
  assert.deepEqual(await store.list(), [])
})
