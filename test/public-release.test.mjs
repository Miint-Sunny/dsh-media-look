import test from 'node:test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync, symlinkSync, readdirSync, rmSync } from 'node:fs'
import { devNull, homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privacyFindings } from '../scripts/privacy.mjs'
import { exportPublic, publicFiles, syncToPublic } from '../scripts/public-release.mjs'

test('privacy diagnostics locate private material without echoing it', () => {
  const values = [userInfo().username.toUpperCase(), homedir(), '~/' + '.dsh' + '-launcher/private.txt', '~/' + 'Wh' + 'ale/private.txt', '\u4e3b\u4eba说：测试', 'person' + '@' + 'mail.example', 'gh' + 'p_' + 'a1B2c3D4'.repeat(5), 'apiKey = "' + 'aB2_'.repeat(12) + '"']
  for (const value of values) {
    const findings = privacyFindings(Buffer.from('safe\n' + value + '\n'), 'sample.txt')
    assert.ok(findings.some(item => item.line === 2), 'private input must fail with a line number')
    assert.ok(findings.every(item => !JSON.stringify(item).includes(value)), 'diagnostics must not print private contents')
  }
})

test('invented home paths and dependency integrity strings are distributable', () => {
  const account = userInfo().username.toLowerCase()
  const invented = ['alice', 'bob', 'charlie'].find(name => !name.includes(account))
  const text = `/Users/${invented}/project\n/home/${invented}/project\n"integrity": "sha512-` + 'aB5x/'.repeat(20) + '=="\n'
  assert.deepEqual(privacyFindings(Buffer.from(text), 'fixtures.txt'), [])
})

test('the conventional git SSH user is not an email, while personal addresses still fail', () => {
  assert.deepEqual(privacyFindings(Buffer.from('git@' + 'github.com:team/repo.git\nssh://git@' + 'github.com/team/repo.git'), 'README.md'), [])
  assert.ok(privacyFindings(Buffer.from('person@' + 'github.com'), 'README.md').some(item => item.rule === 'email'))
  assert.ok(privacyFindings(Buffer.from('https://person@' + 'github.com/team/repo.git'), 'README.md').some(item => item.rule === 'email'))
})

test('public URLs, model identifiers and a fictional protagonist are not private data', () => {
  const data = ['https://github.com/Miint-Sunny/dsh-nai-desk/blob/main/docs/verification-0.2.0-preview.7.md', 'aufklarer/Parakeet-TDT-v3-CoreML-INT8-30s', '\u4e3b\u4eba公在舞台上', 'https://example.org/assets/some/Public-Model-Version-42-Archive-File.tgz']
  assert.deepEqual(privacyFindings(Buffer.from(data.join('\n')), 'README.md'), [])
})

test('hash provenance and obfuscated library tables do not look like credentials', () => {
  const integrity = '"integrity": "sha512-aBcD+/EcG1eGJ235JHSKUPLMNOPgQrsTxYzA1B2C3D4E5F6G7H8I9J0K=="'
  const table = '`kbnafqOjujmd#ulovnfpBmwklmzoldjm!#QfobwfgF`lmlnzqfb`kfp`vwwjmddqbujwzojef#jm@kbswfq.pkbgltMlwbaof'
  assert.deepEqual(privacyFindings(Buffer.from(integrity + '\n' + table), 'library.js'), [])
  const token = ['aB12cD34eF56gH78iJ90kL12', 'mN34oP56qR78sT90uV12'].join('')
  assert.ok(privacyFindings(Buffer.from('const value = "' + token + '"'), 'config.js').some(item => item.rule === 'token-like'))
})

test('the standard base62 alphabet is encoding data', () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' + 'abcdefghijklmnopqrstuvwxyz' + '0123456789'
  assert.deepEqual(privacyFindings(Buffer.from('const alphabet = "' + alphabet + '"'), 'library.js'), [])
})

test('unquoted environment and YAML credentials, Markdown and bare tokens fail', () => {
  const value = ['aB12cD34eF56gH78iJ90kL12', 'mN34oP56qR78sT90uV12'].join('')
  for (const text of ['apiKey: ' + value, 'API_KEY=' + value, '`' + value + '`', value]) {
    assert.ok(privacyFindings(Buffer.from(text), 'example.txt').some(item => item.rule === 'token-like'), 'unquoted credentials must fail')
  }
})

