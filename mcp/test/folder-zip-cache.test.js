import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { cleanupZipEntries, zipEntriesDir } from '../../lib/look/folder.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createPathGuard, outputRootCheck } from '../../lib/look/paths.js'
import { createLookService } from '../../lib/look/service.js'
import { windowsZip } from './fixtures/doc/windows-zip.js'
import { nextCall } from './fixtures/tool-call.js'

const zipBytes = text => windowsZip([{ name: 'note.txt', data: text, method: 0 }])
const stamp = new Date(1600000000000)

async function setup(t) {
  const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'look-zip-cache-')))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const config = createConfig(Schema).resolveConfig({ offlineOnly: true, deniedPaths: [] })
  const tmpDir = join(dir, 'work')
  const guard = createPathGuard({ allowedRoots: [dir], deniedPaths: [], cwd: dir, configFile: 'fixture' })
  const docs = createDocs({ config, tmpDir })
  const service = createLookService({ config, guard, docs, tmpDir, jobs: createJobs({ keepMs: 60000 }), waitMs: 30000 })
  const target = join(dir, 'pack.zip')
  await fs.writeFile(target, zipBytes('alpha'))
  await fs.utimes(target, stamp, stamp)
  // 解压目录下的文件（含半成品）；空的分组目录不算条目。
  const outputs = async () => {
    const root = zipEntriesDir(tmpDir)
    const names = await fs.readdir(root, { recursive: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    const files = []
    for (const name of names) if ((await fs.lstat(join(root, name))).isFile()) files.push(name)
    return files.sort()
  }
  return { dir, tmpDir, target, service, outputs }
}

function replaceFs(t, name, implementation) {
  const mocked = t.mock.method(fs, name, implementation)
  syncBuiltinESMExports()
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports() })
}

async function hiddenCache(t) {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'look-zip-home-')))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'Documents'), zipDir = zipEntriesDir(join(home, '.media-look', 'cache'))
  const target = join(cwd, 'pack.zip')
  await fs.mkdir(cwd)
  await fs.mkdir(zipDir, { recursive: true })
  await fs.writeFile(target, zipBytes('alpha'))
  const config = createConfig(Schema).resolveConfig({ offlineOnly: true, deniedPaths: [] })
  const start = async (entry, options = {}) => {
    const docs = createDocs({ config, tmpDir: home })
    const check = outputRootCheck(zipDir)
    await check()
    const guard = createPathGuard({ home, cwd, configFile: 'fixture', deniedPaths: [], outputRoots: new Map([[zipDir, check]]),
      allowedRoots: entry === 'mcp' ? [home] : [cwd], explicitRoots: [], ...options })
    return createLookService({ config, guard, docs, zipDir, tmpDir: home, jobs: createJobs({ keepMs: 60000 }), waitMs: 30000 })
  }
  const extract = async service => {
    const first = await service.zoom({ target, at: 'item1' })
    assert.equal(first.kind, 'doc', first.lines.join(' '))
    assert.match(first.material.join(' '), /alpha/)
    return nextCall(first.next.find(line => line.startsWith('look_zoom(')))
  }
  return { target, zipDir, start, extract }
}

for (const entry of ['mcp', 'dsh']) {
  test(`ZIP 文本在隐藏缓存中，${entry.toUpperCase()} 重启后仍可按提示续读和搜索`, async t => {
    const { start, extract } = await hiddenCache(t)
    const next = await extract(await start(entry))
    const service = await start(entry)
    const zoom = await service.zoom(next), found = await service.find({ target: next.target, query: 'alpha' })
    assert.deepEqual([zoom.code ?? zoom.kind, found.code ?? found.kind], ['doc', 'doc'])
    assert.match(zoom.material.join(' '), /alpha/)
    assert.equal(found.ui.hits.items.length, 1)
  })
}

test('ZIP 续读按本次调用的允许目录、禁止路径和原压缩包版本检查', async t => {
  const { target, start, extract } = await hiddenCache(t)
  const next = await extract(await start('mcp'))
  for (const options of [{ allowedRoots: [] }, { deniedPaths: [target] }, { deniedPaths: [next.target] }]) {
    const service = await start('dsh', options)
    assert.equal((await service.zoom(next)).code, 'denied')
  }
  const service = await start('dsh')
  assert.equal((await service.zoom(next)).kind, 'doc')
  await fs.writeFile(target, zipBytes('bravo'))
  assert.equal((await service.zoom(next)).code, 'denied')
})

