import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { exclusiveFiles } from '../../lib/look/export-files.js'

async function directory(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-export-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('写入中断时最终文件尚不可见，重试能用同一个名字保存', async t => {
  const dir = await directory(t)
  const target = join(dir, 'result.md')
  const module = new URL('../../lib/look/export-files.js', import.meta.url)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { exclusiveFiles } from ${JSON.stringify(module.href)}
    async function* interrupted() { yield Buffer.from('未写完'); process.exit(73) }
    await exclusiveFiles([[process.argv[1], interrupted()]], p => p)
  `, target], { timeout: 60000 })
  assert.equal(child.status, 73, child.stderr?.toString())
  await assert.rejects(readFile(target), { code: 'ENOENT' })
  await exclusiveFiles([[target, '完整内容']], p => p)
  assert.equal(await readFile(target, 'utf8'), '完整内容')
})

test('并发保存只公开一份完整的内容，失败的导出不留临时文件', async t => {
  const dir = await directory(t)
  const target = join(dir, 'result.md')
  const results = await Promise.allSettled(['甲', '乙'].map(text =>
    exclusiveFiles([[target, text.repeat(10000)]], p => p)))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'not_file')
  assert.match(await readFile(target, 'utf8'), /^(?:甲{10000}|乙{10000})$/)
  assert.deepEqual(await readdir(dir), ['result.md'])
})

test('已获准的目录改名后，组内失败会收回原目录的成果，保留接替目录的同名文件', async t => {
  const root=await directory(t), dest=join(root,'output'), moved=join(root,'moved'), replacement=join(root,'other')
  await mkdir(dest); await mkdir(replacement)
  await writeFile(join(replacement,'article.md'),'其他目录的文件')
  const md=join(dest,'article.md'), png=join(dest,'article.png')
  const guard=async path=>{
    if (path===png) {
      assert.equal(await readFile(md,'utf8'),'本次正文')
      await rename(dest,moved); await rename(replacement,dest)
      throw Object.assign(new Error('导出位置已改变'),{code:'denied'})
    }
    return path
  }
  await assert.rejects(exclusiveFiles([[md,'本次正文'],[png,'图']],guard),{code:'denied'})
  assert.deepEqual(await readdir(moved),[])
  assert.equal(await readFile(md,'utf8'),'其他目录的文件')
})

test('临时文件写完以后调换两个真实目录，拒绝发布并从原目录清除临时文件', async t => {
  const root=await directory(t), dest=join(root,'output'), other=join(root,'other'), moved=join(root,'moved')
  await mkdir(dest); await mkdir(other)
  const path=join(dest,'result')
  let n=0
  const guard=async target=>{
    if (++n===2) {await rename(dest,moved); await rename(other,dest)}
    return target
  }
  await assert.rejects(exclusiveFiles([[path,'完整内容']],guard),{code:'denied'})
  assert.deepEqual(await readdir(dest),[])
  assert.deepEqual(await readdir(moved),[])
})

test('最后一次发布检查时取消会回滚整组，原路径可以立即重试', async t => {
  const dir = await directory(t)
  const files = [[join(dir, 'one.md'), 'text'], [join(dir, 'two.png'), 'image']]
  const cancel = new AbortController()
  let checks = 0
  await assert.rejects(exclusiveFiles(files, path => {
    if (++checks === 4) cancel.abort()
    return path
  }, cancel.signal), { name: 'AbortError' })
  assert.deepEqual(await readdir(dir), [])
  await exclusiveFiles(files, path => path)
  assert.equal(await readFile(files[0][0], 'utf8'), 'text')
})
