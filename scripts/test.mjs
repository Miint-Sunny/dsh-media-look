/**
 * 跑当前目录 test/ 下的测试，并检查测试没有在系统临时目录里留下目录。
 * 用法：node scripts/test.mjs <扩展名>… [node --test 的参数]。
 * 根目录传 js mjs，mcp/ 传 js；测试范围就是 test/*.test.<扩展名>。
 * 只看本仓库用到的前缀；临时目录平时和别的程序共用，其他前缀的目录不算。
 */
import { readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const PREFIXES = ['media-look-', 'look-']
// 个别测试把 /tmp 写死，所以 tmpdir() 之外也看 /tmp。
const parents = [...new Set(['/tmp', tmpdir()].map(path => { try { return realpathSync(path) } catch { return null } }).filter(Boolean))]

const args = process.argv.slice(2)
// 只把首个以 - 开头的选项之前的参数当扩展名，避免像 --test-name-pattern foo 这样分离的选项值被误判为扩展名。
const firstFlag = args.findIndex(arg => arg.startsWith('-'))
const extensions = firstFlag < 0 ? args : args.slice(0, firstFlag)
const separator = firstFlag >= 0 && args[firstFlag] === '--' ? 1 : 0
const flags = firstFlag < 0 ? [] : args.slice(firstFlag + separator)
if (!extensions.length) {
  console.error('用法：node scripts/test.mjs js [mjs] [node --test 的参数]')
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

const before = snapshot()
const result = spawnSync(process.execPath, ['--test', ...flags, ...files], { stdio: 'inherit' })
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
process.exitCode = result.status === 0 && !leaked.length ? 0 : 1