test('binary bytes elsewhere in an archive do not disable token detection', () => {
  const value = ['aB12cD34eF56gH78iJ90kL12', 'mN34oP56qR78sT90uV12'].join('')
  const archive = Buffer.concat([Buffer.from('const value = "' + value + '"\n'), Buffer.from([0xff])])
  assert.ok(privacyFindings(archive, 'archive').some(item => item.line === 1 && item.rule === 'token-like'))
})

test('an encoded natural-language table is not a random credential', () => {
  const table = ['haoltW259gllqfuboW249', 'ofwpebjolqbosloomlub'].join('')
  assert.deepEqual(privacyFindings(Buffer.from('`' + table + '`'), 'library.js'), [])
})

// The export reads the git index; keep the account's global and system ignore rules out of the fixtures.
Object.assign(process.env, { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' })

function git(root, ...args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } })
  assert.equal(result.status, 0, result.stderr)
}

function commitAll(root, message = 'fixture') {
  git(root, 'add', '-A')
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', message)
}

function headCommit(root) {
  return spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** A git checkout with every fixture file committed. */
function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'release-check-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'source'), destination = join(parent, 'public')
  mkdirSync(join(root, 'lib'), { recursive: true }); mkdirSync(join(root, 'test')); mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'lib/index.js'), 'export const name = "example"\n')
  writeFileSync(join(root, 'test/example.test.mjs'), '/* Synthetic fixture. */\n')
  writeFileSync(join(root, 'docs/private.md'), 'excluded development notes\n')
  writeFileSync(join(root, 'README.md'), '# Example\n')
  const manifest = { version: 1, directory: 'example', sourceFiles: ['test', 'public-files.json'], packageFiles: { '.': ['lib', 'README.md'] } }
  writeFileSync(join(root, 'public-files.json'), JSON.stringify(manifest))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0', files: manifest.packageFiles['.'] }))
  git(root, 'init', '-q')
  commitAll(root)
  return { root, destination, manifest }
}

/** Rewrite the manifest and the matching npm `files` list after a test changes them. */
function declare(root, manifest) {
  writeFileSync(join(root, 'public-files.json'), JSON.stringify(manifest))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0', files: manifest.packageFiles['.'] }))
}

const fixtureFiles = ['README.md', 'lib/index.js', 'package.json', 'public-files.json', 'test/example.test.mjs']

test('the manifest exports the sample fetch script and data used by exported tests', () => {
  const root = fileURLToPath(new URL('..', import.meta.url)), files = publicFiles(root)
  assert.ok(files.includes('mcp/test/ocr-bench-fetch.test.js'))
  for (const file of ['scripts/ocr-bench-fetch.py', 'scripts/ocr-bench-public.json']) assert.ok(files.includes(file), file)
})

test('exports only committed manifest files, leaving ignored build outputs and unexported tracked files out', t => {
  const { root, destination, manifest } = fixture(t)
  writeFileSync(join(root, '.gitignore'), 'lib/client.js\ndist/\n')
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist/index.js'), 'export const built = true\n')
  writeFileSync(join(root, 'lib/client.js'), 'export const built = true\n')
  manifest.packageFiles['.'].push('dist')
  declare(root, manifest)
  commitAll(root)
  assert.deepEqual(publicFiles(root), fixtureFiles)
  assert.equal(exportPublic({ root, destination }).files, fixtureFiles.length)
  for (const path of ['dist', 'lib/client.js', 'docs']) assert.equal(existsSync(join(destination, path)), false, path)
})

