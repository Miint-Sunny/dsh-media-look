import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { homedir, userInfo } from 'node:os'
import { assertNoLocalAccount } from '../scripts/pack-mcp.mjs'
import { assertNoPersonalBytes } from '../scripts/privacy.mjs'

const account = userInfo().username
const mixedAccount = [...account].map((letter, index) => index % 2 ? letter.toLowerCase() : letter.toUpperCase()).join('')
for (const [label, value] of [
  ['lowercase macOS home', '/users/pack-fixture'],
  ['mixed-case macOS home', '/UsErS/pack-fixture'],
  ['lowercase Linux home', '/home/pack-fixture'],
  ['mixed-case Linux home', '/HoMe/pack-fixture'],
  ['lowercase Windows home', 'c:\\users\\pack-fixture'],
  ['mixed-case Windows home', 'C:\\UsErS\\pack-fixture'],
  ['current runtime account', account],
  ['mixed-case runtime account', mixedAccount],
]) {
  test(`archive privacy rejects ${label} in decompressed tar bytes`, () => {
    // The value may be in a pathname, PAX header or file contents; all bytes count.
    const bytes = Buffer.from(`package/lib/index.js\0PaxHeader\0${value}\0export const ok = true`)
    assert.throws(() => assertNoPersonalBytes(bytes), { code: 'ERR_ASSERTION' })
  })
}

test('archive privacy accepts distributable runtime bytes', () => {
  assert.doesNotThrow(() => assertNoPersonalBytes(Buffer.from('package/lib/index.js\0export const name = "public-plugin"')))
})

test('the MCP bundle check rejects the packing account, mixed-case account and home path and accepts ordinary bytes', () => {
  // Without --uname/--gname the system tar writes the file owner's account name into every header.
  assert.throws(() => assertNoLocalAccount(Buffer.from(`media-look-mcp/package.json\0${account}\0staff\0`)), /local-account/)
  assert.throws(() => assertNoLocalAccount(Buffer.from(`media-look-mcp/package.json\0${mixedAccount}\0staff\0`)), /local-account/)
  assert.throws(() => assertNoLocalAccount(Buffer.from(`media-look-mcp/lib/x.js\0${homedir()}/x`)), /local-account/)
  assert.doesNotThrow(() => assertNoLocalAccount(Buffer.from('media-look-mcp/package.json\0\0export const ok = true')))
  assert.doesNotThrow(() => assertNoLocalAccount(Buffer.from('media-look-mcp/node_modules/example/readme.md\0/Users/example-user/demo')))
})

test('独立安装包只检查身份，分块边界不遗漏本机名也不截断短账号', () => {
  const script = `
    import os from 'node:os'
    import { syncBuiltinESMExports } from 'node:module'
    import assert from 'node:assert/strict'
    os.hostname = () => 'Fixture-Node.local'
    os.userInfo = () => ({ username: 'q77' })
    syncBuiltinESMExports()
    const { assertNoLocalAccount } = await import(${JSON.stringify(new URL('../scripts/pack-mcp.mjs', import.meta.url).href)})
    const block = 64 * 1024
    const across = (text, start) => Buffer.from(' '.repeat(block - start) + text + ' '.repeat(block))
    assert.throws(() => assertNoLocalAccount(across('FIXTURE-node', 4)), /local-system-name/)
    assert.throws(() => assertNoLocalAccount(across(' Q77 ', 2)), /local-account/)
    for (const start of [1, 2, 3, 4]) assertNoLocalAccount(across('xQ77x', start))
    const bytes = Buffer.alloc(32 * 1024 * 1024, 'example library release notes containing sample data and paths.\\n')
    const before = process.resourceUsage().maxRSS
    assertNoLocalAccount(bytes)
    console.log(process.resourceUsage().maxRSS - before)
  `
  const peakKiB = Number(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }))
  assert.ok(peakKiB < 48 * 1024, '32 MiB 安装包身份扫描的进程峰值增量过大，KiB ' + peakKiB)
})
