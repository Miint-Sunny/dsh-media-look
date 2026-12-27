import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 被测脚本只检查 cwd 下独占的临时目录，不受同时运行的其他测试影响。 */
function runnerEnv(cwd, env) {
  const temp = join(cwd, 'tmp')
  mkdirSync(temp, { recursive: true })
  return { PATH: process.env.PATH ?? '', TMPDIR: temp, MEDIA_LOOK_TEST_TMP: temp, ...env }
}

function runRunner(cwd, args, env) {
  return spawnSync(process.execPath, [join(repo, 'scripts', 'test.mjs'), ...args], {
    cwd,
    env: runnerEnv(cwd, env),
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
      env: runnerEnv(root, env),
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

/** 建一个小仓库：a.test.js 有一项按标记文件决定是否通过，b.test.js 每运行一次就在 counter 里记一笔。 */
async function retryFixture(t, body) {
  const root = await mkdtemp(join(tmpdir(), 'look-test-retry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'test'))
  await writeFile(join(root, 'test', 'a.test.js'), `
    import test from 'node:test'
    import assert from 'node:assert/strict'
    import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
    ${body}
  `)
  await writeFile(join(root, 'test', 'b.test.js'), `
    import test from 'node:test'
    import { appendFileSync } from 'node:fs'
    test('已通过的测试', () => appendFileSync('counter', 'x'))
  `)
  return root
}
const failsOnce = "test('机器慢时会超时', () => { if (!existsSync('flag')) { writeFileSync('flag', ''); assert.fail('用时 5,000 毫秒：超过 100%') } })"

test('--retry-failed 只重新运行没有通过的测试，第二次通过就算通过，并在 GitHub 的运行页面上写明是哪一项', async t => {
  const root = await retryFixture(t, failsOnce)
  const result = runRunner(root, ['js', '--retry-failed', '--test-concurrency=4'], { GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: root })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(await readFile(join(root, 'counter'), 'utf8'), 'x', '已通过的测试不应再运行')
  const warnings = result.stdout.split('\n').filter(line => line.startsWith('::'))
  assert.equal(warnings.length, 1, result.stdout)
  assert.match(warnings[0], /^::warning file=test\/a\.test\.js,line=\d+,title=[^:,]+::机器慢时会超时%0A用时 5,000 毫秒：超过 100%25/)
})

test('--retry-failed 重新运行后仍不通过的测试照常报失败，并写明名称和原因', async t => {
  const root = await retryFixture(t, "test('真的有错误', () => assert.fail('结果不对'))\n" + failsOnce)
  const result = runRunner(root, ['js', '--retry-failed'], { GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: root })
  assert.equal(result.status, 1)
  const lines = result.stdout.split('\n').filter(line => line.startsWith('::'))
  assert.equal(lines.filter(line => line.startsWith('::error ')).length, 1, result.stdout)
  assert.match(lines.find(line => line.startsWith('::error ')), /::真的有错误%0A结果不对/)
  assert.match(lines.find(line => line.startsWith('::warning ')), /::机器慢时会超时%0A/)
})

test('测试文件在加载时就出错，重新运行后仍算失败', async t => {
  const root = await retryFixture(t, "throw Error('加载失败')")
  const result = runRunner(root, ['js', '--retry-failed'], {})
  assert.equal(result.status, 1)
  assert.match(result.stdout, /a\.test\.js/)
})

test('不加 --retry-failed 时不重新运行', async t => {
  const root = await retryFixture(t, failsOnce)
  assert.equal(runRunner(root, ['js'], {}).status, 1)
})

const leaves = "test('留下目录', () => mkdirSync(process.env.TMPDIR + '/look-retry-leak'))"
test('测试都通过但留下了临时目录，加上 --retry-failed 仍算失败', async t => {
  const root = await retryFixture(t, leaves)
  const result = runRunner(root, ['js', '--retry-failed'], {})
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /look-retry-leak/)
})

test('测试中途失败留下的临时目录，重新运行通过后只写明，不算失败', async t => {
  const root = await retryFixture(t, failsOnce + '\n' + leaves)
  const result = runRunner(root, ['js', '--retry-failed'], {})
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /look-retry-leak/)
})