test('refuses to export a dirty worktree and lists tracked changes and untracked exportable files', t => {
  const { root, destination } = fixture(t)
  writeFileSync(join(root, 'README.md'), '# Edited\n')
  writeFileSync(join(root, 'lib/index.js'), 'export const name = "staged"\n')
  git(root, 'add', 'lib/index.js')
  writeFileSync(join(root, 'test/untracked.mjs'), '// untracked\n')
  writeFileSync(join(root, 'local-notes.txt'), 'outside the manifest\n')
  assert.throws(() => exportPublic({ root, destination }), error => {
    return /README\.md/.test(error.message) && /lib\/index\.js/.test(error.message) && /test\/untracked\.mjs/.test(error.message)
      && !error.message.includes('local-notes.txt') && /uncommitted/i.test(error.message)
  })
  assert.equal(existsSync(destination), false)
})

test('allows untracked files outside the export manifest and ignored files when exporting', t => {
  const { root, destination } = fixture(t)
  writeFileSync(join(root, '.gitignore'), 'ignored.log\n')
  commitAll(root)
  writeFileSync(join(root, 'ignored.log'), 'ignored\n')
  writeFileSync(join(root, 'local-notes.txt'), 'not exported\n')
  assert.equal(exportPublic({ root, destination }).files, fixtureFiles.length)
})

test('records the source commit in export results and CLI output', t => {
  const { root, destination } = fixture(t)
  commitAll(root, 'second')
  const commit = headCommit(root)
  assert.equal(exportPublic({ root, destination }).commit, commit)
  const second = join(root, '..', 'public-cli')
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/public-release.mjs', import.meta.url)), 'export', second, '--source', root], {
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(JSON.parse(run.stdout).commit, commit)
})

test('a declared entry without tracked files fails unless npm files name an ignored build output', t => {
  const { root, destination, manifest } = fixture(t)
  // A clean clone has no dist/ until npm pack builds it.
  writeFileSync(join(root, '.gitignore'), 'dist/\n')
  manifest.packageFiles['.'].push('dist')
  declare(root, manifest)
  assert.deepEqual(publicFiles(root), fixtureFiles)
  writeFileSync(join(root, '.gitignore'), '')
  assert.throws(() => publicFiles(root), /not an ignored build output: dist$/)
  manifest.packageFiles['.'].pop()
  manifest.sourceFiles.push('docs/new.md')
  declare(root, manifest)
  commitAll(root)
  assert.throws(() => exportPublic({ root, destination }), /no file tracked by git: docs\/new\.md$/)
  assert.equal(existsSync(destination), false)
})

test('a directory that is not a git checkout is neither exported nor checked', t => {
  const { root, destination } = fixture(t)
  rmSync(join(root, '.git'), { recursive: true, force: true })
  assert.throws(() => publicFiles(root), /git checkout|tracked by git/)
  assert.throws(() => exportPublic({ root, destination }), /git checkout|tracked by git/)
  assert.equal(existsSync(destination), false)
})

test('exports only declared source and npm files, without Git history', t => {
  const { root, destination } = fixture(t)
  const result = exportPublic({ root, destination })
  assert.equal(result.files, 5)
  assert.equal(readFileSync(join(destination, 'lib/index.js'), 'utf8'), 'export const name = "example"\n')
  assert.equal(existsSync(join(destination, 'docs')), false)
  assert.equal(existsSync(join(destination, '.git')), false)
})

test('rejects a package file list that diverges from the public manifest', t => {
  const { root, destination } = fixture(t)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ files: ['README.md'] }))
  assert.throws(() => exportPublic({ root, destination }), /files.*manifest/i)
  assert.equal(existsSync(destination), false)
})

test('privacy failure leaves no public export and reports the source line', t => {
  const { root, destination } = fixture(t)
  writeFileSync(join(root, 'README.md'), '# Example\n' + userInfo().username + '\n')
  commitAll(root, 'private')
  assert.throws(() => exportPublic({ root, destination }), /README\.md:2/)
  assert.equal(existsSync(destination), false)
})

test('refuses to overwrite an existing export', t => {
  const { root, destination } = fixture(t)
  mkdirSync(destination); writeFileSync(join(destination, 'keep'), 'keep\n')
  assert.throws(() => exportPublic({ root, destination }), /exist/i)
  assert.deepEqual(readdirSync(destination), ['keep'])
})

