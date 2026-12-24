import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

function runRunner(cwd, args, env) {
  return spawnSync(process.execPath, [join(repo, 'scripts', 'test.mjs'), ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
  })
}

test('scripts/test.mjs 把带独立值的 Node 测试选项和值一起转发', async t => {
  const root = await mkdtemp(join(tmpdir(), 'look-test-runner-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const testDir = join(root, 'test')
  const fooMarker = join(root, 'foo-ran')
  const barMarker = join(root, 'bar-ran')
  await mkdir(testDir)
  await writeFile(join(testDir, 'a.test.js'), `
    import test from 'node:test'
    import { writeFileSync } from 'node:fs'
    test('foo', () => writeFileSync(process.env.FOO_MARKER, 'ran'))
  `)
  await writeFile(join(testDir, 'b.test.js'), `
    import test from 'node:test'
    import { writeFileSync } from 'node:fs'
    test('bar', () => writeFileSync(process.env.BAR_MARKER, 'ran'))
  `)
  const env = { FOO_MARKER: fooMarker, BAR_MARKER: barMarker }

  const equals = runRunner(root, ['js', '--test-name-pattern=foo'], env)
  assert.equal(equals.status, 0, equals.stderr || equals.stdout)
  assert.equal(existsSync(fooMarker), true, '等号形式应运行 foo')
  assert.equal(existsSync(barMarker), false, '等号形式不应运行 bar')

  await unlink(fooMarker)
  const separate = runRunner(root, ['js', '--test-name-pattern', 'foo'], env)
  assert.equal(separate.status, 0, separate.stderr || separate.stdout)
  assert.equal(existsSync(fooMarker), true, '独立参数值形式也应运行 foo')
  assert.equal(existsSync(barMarker), false, '独立参数值形式不应运行 bar')

  await unlink(fooMarker)
  const separator = runRunner(root, ['js', '--', '--test-name-pattern', 'foo'], env)
  assert.equal(separator.status, 0, separator.stderr || separator.stdout)
  assert.equal(existsSync(fooMarker), true, '首个 -- 应仅作为脚本与 Node 选项之间的分隔符')
  assert.equal(existsSync(barMarker), false, '分隔符后的 foo 过滤条件应生效')

  await t.test('pnpm test -- 转发测试名称筛选条件', async t => {
    await unlink(fooMarker)
    await writeFile(join(root, 'package.json'), JSON.stringify({
      name: 'runner-fixture', private: true,
      scripts: { test: `node ${JSON.stringify(join(repo, 'scripts', 'test.mjs'))} js` },
    }))
    const pnpm = spawnSync('pnpm', ['test', '--', '--test-name-pattern', 'foo'], {
      cwd: root,
      env: { PATH: process.env.PATH ?? '', ...env },
      encoding: 'utf8',
    })
    if (pnpm.error?.code === 'ENOENT') return t.skip('在 PATH 中未找到 pnpm 命令。')
    assert.ifError(pnpm.error)
    assert.equal(pnpm.status, 0, pnpm.stderr || pnpm.stdout)
    assert.equal(existsSync(fooMarker), true, 'pnpm test -- 的 foo 用例应运行')
    assert.equal(existsSync(barMarker), false, 'pnpm test -- 的 bar 用例应被过滤')
  })
})

test('指定扩展名没有文件时不启动自动发现', async t => {
  const root = await mkdtemp(join(tmpdir(), 'look-no-tests-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const marker = join(root, 'ran')
  await mkdir(join(root, 'test'))
  await writeFile(join(root, 'test', 'only.test.js'), "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, 'ran')")
  const result = runRunner(root, ['mjs', '--test-timeout=180000'], { MARKER: marker })
  assert.equal(existsSync(marker), false)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /mjs/)
})