test('ZIP 续读不授权同目录的其他文本和改写过的副本，显式允许的目录仍可读取', async t => {
  const { zipDir, start, extract } = await hiddenCache(t)
  const service = await start('mcp'), next = await extract(service)
  const other = join(dirname(next.target), 'other.txt')
  await fs.copyFile(next.target, other)
  assert.equal((await service.look({ target: other })).code, 'denied')
  await fs.writeFile(next.target, 'bravo')
  assert.equal((await service.find({ target: next.target, query: 'bravo' })).code, 'denied')
  const fresh = await extract(service)
  assert.notEqual(fresh.target, next.target)
  assert.equal((await service.zoom(fresh)).kind, 'doc')
  const explicit = await start('mcp', { allowedRoots: [zipDir], explicitRoots: [zipDir] })
  assert.match((await explicit.zoom(next)).material.join(' '), /bravo/)
  assert.match((await explicit.look({ target: other })).material.join(' '), /alpha/)
})

test('ZIP 解压目录被移动后，即使来源记录仍在，也不能用新路径续读', async t => {
  const { zipDir, start, extract } = await hiddenCache(t)
  const service = await start('mcp'), next = await extract(service)
  const moved = join(zipDir, 'a'.repeat(64))
  await fs.rename(dirname(next.target), moved)
  assert.equal((await service.zoom({ ...next, target: join(moved, 'note.txt') })).code, 'denied')
})

test('嵌套 ZIP 续读时检查外层压缩包的读取权限', async t => {
  const { target, start } = await hiddenCache(t)
  await fs.writeFile(target, windowsZip([{ name: 'folder/inner.zip', data: zipBytes('alpha') }]))
  const service = await start('mcp')
  const open = async args => {
    const result = await service.zoom(args)
    assert.equal(result.kind, 'doc', result.lines.join(' '))
    return nextCall(result.next.find(line => line.startsWith('look_zoom(')))
  }
  const next = await open(await open({ target, at: 'item1' }))
  assert.equal((await service.zoom(next)).kind, 'doc')
  const restricted = await start('dsh', { deniedPaths: [target] })
  assert.equal((await restricted.zoom(next)).code, 'denied')
})

test('ZIP 同版本复用条目，等长同 mtime 原子替换后 service.zoom 读取新正文', async t => {
  const { dir, tmpDir, target, service, outputs } = await setup(t)
  const first = await service.zoom({ target, at: 'item1' })
  assert.equal(first.kind, 'doc', first.lines.join(' '))
  assert.match(first.material.join(' '), /alpha/)
  const saved = await outputs()
  assert.equal(saved.length, 1)
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /alpha/)
  assert.deepEqual(await outputs(), saved)

  const before = await fs.stat(target)
  const replacement = join(dir, 'replacement.zip')
  await fs.writeFile(replacement, zipBytes('bravo'))
  await fs.utimes(replacement, stamp, stamp)
  await fs.rename(replacement, target)
  const after = await fs.stat(target)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.notEqual(after.ino, before.ino)
  const second = await service.zoom({ target, at: 'item1' })
  assert.equal(second.kind, 'doc', second.lines.join(' '))
  assert.match(second.material.join(' '), /bravo/)
  assert.doesNotMatch(second.material.join(' '), /alpha/)
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /bravo/)
  assert.equal((await outputs()).length, 2)
  assert.deepEqual(await fs.readdir(tmpDir), ['zip-entries'], '只保留已解压条目')
})