test('rejects tracked symlinks rather than copying outside the selected tree', t => {
  const { root, destination } = fixture(t)
  symlinkSync(join(root, 'docs/private.md'), join(root, 'test/link'))
  commitAll(root, 'symlink')
  assert.throws(() => exportPublic({ root, destination }), /symlink/i)
  assert.equal(existsSync(destination), false)
})

test('rejects traversal and missing source entries', t => {
  const { root, destination, manifest } = fixture(t)
  for (const entry of ['../private', 'missing.txt']) {
    manifest.sourceFiles = [entry]
    writeFileSync(join(root, 'public-files.json'), JSON.stringify(manifest))
    assert.throws(() => exportPublic({ root, destination }))
  }
})

function targetCheckout(t, root) {
  const target = join(root, '..', 'public-checkout')
  mkdirSync(target, { recursive: true })
  git(target, 'init', '-q')
  writeFileSync(join(target, '.git/info/exclude'), 'node_modules/\n')
  return target
}

test('sync-to dry run lists changes without writing; apply copies, deletes stale files and verifies every hash', t => {
  const { root } = fixture(t), target = targetCheckout(t, root)
  writeFileSync(join(target, 'README.md'), '# Old title\n')
  mkdirSync(join(target, 'old'))
  writeFileSync(join(target, 'old/stale.txt'), 'stale\n')
  commitAll(target, 'old public')
  mkdirSync(join(target, 'node_modules'))
  writeFileSync(join(target, 'node_modules/keep.txt'), 'ignored\n')

  const dry = syncToPublic({ root, target })
  assert.equal(dry.applied, false)
  assert.equal(dry.commit, headCommit(root))
  assert.ok(dry.copy.includes('README.md') && dry.copy.includes('lib/index.js') && dry.copy.includes('package.json'))
  assert.deepEqual(dry.delete, ['old/stale.txt'])
  assert.equal(dry.files, fixtureFiles.length)
  assert.equal(readFileSync(join(target, 'README.md'), 'utf8'), '# Old title\n')
  assert.equal(existsSync(join(target, 'lib/index.js')), false)
  assert.equal(existsSync(join(target, 'old/stale.txt')), true)

  const applied = syncToPublic({ root, target, apply: true })
  assert.equal(applied.applied, true)
  assert.equal(applied.verified, true)
  for (const file of fixtureFiles) {
    assert.equal(sha256(readFileSync(join(target, file))), sha256(readFileSync(join(root, file))), file)
  }
  assert.equal(existsSync(join(target, 'old/stale.txt')), false)
  assert.equal(existsSync(join(target, 'old')), false, 'empty directories left by deleted files are pruned')
  assert.equal(readFileSync(join(target, 'node_modules/keep.txt'), 'utf8'), 'ignored\n')

  commitAll(target, 'synced')
  const clean = syncToPublic({ root, target })
  assert.deepEqual(clean.copy, [])
  assert.deepEqual(clean.delete, [])
  assert.equal(clean.unchanged, fixtureFiles.length)

  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'example', version: '9.9.9', files: ['lib', 'README.md'] }))
  commitAll(target, 'version-only edit')
  assert.deepEqual(syncToPublic({ root, target }).copy, ['package.json'])
})

test('sync-to refuses a dirty target, nested checkouts and overlapping source or target', t => {
  const { root } = fixture(t), target = targetCheckout(t, root)
  writeFileSync(join(target, 'README.md'), 'old\n')
  commitAll(target)
  writeFileSync(join(target, 'README.md'), 'uncommitted\n')
  assert.throws(() => syncToPublic({ root, target, apply: true }), /uncommitted[\s\S]*README\.md/)
  assert.equal(readFileSync(join(target, 'README.md'), 'utf8'), 'uncommitted\n')

  commitAll(target)
  writeFileSync(join(target, 'untracked.txt'), 'untracked\n')
  assert.throws(() => syncToPublic({ root, target, apply: true }), /uncommitted[\s\S]*untracked\.txt/)

  const plain = join(root, '..', 'plain-dir')
  mkdirSync(plain)
  assert.throws(() => syncToPublic({ root, target: plain }), /git checkout/i)
  const nested = join(target, 'nested')
  mkdirSync(nested)
  assert.throws(() => syncToPublic({ root, target: nested }), /top level|own git checkout/i)
  assert.throws(() => syncToPublic({ root, target: root }), /separate|overlap/i)
  assert.throws(() => syncToPublic({ root, target: join(root, 'inside') }), /separate|overlap/i)
  assert.throws(() => syncToPublic({ root }), /target/i)
})

