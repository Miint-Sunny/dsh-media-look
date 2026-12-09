import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { gunzipSync } from 'node:zlib'

import { assertNoPersonalBytes } from './support/pack-privacy.mjs'
import { tarEntries } from './support/tar-entries.mjs'

const repo = fileURLToPath(new URL('..', import.meta.url))
const name = '@miint-sunny/dsh-media-look'
let scratch, unpacked, packed, manifest, tar, env

before(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-media-look-pack-')))
  for (const dir of ['home', 'dsh', 'tmp', 'unpacked', 'consumer/node_modules/@miint-sunny']) mkdirSync(join(scratch, dir), { recursive: true })
  writeFileSync(join(scratch, 'consumer/package.json'), '{"name":"pack-consumer","type":"module","private":true}\n')
  env = { ...process.env, HOME: join(scratch, 'home'), DSH_HOME: join(scratch, 'dsh'), TMPDIR: join(scratch, 'tmp'), NODE_OPTIONS: '', npm_config_cache: join(scratch, 'npm-cache'), npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' }
  const output = execFileSync('npm', ['pack', '--json', '--pack-destination', scratch], { cwd: repo, env, encoding: 'utf8' })
  ;[packed] = JSON.parse(output)
  const archive = join(scratch, packed.filename)
  tar = gunzipSync(readFileSync(archive))
  execFileSync('tar', ['-xzf', archive, '-C', join(scratch, 'unpacked')], { env })
  unpacked = join(scratch, 'unpacked/package')
  manifest = JSON.parse(readFileSync(join(unpacked, 'package.json'), 'utf8'))
  symlinkSync(unpacked, join(scratch, 'consumer/node_modules/@miint-sunny/dsh-media-look'), 'dir')
})

after(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }) })

