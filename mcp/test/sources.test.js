import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSources } from '../../lib/look/sources.js'

async function setup(t, sourceHashes) {
  const dir = await mkdtemp(join(tmpdir(), 'look-sources-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings = []
  let clock = Date.UTC(2026, 10, 4, 2)
  const sources = createSources({ sourceHashes, file: join(dir, 'sources.jsonl'), withLock: async (_key, _signal, work) => work(), warn: message => warnings.push(message), now: () => clock })
  const video = async (name, bytes) => { const path = join(dir, name); await writeFile(path, bytes); return path }
  return { dir, sources, warnings, video, tick: ms => { clock += ms } }
}
const rows = async sources => (await readFile(sources.file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))

test('同一链接同一文件只记一行，再下载时更新时间、补上保存位置；链接里的凭据参数去掉', async t => {
  const { sources, video, tick } = await setup(t)
  const path = await video('a.mp4', 'same bytes')
  await sources.record({ url: 'https://www.bilibili.com/video/BV1AbCdEf123?p=2&access_token=secret&sign=abc#t=30', title: '讲座', durationSec: 600, path })
  tick(60000)
  await sources.record({ url: 'https://www.bilibili.com/video/BV1AbCdEf123?p=2&access_token=other', title: '讲座', durationSec: 600, path, savedTo: '/Users/me/Movies/a.mp4' })
  const [row] = await rows(sources)
  assert.equal((await rows(sources)).length, 1)
  assert.equal(row.url, 'https://www.bilibili.com/video/BV1AbCdEf123?p=2')
  assert.equal(row.downloadedAt, '2026-11-04T02:01:00.000Z')
  assert.deepEqual(row.savedTo, ['/Users/me/Movies/a.mp4'])
  assert.equal(row.platform, 'bilibili.com')
  assert.match(row.sha256, /^[0-9a-f]{64}$/)
  assert.equal(await sources.count(), 1)
})

test('文件内容变了算新的一行；坏行原样保留', async t => {
  const { sources, video } = await setup(t)
  await writeFile(sources.file, 'not json\n')
  await sources.record({ url: 'https://www.bilibili.com/video/BV1', title: 'A', durationSec: 1, path: await video('a.mp4', 'one') })
  await sources.record({ url: 'https://www.bilibili.com/video/BV1', title: 'A', durationSec: 1, path: await video('b.mp4', 'two') })
  const lines = (await readFile(sources.file, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[0], 'not json')
})

test('写不上清单时只发警告，不抛错', async t => {
  const { dir, warnings, video } = await setup(t)
  const locked = join(dir, 'locked')
  // 只读的空目录：建不了清单文件，测试结束时整个临时目录照样删得掉。
  await mkdir(locked); await chmod(locked, 0o500)
  const sources = createSources({ file: join(locked, 'sources.jsonl'), withLock: async (_key, _signal, work) => work(), warn: message => warnings.push(message) })
  await sources.record({ url: 'https://www.bilibili.com/video/BV1', durationSec: 1, path: await video('a.mp4', 'one') })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /视频来源清单未能写入/)
  assert.equal(await sources.count(), 0)
})

for (const failure of ['get', 'set']) {
  test('哈希缓存 ' + failure + ' 失败不影响可写的来源清单', async t => {
    const { sources, video, warnings } = await setup(t, {
      async get() {}, async set() {},
      async [failure]() { throw Object.assign(Error('缓存无权限'), { code: 'EACCES' }) },
    })
    const path = await video('new.mp4', 'abc')
    await sources.record({ path, url: 'https://example.com/video' })
    assert.equal(await sources.count(), 1)
    assert.equal((await rows(sources))[0].sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    assert.deepEqual(warnings, [])
  })
}

test('哈希缓存失败不能掩盖源文件变化或取消', async t => {
  const { fileVersionHash } = await import('../../lib/snapshot.js')
  const { video } = await setup(t)
  const path = await video('changed.mp4', 'before')
  const store = { async get() { await writeFile(path, 'after'); throw Error('缓存读取失败') } }
  await assert.rejects(fileVersionHash(path, { store }), /文件.*变化/)
  const cancel = new AbortController()
  store.get = async () => { cancel.abort(); throw Error('缓存读取失败') }
  await assert.rejects(fileVersionHash(path, { store, signal: cancel.signal }), { name: 'AbortError' })
})