test('sync-to refuses a dirty source or privacy findings before touching the target', t => {
  const { root } = fixture(t), target = targetCheckout(t, root)
  writeFileSync(join(target, 'keep.txt'), 'target stays\n')
  commitAll(target)
  writeFileSync(join(root, 'lib/index.js'), 'export const dirty = true\n')
  assert.throws(() => syncToPublic({ root, target, apply: true }), /uncommitted[\s\S]*lib\/index\.js/)

  commitAll(root, 'source change')
  writeFileSync(join(root, 'README.md'), '# Example\n' + userInfo().username + '\n')
  commitAll(root, 'private')
  assert.throws(() => syncToPublic({ root, target, apply: true }), /README\.md:2/)
  assert.deepEqual(readdirSync(target), ['.git', 'keep.txt'])
})

test('sync-to lists all ignored files at manifest paths, even when the contents match', t => {
  const { root } = fixture(t), target = targetCheckout(t, root)
  writeFileSync(join(target, '.git/info/exclude'), 'README.md\nlib/\npackage.json\n')
  mkdirSync(join(target, 'lib'))
  writeFileSync(join(target, 'README.md'), readFileSync(join(root, 'README.md')))
  writeFileSync(join(target, 'lib/index.js'), 'local copy\n')
  symlinkSync('missing', join(target, 'package.json'))

  for (const apply of [false, true]) {
    assert.throws(() => syncToPublic({ root, target, apply }), error =>
      ['README.md', 'lib/index.js', 'package.json'].every(file => error.message.includes(file)))
    assert.equal(readFileSync(join(target, 'lib/index.js'), 'utf8'), 'local copy\n')
    assert.ok(lstatSync(join(target, 'package.json')).isSymbolicLink())
    assert.equal(existsSync(join(target, 'public-files.json')), false)
  }
})

test('sync-to rejects tracked and ignored parent symlinks before creating directories or copying files', t => {
  const { root } = fixture(t), target = targetCheckout(t, root)
  mkdirSync(join(root, 'test/nested/more'), { recursive: true })
  writeFileSync(join(root, 'test/nested/more/sample.js'), 'export default 1\n')
  commitAll(root)
  const shared = join(root, '..', 'shared')
  mkdirSync(shared)
  writeFileSync(join(shared, 'index.js'), 'local copy\n')
  symlinkSync(shared, join(target, 'lib'), 'dir')
  commitAll(target)
  writeFileSync(join(target, '.git/info/exclude'), 'test/nested\n')
  mkdirSync(join(target, 'test'))
  symlinkSync(shared, join(target, 'test/nested'), 'dir')

  for (const apply of [false, true]) {
    assert.throws(() => syncToPublic({ root, target, apply }), error =>
      /symlink/i.test(error.message) && error.message.includes('lib/index.js') && error.message.includes('test/nested/more/sample.js'))
    assert.deepEqual(readdirSync(shared), ['index.js'])
    assert.equal(readFileSync(join(shared, 'index.js'), 'utf8'), 'local copy\n')
    assert.equal(existsSync(join(target, 'README.md')), false)
  }
})

test('sync-to replaces tracked symlinks in the target instead of writing through them', t => {
  const { root } = fixture(t), target = targetCheckout(t, root)
  const outside = join(root, '..', 'outside.txt')
  writeFileSync(outside, 'outside stays\n')
  symlinkSync(outside, join(target, 'README.md'))
  commitAll(target)
  assert.ok(syncToPublic({ root, target }).copy.includes('README.md'))
  syncToPublic({ root, target, apply: true })
  assert.equal(lstatSync(join(target, 'README.md')).isSymbolicLink(), false)
  assert.equal(readFileSync(join(target, 'README.md'), 'utf8'), '# Example\n')
  assert.equal(readFileSync(outside, 'utf8'), 'outside stays\n')
})

