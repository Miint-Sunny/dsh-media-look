import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sha = text => createHash('sha256').update(text).digest('hex')
const ioModule = fileURLToPath(new URL('../lib/io.js', import.meta.url)), configModule = fileURLToPath(new URL('../lib/dsh-config.js', import.meta.url))

// 每次在新进程里查看：进程内的哈希记录从空开始，只能用缓存里存下的记录。
function lookInNewProcess(cache, file) {
  const script = `const { createIo } = await import(${JSON.stringify(ioModule)}); const { resolveConfig } = await import(${JSON.stringify(configModule)})
    const io = createIo(resolveConfig({ cache: { dir: process.argv[1] } }), { env: {} }); await io.initialize()
    process.stdout.write(await io.withSource(process.argv[2], { allowedRoots: [process.argv[3]] }, source => source.sha256))`
  return execFileSync(process.execPath, ['--input-type=module', '-e', script, cache, file, dirname(file)], { encoding: 'utf8' })
}

test('内容哈希按文件版本存进缓存：新进程查看同一版本的文件直接用记录的哈希，文件改了重新计算', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-hash-store-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cache = join(dir, 'cache'), file = join(dir, 'media', 'clip.mp4')
  await mkdir(dirname(file)); await writeFile(file, 'generated clip bytes')
  const first = lookInNewProcess(cache, file)
  assert.equal(first, sha('generated clip bytes'))
  const entries = join(cache, 'entries')
  const records = []
  for (const name of await readdir(entries)) {
    const record = JSON.parse(await readFile(join(entries, name), 'utf8'))
    if (record.value === first) records.push(join(entries, name))
  }
  assert.equal(records.length, 1)
  const forged = 'f'.repeat(64)
  await writeFile(records[0], JSON.stringify({ ...JSON.parse(await readFile(records[0], 'utf8')), value: forged }))
  assert.equal(lookInNewProcess(cache, file), forged, '同一版本直接用记录，不再读文件')
  await writeFile(file, 'changed clip bytes!!')
  assert.equal(lookInNewProcess(cache, file), sha('changed clip bytes!!'), '文件改了按新版本重新计算')
})