test('ZIP 列目录后被替换时拒绝混合两个版本，不发布解压结果', async t => {
  const { dir, target, service, outputs } = await setup(t)
  const replacement = join(dir, 'replacement.zip')
  await fs.writeFile(replacement, zipBytes('bravo'))
  await fs.utimes(replacement, stamp, stamp)
  const nativeOpen = fs.open
  let replaced = false
  replaceFs(t, 'open', async (path, ...args) => {
    const handle = await nativeOpen(path, ...args)
    if (path === target) {
      const read = handle.read.bind(handle)
      handle.read = async (buffer, offset, length, position) => {
        // ZIP32 本地头为 30 字节，样张文件名之后就是条目正文。
        if (!replaced && position === 30 + Buffer.byteLength('note.txt')) {
          replaced = true
          await fs.rename(replacement, target)
        }
        return read(buffer, offset, length, position)
      }
    }
    return handle
  })
  const failed = await service.zoom({ target, at: 'item1' })
  assert.equal(replaced, true)
  assert.equal(failed.kind, 'error')
  assert.equal(failed.code, 'denied')
  assert.deepEqual(await outputs(), [])
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /bravo/)
})

test('ZIP 条目 CRC 读取失败不留文件，修复后可重新读取', async t => {
  const { target, service, outputs } = await setup(t)
  const corrupt = zipBytes('alpha')
  corrupt[30 + Buffer.byteLength('note.txt')] ^= 1
  await fs.writeFile(target, corrupt)
  const failed = await service.zoom({ target, at: 'item1' })
  assert.equal(failed.kind, 'error')
  assert.equal(failed.code, 'unsupported')
  assert.match(failed.lines.join(' '), /CRC/)
  assert.deepEqual(await outputs(), [])
  await fs.writeFile(target, zipBytes('alpha'))
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /alpha/)
})

test('ZIP 条目写入时取消，不留下半成品，重试可正常读取', async t => {
  const { tmpDir, target, service, outputs } = await setup(t)
  const controller = new AbortController()
  const nativeWriteFile = fs.writeFile
  replaceFs(t, 'writeFile', async (path, data, options) => {
    const written = await nativeWriteFile(path, data, options)
    if (String(path).startsWith(zipEntriesDir(tmpDir))) controller.abort()
    return written
  })
  const failed = await service.zoom({ target, at: 'item1' }, { scope: { signal: controller.signal } })
  assert.equal(failed.kind, 'error')
  assert.deepEqual(await outputs(), [])
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /alpha/)
})

test('ZIP 条目写入失败时移除半成品，重试可正常读取', async t => {
  const { tmpDir, target, service, outputs } = await setup(t)
  const nativeWriteFile = fs.writeFile
  let fail = true
  replaceFs(t, 'writeFile', async (path, data, options) => {
    if (fail && String(path).startsWith(zipEntriesDir(tmpDir))) {
      fail = false
      await nativeWriteFile(path, data.subarray(0, 1), options)
      throw Object.assign(new Error('fixture write failure'), { code: 'EIO' })
    }
    return nativeWriteFile(path, data, options)
  })
  const failed = await service.zoom({ target, at: 'item1' })
  assert.equal(failed.kind, 'error')
  assert.match(failed.lines.join(' '), /fixture write failure/)
  assert.deepEqual(await outputs(), [])
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /alpha/)
})

test('解压条目最后一次使用超过保留期后清理，期间再次使用会顺延', async t => {
  const { tmpDir, target, service, outputs } = await setup(t)
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /alpha/)
  const root = zipEntriesDir(tmpDir), [file] = await outputs()
  const age = async () => { const old = new Date(Date.now() - 2 * 3600_000); await fs.utimes(join(root, file), old, old); await fs.utimes(join(root, file, '..'), old, old) }
  await age()
  assert.match((await service.zoom({ target, at: 'item1' })).material.join(' '), /alpha/)
  await cleanupZipEntries(root, { ttlMs: 3600_000 })
  assert.deepEqual(await outputs(), [file], '刚用过的条目保留')
  await age()
  await cleanupZipEntries(root, { ttlMs: 3600_000 })
  assert.deepEqual(await outputs(), [], '超过保留期的条目删除')
})

test('等长改写解压副本后重新查看原 ZIP，不覆盖修改稿', async t => {
  const { service, target, tmpDir, outputs } = await setup(t)
  const read = () => service.zoom({ target, at: 'item1' })
  await read()
  const modified = join(zipEntriesDir(tmpDir), (await outputs())[0])
  await fs.writeFile(modified, 'bravo')
  assert.match((await read()).material.join(' '), /alpha/)
  assert.equal(await fs.readFile(modified, 'utf8'), 'bravo')
  assert.match((await read()).material.join(' '), /alpha/)
  assert.equal((await outputs()).length, 2)
})