test('sync-to CLI defaults to dry run and requires --apply to write', t => {
  const { root } = fixture(t), target = targetCheckout(t, root)
  const script = fileURLToPath(new URL('../scripts/public-release.mjs', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [script, 'sync-to', '--source', root, ...args], { encoding: 'utf8' })
  const dry = run(target)
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(JSON.parse(dry.stdout).applied, false)
  assert.equal(existsSync(join(target, 'README.md')), false)
  const applied = run(target, '--apply')
  assert.equal(applied.status, 0, applied.stderr)
  assert.equal(JSON.parse(applied.stdout).applied, true)
  assert.equal(existsSync(join(target, 'README.md')), true)
  assert.equal(run(target, '--apply', '--unknown').status, 1)
  assert.equal(run().status, 1)
})


/** OS adapters are replaced only in a separate process; this test runner stays unchanged. */
function systemIdentityProbe(unavailable = []) {
  const moduleUrl = new URL('../scripts/privacy.mjs', import.meta.url).href
  const source = `
    import assert from 'node:assert/strict'
    import os from 'node:os'
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const unavailable = ${JSON.stringify(unavailable)}
    os.hostname = () => {
      if (unavailable.includes('hostname')) throw new Error('unavailable')
      return 'Fixture-Node.local'
    }
    const calls = []
    childProcess.execFileSync = (command, args, options = {}) => {
      calls.push({ command, args, options })
      const key = command.endsWith('scutil') ? args[1] : command.endsWith('id') && args[0] === '-F' ? 'FullName' : ''
      if (unavailable.includes(key)) throw new Error('unavailable')
      const values = { ComputerName: 'Studio Notebook', LocalHostName: 'studio-device', FullName: 'Robin Green' }
      if (!(key in values)) throw new Error('unexpected identity command')
      const output = Buffer.from(values[key] + String.fromCharCode(10))
      return options.encoding && options.encoding !== 'buffer' ? output.toString(options.encoding) : output
    }
    syncBuiltinESMExports()
    const { privacyFindings } = await import(${JSON.stringify(moduleUrl)})
    const text = ['Fixture-Node.local', 'FIXTURE-NODE', 'STUDIO NOTEBOOK', 'STUDIO-DEVICE.local', 'studio-device', 'ROBIN GREEN', 'Robin', 'green', 'unrelated synthetic machine'].join(String.fromCharCode(10))
    const findings = privacyFindings(Buffer.from(text), 'identity-fixture.txt')
    // Check after collection so the optional lookup's catch cannot swallow an assertion.
    for (const { command, args, options } of calls) {
      if (command.endsWith('scutil')) {
        assert.equal(command, '/usr/sbin/scutil')
        assert.ok(['ComputerName', 'LocalHostName'].includes(args[1]))
        assert.deepEqual(args, ['--get', args[1]])
      } else {
        assert.equal(command, '/usr/bin/id')
        assert.deepEqual(args, ['-F'])
      }
      assert.equal(options.timeout, 1000)
    }
    console.log(JSON.stringify(findings.filter(item => item.rule === 'local-system-name').map(item => item.line)))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 0, 'isolated identity probe must complete')
  return JSON.parse(result.stdout)
}

test('runtime machine names include local suffix variants and ignore case', () => {
  assert.deepEqual(systemIdentityProbe(), [1, 2, 3, 4, 5, 6])
})

for (const [source, expected] of [
  ['hostname', [3, 4, 5, 6]],
  ['ComputerName', [1, 2, 4, 5, 6]],
  ['LocalHostName', [1, 2, 3, 6]],
  ['FullName', [1, 2, 3, 4, 5]],
]) {
  test(`an unavailable ${source} lookup leaves other identity checks active`, () => {
    assert.deepEqual(systemIdentityProbe([source]), expected)
  })
}

test('unavailable identity sources do not make the privacy check fail', () => {
  assert.deepEqual(systemIdentityProbe(['hostname', 'ComputerName', 'LocalHostName', 'FullName']), [])
})

test('account full names match the full phrase rather than common component words', () => {
  assert.deepEqual(systemIdentityProbe(['hostname', 'ComputerName', 'LocalHostName']), [6])
})