/** Package directories npm bundled under node_modules/, with their package.json fields. */
function bundledPackages() {
  return packed.files.map(({ path }) => /^(node_modules\/(?:(?:@[^/]+\/)?[^/]+\/node_modules\/)*(?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(path)?.[1]).filter(Boolean)
    .map(path => ({ path, ...JSON.parse(readFileSync(join(unpacked, path, 'package.json'), 'utf8')) }))
}

test('npm pack produces the scoped, public MIT plugin with only runtime files, bundled dependencies and notices', () => {
  assert.equal(packed.name, name)
  assert.equal(manifest.name, name)
  assert.notEqual(manifest.private, true)
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.publishConfig?.access, 'public')
  assert.equal(manifest.exports['./cordis.patch.yml'], './cordis.patch.yml')
  assert.match(readFileSync(join(unpacked, 'LICENSE'), 'utf8'), /MIT License/)
  assert.match(readFileSync(join(unpacked, 'NOTICE'), 'utf8'), /dsh-video-lens contributors/)
  for (const { path } of packed.files) assert.match(path, /^(?:lib\/|locale\/|node_modules\/|package\.json$|cordis\.patch\.yml$|README(?:\.en)?\.md$|LICENSE$|LICENSES\/Apache-2\.0\.txt$|NOTICE$|docs\/(?:transcript-format\.md|transcript-format\.en\.md)$|scripts\/(?:install-ocr\.mjs|ocr-install-lock\.json|ocr-smoke\.mjs)$)/, path)
  for (const path of ['lib/vendor/pdfjs/LICENSE', 'lib/vendor/pdfjs/NOTICE', 'lib/vendor/pdfjs/cmaps/LICENSE', 'lib/vendor/pdfjs/standard_fonts/LICENSE_FOXIT']) assert.ok(packed.files.some(file => file.path === path), path)
})

test('the packed guide points to readable Chinese and English specifications', async () => {
  const { GUIDE } = await import(pathToFileURL(join(unpacked, 'lib/look/guide.js')).href)
  for (const name of ['transcript-format.md', 'transcript-format.en.md']) {
    const path = join(unpacked, 'docs', name)
    assert.ok(packed.files.some(file => file.path === `docs/${name}`), name)
    assert.ok(GUIDE.includes(path), path)
    assert.ok(readFileSync(path, 'utf8').length > 0)
  }
})

test('the tarball bundles exactly the locked runtime dependencies, and NOTICE lists each with its license', () => {
  // DSH installs plugins with pnpm, which ignores npm-shrinkwrap.json; bundling is what pins these versions and avoids the registry.
  assert.deepEqual(manifest.bundleDependencies, Object.keys(manifest.dependencies))
  const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8'))
  const locked = Object.entries(lock.packages).filter(([path, entry]) => path && !entry.dev && !entry.devOptional && !entry.peer).map(([path, entry]) => `${path}@${entry.version}`).sort()
  const bundled = bundledPackages()
  assert.deepEqual(bundled.map(({ path, version }) => `${path}@${version}`).sort(), locked, 'npm pack bundles node_modules as installed: run npm ci --legacy-peer-deps --ignore-scripts first')
  const notice = readFileSync(join(unpacked, 'NOTICE'), 'utf8')
  const listed = [...notice.slice(notice.indexOf('随包附带的第三方依赖')).matchAll(/^- (\S+)：(\S+)$/gm)].map(([, name, license]) => `${name} ${license}`)
  assert.deepEqual(listed, [...new Set(bundled.map(({ name, license }) => `${name} ${license}`))].sort())
})

test('a bundled package that ships no license text is covered by LICENSES/<license>.txt, which NOTICE names', () => {
  // Redistributing Apache-2.0 code passes its license text on; puppeteer-core and @puppeteer/browsers ship none.
  const files = packed.files.map(({ path }) => path), notice = readFileSync(join(unpacked, 'NOTICE'), 'utf8')
  const withoutText = bundledPackages().filter(({ path }) => !files.some(file => file.startsWith(path + '/') && /^(?:licen[cs]e|copying)[^/]*$/i.test(file.slice(path.length + 1))))
  for (const { name, license } of withoutText) {
    assert.ok(files.includes(`LICENSES/${license}.txt`), `${name} ships no license text: add LICENSES/${license}.txt`)
    assert.ok(notice.includes(`LICENSES/${license}.txt`), `NOTICE must point ${name} to LICENSES/${license}.txt`)
  }
  // The unmodified Apache License 2.0 text; cssomnom and other npm packages ship the same bytes.
  assert.equal(createHash('sha256').update(readFileSync(join(unpacked, 'LICENSES/Apache-2.0.txt'))).digest('hex'), 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30')
})

test('the packed exports resolve by scoped name and the patch keeps its saved row id', () => {
  const specifiers = [name, `${name}/client`, `${name}/cordis.patch.yml`, `${name}/package.json`, `${name}/locale/en.json`]
  const resolved = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', `console.log(JSON.stringify(${JSON.stringify(specifiers)}.map(value => import.meta.resolve(value))))`], { cwd: join(scratch, 'consumer'), env, encoding: 'utf8' }))
  assert.deepEqual(resolved, ['lib/index.js', 'lib/client.js', 'cordis.patch.yml', 'package.json', 'locale/en.json'].map(path => pathToFileURL(join(unpacked, path)).href))
  const patch = readFileSync(join(unpacked, 'cordis.patch.yml'), 'utf8')
  const rows = [...patch.matchAll(/- id: (\S+)\s+name: ['"]?([^'"\s]+)['"]?/g)].map(([, id, module]) => ({ id, module }))
  assert.deepEqual(rows, [{ id: 'media-look', module: name }])
})

test('the packed browser module and plugin config slot use the scoped package name', () => {
  let entry
  runInNewContext(readFileSync(join(unpacked, 'lib/client.js'), 'utf8'), { window: { __ModuleLoader__: { load: value => { entry = value } } } })
  assert.equal(entry?.id, name)
  const slots = []
  const plugin = entry.factory(id => id === 'react' ? {} : {})
  plugin.apply({ effect() {}, slots: { inject(slot, register) { if (slot === 'plugins.bundle.config') register() }, register(options) { slots.push(options) } } })
  assert.equal(slots.find(slot => slot.name === 'plugins.bundle.config')?.key, name)
})

test('the packed settings page still reads the previously saved tab key', () => {
  let entry, ConfigEntry
  const reads = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useCallback: callback => callback,
    useEffect() {},
  }
  runInNewContext(readFileSync(join(unpacked, 'lib/client.js'), 'utf8'), { window: {
    __ModuleLoader__: { load: value => { entry = value } },
    localStorage: { getItem(key) { reads.push(key); return 'budget' } },
  } })
  entry.factory(id => id === 'react' ? React : {}).apply({ effect() {}, slots: {
    inject(slot, register) { if (slot === 'plugins.bundle.config') register() },
    register(options, component) { if (options.name === 'plugins.bundle.config') ConfigEntry = component },
  } })
  const page = ConfigEntry({ view: 'page', t: key => key })
  page.type(page.props)
  assert.deepEqual(reads, ['dsh-media-look:tab'])
})

test('the actual decompressed npm tarball has no personal data in our files and no local path in bundled dependencies', () => {
  assertNoPersonalBytes(Buffer.from(JSON.stringify(packed)), 'npm metadata')
  // Bundled packages keep their authors' addresses and examples. As in dsh-kit's audit of third-party packages,
  // their headers and bytes must only be free of this machine's paths.
  const localPaths = [userInfo().homedir, homedir(), resolve(repo)].map(path => Buffer.from(path))
  for (const { path, bytes } of tarEntries(tar)) {
    if (path.startsWith('package/node_modules/')) assert.ok(!localPaths.some(value => bytes.includes(value)), `${path} contains a local path`)
    else assertNoPersonalBytes(bytes, path)
  }
})
