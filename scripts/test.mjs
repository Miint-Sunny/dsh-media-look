/**
 * 跑当前目录 test/ 下的测试，并检查测试没有在系统临时目录里留下目录。
 * 用法：node scripts/test.mjs <扩展名>… [--retry-failed] [node --test 的参数]。
 * 根目录传 js mjs，mcp/ 传 js；测试范围就是 test/*.test.<扩展名>。
 * --retry-failed 供 GitHub 的工作流使用，需要 Node 24.7 以上：没有通过的测试单独重新运行一次，仍不通过才算失败。
 * GitHub 的机器速度不稳定，偶尔会让正常的测试超时。重新运行后才通过的测试也要写明，以便查明原因。
 * 只看本仓库用到的前缀；临时目录平时和别的程序共用，其他前缀的目录不算。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

const PREFIXES = ['media-look-', 'look-']
const RETRY = '--retry-failed'
// 个别测试把 /tmp 写死，所以 tmpdir() 之外也看 /tmp。测试本脚本时用 MEDIA_LOOK_TEST_TMP 换成独占的目录，否则会把同时运行的其他测试建的目录也算进来。
const parents = [...new Set([process.env.MEDIA_LOOK_TEST_TMP ?? '/tmp', tmpdir()].map(path => { try { return realpathSync(path) } catch { return null } }).filter(Boolean))]

const args = process.argv.slice(2)
// 只把首个以 - 开头的选项之前的参数当扩展名，避免像 --test-name-pattern foo 这样分离的选项值被误判为扩展名。
const firstFlag = args.findIndex(arg => arg.startsWith('-'))
const extensions = firstFlag < 0 ? args : args.slice(0, firstFlag)
const separator = firstFlag >= 0 && args[firstFlag] === '--' ? 1 : 0
const options = firstFlag < 0 ? [] : args.slice(firstFlag + separator)
const flags = options.filter(option => option !== RETRY)
if (!extensions.length) {
  console.error('用法：node scripts/test.mjs js [mjs] [--retry-failed] [node --test 的参数]')
  process.exit(2)
}
const files = readdirSync('test').filter(name => extensions.some(ext => name.endsWith(`.test.${ext}`))).sort().map(name => join('test', name))

if (!files.length) {
  console.error(`未匹配测试文件，请检查 test/ 目录和扩展名 ${extensions.join('、')}。`)
  process.exit(2)
}

const snapshot = () => new Set(parents.flatMap(parent => readdirSync(parent, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && PREFIXES.some(prefix => entry.name.startsWith(prefix)))
  .map(entry => join(parent, entry.name))))

const runTests = (extra, paths) => spawnSync(process.execPath, ['--test', ...flags, ...extra, ...paths], { stdio: 'inherit' }).status

/** 在 GitHub 上写成运行页面上的提示，在本机写成一行文字。level 是 warning 或 error。 */
function report(level, title, { name, file, line, message }) {
  const path = file ? relative(realpathSync(process.env.GITHUB_WORKSPACE ?? process.cwd()), file) : ''
  if (process.env.GITHUB_ACTIONS !== 'true') return console.log(`${title}：${name}（${path}:${line}）`)
  const text = value => value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
  const property = value => text(value).replaceAll(':', '%3A').replaceAll(',', '%2C')
  console.log(`::${level} file=${property(path)},line=${line},title=${property(title)}::${text(`${name}\n${message}`)}`)
}

/** 返回退出码，以及是否有测试在重新运行后才通过。 */
function runWithRetry() {
  const dir = mkdtempSync(join(tmpdir(), 'test-retry-'))
  try {
    const attempt = (number, extra, paths) => {
      const list = join(dir, `failed-${number}.jsonl`)
      const status = runTests([
        `--test-rerun-failures=${join(dir, 'state.json')}`,
        '--test-reporter=spec', '--test-reporter-destination=stdout',
        `--test-reporter=${new URL('test-failures.mjs', import.meta.url)}`, `--test-reporter-destination=${list}`,
        ...extra,
      ], paths)
      return { status, failed: existsSync(list) ? readFileSync(list, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [] }
    }
    const first = attempt(1, [], files)
    if (first.status !== 1 || !first.failed.length) return { status: first.status, retried: false }
    console.log(`\n${first.failed.length} 项测试没有通过，单独重新运行。`)
    const second = attempt(2, ['--test-concurrency=1'], first.failed.every(test => test.file) ? [...new Set(first.failed.map(test => test.file))] : files)
    const same = (a, b) => a.name === b.name && a.file === b.file && a.line === b.line
    for (const test of second.failed) report('error', '测试没有通过', test)
    if (second.status === 0 || second.failed.length) {
      for (const test of first.failed.filter(test => !second.failed.some(other => same(test, other)))) report('warning', '重新运行后才通过的测试', test)
    }
    return { status: second.status, retried: true }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const before = snapshot()
const { status, retried } = options.includes(RETRY) ? runWithRetry() : { status: runTests([], files), retried: false }
const leaked = [...snapshot()].filter(path => !before.has(path)).sort()
if (leaked.length) {
  console.error([
    `测试在临时目录里留下了 ${leaked.length} 个新目录：`,
    ...leaked.map(path => '  ' + path),
    '改法：在测试里找到这个前缀的 mkdtemp，改用 test/support/temp-dir.js 的 tempDir(前缀)，',
    "或者在 mkdtemp 的下一行加 t.after(() => rm(dir, { recursive: true, force: true }))。",
    '产品代码建的目录，要在 close() 或任务结束时删掉，并加一条测试守住。',
  ].join('\n'))
}
// 测试中途失败时可能来不及清理。重新运行后已全部通过的，残留目录只写明，不算失败。
process.exitCode = status === 0 && (!leaked.length || retried) ? 0 : 1
