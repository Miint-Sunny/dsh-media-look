import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileKeys, loadKeys } from '../../lib/look/keys.js'

test('读 KEY=VALUE、export 和带引号的值，跳过注释', async () => {
  const dir = await tempDir('media-look-keys-')
  const file = join(dir, 'keys.env')
  await writeFile(file, '# synthetic key fixture\nMIMO_API_KEY=abc123\nexport OPENAI_API_KEY="sk-xyz"\nGEMINI_API_KEY = \'g-1\'\n\nnot a key line\n')
  const keys = await loadKeys(file)
  assert.equal(keys.get('MIMO_API_KEY'), 'abc123')
  assert.equal(keys.get('OPENAI_API_KEY'), 'sk-xyz')
  assert.equal(keys.get('GEMINI_API_KEY'), 'g-1')
  assert.equal(keys.size, 3)
})

test('key 文件不存在时返回空表', async () => {
  assert.equal((await loadKeys('/nonexistent/keys.env')).size, 0)
})

test('读不了时报错只写错误码，不带文件内容', async () => {
  const dir = await tempDir('media-look-keys-')
  const file = join(dir, 'keys.env')
  await writeFile(file, 'MIMO_API_KEY=very-secret-value\n')
  const read = async () => { const error = new Error('EACCES: very-secret-value'); error.code = 'EACCES'; throw error }
  await assert.rejects(loadKeys(file, read), error => error.code === 'bad_config' && error.message.includes('EACCES') && !error.message.includes('very-secret-value'))
  await chmod(file, 0o600)
})

test('凭据解析器只从指定文件取值，创建、更换和删除立即生效', async t=>{
  const { createKeyResolver }=await import('../../lib/look/keys.js')
  const { rm,rename,utimes }=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'look-key-refresh-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'keys.env'), next=join(dir,'new.env')
  const resolveKey=createKeyResolver(file)
  assert.equal(await resolveKey('PATH'),undefined)
  await writeFile(file,'VALUE=first');await utimes(file,1000000,1000000)
  assert.equal(await resolveKey('VALUE'),'first')
  await writeFile(next,'VALUE=other');await utimes(next,1000000,1000000);await rename(next,file)
  assert.equal(await resolveKey('VALUE'),'other')
  await writeFile(file,'VALUE=updated');assert.equal(await resolveKey('VALUE'),'updated')
  await rm(file);assert.equal(await resolveKey('VALUE'),undefined)
})

test('密钥文件的查询结果写明密钥在哪个文件、叫什么名字，密钥被拒绝时提示更新这里', async () => {
  const file = join(await tempDir('media-look-keys-'), 'keys.env')
  await writeFile(file, 'GEMINI_API_KEY=fixture\n')
  const found = await fileKeys(file)('gemini', 'GEMINI_API_KEY')
  assert.equal(found.where, `密钥文件 ${file} 中的 GEMINI_API_KEY`)
})
