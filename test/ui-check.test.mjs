import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tempDir } from './support/temp-dir.js'

test('界面检查只在独立目录准备样本，保留用户的同名目录', async () => {
  const root = await tempDir('look-ui-check-')
  const names = ['home', 'look-home', 'samples', 'work']
  for (const name of names) {
    await mkdir(join(root, name))
    await writeFile(join(root, name, 'keep'), 'existing')
  }
  // 仅执行准备目录的部分，不启动模型或宿主。
  const source = await readFile(new URL('../scripts/ui-check.sh', import.meta.url), 'utf8')
  const setup = source.slice(0, source.indexOf('\npython3 -I'))
  const prepare = () => execFileSync('/bin/sh', ['-c', setup + '\nprintf "%s" "$V"', 'ui-check.sh', root], { encoding: 'utf8' })
  const first = prepare()
  for (const name of names) assert.equal(await readFile(join(root, name, 'keep'), 'utf8'), 'existing')
  assert.notEqual(prepare(), first)
})
