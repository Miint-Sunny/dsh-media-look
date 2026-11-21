import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const { downloadSizes, groupHash, install, parseArgs, validateLock, verifyCachedFile, verifyVenv } = await import('../../scripts/install-ocr.mjs')
const { GATE_VERSIONS, checkWorkerRule } = await import('../../scripts/ocr-smoke.mjs')
const shipped = JSON.parse(await readFile(new URL('../../scripts/ocr-install-lock.json', import.meta.url)))
/** 前一版脚本装好后写的 manifest.json 记的整份锁哈希。 */
const previousLock = '1d74ba092fcc2d56a181b321cbeef386c094c89d6aa6b3ed0cd5c1668f759783'

// 这些测试都不联网：安装函数一旦要预检或下载就会调用 fetch，这里记下；responder 没给出回应的请求一律失败。
const fetches = []
let responder
globalThis.fetch = async url => {
  fetches.push(String(url))
  const answer = responder?.(String(url))
  if (answer) return answer
  throw Error('测试不联网：' + url)
}
beforeEach(() => { fetches.length = 0; responder = undefined })

async function runs(command, args) {
  try { await exec(command, args, { timeout: 10000 }); return true } catch { return false }
}
// 测试本身跑在沙箱里时不能再套 sandbox-exec；没有 Homebrew 的 Python 3.13 和 uv 时也建不了真的 venv。
const sandboxSkip = await runs('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']) ? false : '这里不能运行 sandbox-exec（可能已在沙箱里）'
const venvSkip = sandboxSkip || (await runs('/opt/homebrew/bin/uv', ['--version']) && await runs('/opt/homebrew/bin/python3.13', ['-I', '-c', '0']) ? false : '缺少 /opt/homebrew/bin/uv 或 python3.13')

async function scratch(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'install-ocr-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'tmp'))
  return { root: join(dir, 'ocr'), temp: join(dir, 'tmp') }
}
const blob = text => ({ bytes: Buffer.byteLength(text), gitBlobSha1: createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex') })
const lfs = text => ({ bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') })
const tinyFiles = { 'config.json': '{"a":1}\n', 'model.safetensors': 'weights' }
const tinyModel = (group, repo) => ({ group, repo, revision: 'a'.repeat(40),
  files: [{ filename: 'config.json', ...blob(tinyFiles['config.json']) }, { filename: 'model.safetensors', ...lfs(tinyFiles['model.safetensors']) }] })
const tinyLock = (models, wheels = {}) => ({ python: '3.13', platform: 'macOS arm64', wheels, models })
async function writeFiles(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, name), text)
  }
}
/** 安装目录里每个条目的路径、内容哈希和修改时间；安装锁文件除外，取锁本身就会建它。 */
async function snapshot(root) {
  const rows = []
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), name = relative(root, path)
      if (name.startsWith('.install-lock.sqlite')) continue
      const info = await lstat(path)
      rows.push([name, entry.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : entry.isDirectory() ? 'dir' : 'link', info.mtimeMs])
      if (entry.isDirectory()) await walk(path)
    }
  }
  await walk(root)
  return rows.sort((a, b) => a[0] < b[0] ? -1 : 1)
}
const noGate = async mode => assert.fail('不应运行门槛 ' + mode)
const passGate = async () => [{ passed: true }]
const readManifest = async root => JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))

test('安装清单拒绝多出的模型、源码包、文件缺失和任一组超预算', () => {
  const change = fn => { const copy = structuredClone(shipped); fn(copy); return () => validateLock(copy) }
  assert.doesNotThrow(() => validateLock(shipped))
  assert.throws(change(l => l.models[0].repo = 'lightonai/LightOnOCR-3-4B'), /模型/)
  assert.throws(change(l => l.wheels.line[0].filename = 'bad.tar.gz'), /wheel/)
  assert.throws(change(l => l.wheels.line.pop()), /67/)
  assert.throws(change(l => l.wheels.line[0].bytes = 200_000_000), /20%/)
  assert.throws(change(l => l.models.find(m => m.repo === 'PaddlePaddle/PaddleOCR-VL-1.6').files.push({ filename: 'README.md', bytes: 21424, gitBlobSha1: 'b'.repeat(40) })), /模型文件清单不匹配/)
})

test('PaddlePaddle 只在 paddle-vl 组放行，这一组的 cv2 只能来自 opencv-contrib-python', () => {
  const wheel = (env, name) => shipped.wheels[env].find(w => w.name === name)
  const change = fn => { const copy = structuredClone(shipped); fn(copy); return () => validateLock(copy) }
  assert.ok(wheel('paddle-vl', 'paddlepaddle'))
  for (const env of ['line', 'layout']) assert.throws(change(l => l.wheels[env][0] = structuredClone(wheel('paddle-vl', 'paddlepaddle'))), new RegExp('未批准的 wheel：' + env + '/paddlepaddle'))
  const contrib = shipped.wheels['paddle-vl'].findIndex(w => w.name === 'opencv-contrib-python')
  assert.throws(change(l => l.wheels['paddle-vl'][contrib] = structuredClone(wheel('layout', 'opencv-python'))), /未批准的 wheel：paddle-vl\/opencv_python/)
  const other = shipped.wheels.layout.find(w => !/opencv/.test(w.name) && !shipped.wheels['paddle-vl'].some(p => p.name === w.name))
  assert.throws(change(l => l.wheels['paddle-vl'][contrib] = structuredClone(other)), /paddle-vl 缺少批准的 wheel：opencv-contrib-python/)
})

test('带 extras 的根依赖按包名和版本核对，paddle-vl 的 wheel 和模型各按批准值留 20%', () => {
  const change = fn => { const copy = structuredClone(shipped); fn(copy); return () => validateLock(copy) }
  const sizes = validateLock(shipped)
  assert.ok(sizes.wheels['paddle-vl'] <= 270825478 && sizes.models['paddle-vl'] <= 2062488102)
  assert.throws(change(l => l.wheels['paddle-vl'].find(w => w.name === 'paddleocr').version = '3.6.0'), /paddle-vl 缺少批准的 wheel：paddleocr\[doc-parser\]==3\.7\.0/)
  assert.throws(change(l => l.wheels['paddle-vl'].find(w => w.name === 'paddlepaddle').bytes += 60_000_000), /paddle-vl 的 wheel下载量超过批准值 20%/)
  assert.throws(change(l => l.models.find(m => m.repo === 'PaddlePaddle/PaddleOCR-VL-1.6').files.find(f => f.filename === 'model.safetensors').bytes += 420_000_000), /paddle-vl 的模型下载量超过批准值 20%/)
})

test('--install 默认装文字行、版面环境和 PaddleOCR-VL，LightOn 权重要加 --with-lighton，--root 换安装目录', () => {
  assert.deepEqual(parseArgs([]), {})
  assert.deepEqual(parseArgs(['--preflight']), {})
  assert.deepEqual(parseArgs(['--install']), { groups: ['line', 'layout', 'paddle-vl'] })
  assert.deepEqual(parseArgs(['--install', '--with-lighton']), { groups: ['line', 'layout', 'paddle-vl', 'lighton'] })
  assert.deepEqual(parseArgs(['--install', '--root', '/scratch/ocr']), { groups: ['line', 'layout', 'paddle-vl'], root: '/scratch/ocr' })
  assert.deepEqual(parseArgs(['--root', 'ocr', '--install', '--with-lighton']), { groups: ['line', 'layout', 'paddle-vl', 'lighton'], root: join(process.cwd(), 'ocr') })
  for (const args of [['--with-lighton'], ['--preflight', '--install'], ['--install', '--install'], ['--all'], ['--root', '/scratch/ocr'],
    ['--preflight', '--root', '/scratch/ocr'], ['--install', '--root'], ['--install', '--root', '--with-lighton'], ['--install', '--root', '/a', '--root', '/b']])
    assert.throws(() => parseArgs(args), /用法/, args.join(' '))
  const sizes = downloadSizes(shipped)
  assert.ok(sizes.line + sizes.layout + sizes['paddle-vl'] < 2.8e9 && sizes.lighton > 1.7e9)
})

test('重新安装前验证缓存文件的真实字节，损坏不重用，普通Git文件另算SHA-256', async t => {
  const { root } = await scratch(t)
  await mkdir(root)
  const path = join(root, 'inference.yml')
  await writeFile(path, 'hello\n')
  const e = { filename: 'inference.yml', bytes: 6, gitBlobSha1: 'ce013625030ba8dba906f756967f9e9ca394464a' }
  assert.deepEqual(await verifyCachedFile(path, e), { bytes: 6, sha256: '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03' })
  await writeFile(path, 'other\n')
  await assert.rejects(verifyCachedFile(path, e), /哈希/)
  await writeFile(path, 'hello\nx')
  await assert.rejects(verifyCachedFile(path, e), /大小/)
})

test('前一版的清单换成按组记的格式：文件记录和门槛结果原样保留，已装好的组不下载、不重跑门槛', async t => {
  const { root, temp } = await scratch(t)
  for (const m of shipped.models.filter(m => m.group === 'small' || m.group === 'korean')) for (const f of m.files) {
    const path = join(root, 'paddlex', 'official_models', m.repo.split('/')[1], f.filename)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
    await truncate(path, f.bytes)
  }
  for (const venv of ['venv', 'vlm-venv']) await writeFiles(join(root, venv, 'bin'), { python: '' })
  const old = { lockSha256: previousLock, python: '/opt/homebrew/bin/python3.13', artifacts: { 'line/a.whl': { name: 'a', actualBytes: 1 } },
    gates: { line: [{ group: 'line', passed: true }], layout: [{ group: 'grounding', passed: true }] }, stage: 'complete', lastRun: { downloadedBytes: 2180634664 } }
  await writeFile(join(root, 'manifest.json'), JSON.stringify(old))
  const summary = await install(shipped, root, temp, { groups: ['line', 'layout'], gate: noGate })
  assert.deepEqual(summary.groups, { line: 'keep', layout: 'keep' })
  assert.equal(summary.downloadedBytes, 0)
  const manifest = await readManifest(root)
  assert.equal(manifest.format, 2)
  assert.equal(manifest.upgradedFrom, previousLock)
  // 前一版的 --line 和 --layout 门槛记为 line 和 lighton 门槛的第 1 版；layout 组没有门槛。
  assert.deepEqual(manifest.groups.line, { lockSha256: groupHash(shipped, 'line'), stage: 'complete', gate: 1 })
  assert.deepEqual(manifest.groups.layout, { lockSha256: groupHash(shipped, 'layout'), stage: 'complete' })
  assert.deepEqual(manifest.groups.lighton, { lockSha256: groupHash(shipped, 'lighton'), stage: 'complete', gate: 1 })
  assert.deepEqual(manifest.gates, { line: old.gates.line, lighton: old.gates.layout })
  assert.deepEqual(manifest.artifacts, old.artifacts)
  assert.deepEqual(fetches, [])
})

test('前一版的清单只有文字行门槛通过时，版面环境和 LightOn 记为没装完：再装这两组先联网预检，预检失败不改旧清单', async t => {
  const { root, temp } = await scratch(t)
  // vlm-venv 的解释器和 LightOn 权重都在、字节数也对：换格式时误记成已装好的话，这两组会直接保留，不会去预检。
  for (const m of shipped.models.filter(m => m.group === 'vlm')) for (const f of m.files) {
    const path = join(root, 'models', m.repo.split('/')[1], f.filename)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
    await truncate(path, f.bytes)
  }
  await writeFiles(join(root, 'vlm-venv', 'bin'), { python: '' })
  const text = JSON.stringify({ lockSha256: previousLock, python: '/opt/homebrew/bin/python3.13', artifacts: {},
    gates: { line: [{ group: 'line', passed: true }] }, stage: 'layout', failure: 'grounding en 门槛未通过' })
  await writeFile(join(root, 'manifest.json'), text)
  for (const [group, source] of [['lighton', 'https://huggingface.co/api/models/lightonai/LightOnOCR-3-0.8B/tree/'], ['layout', 'https://pypi.org/pypi/']]) {
    fetches.length = 0
    const logs = []
    await assert.rejects(install(shipped, root, temp, { groups: [group], gate: noGate, log: line => logs.push(line) }), /测试不联网/, group)
    assert.deepEqual(logs, ['各组的处理方式：' + JSON.stringify({ [group]: 'install' })], group)
    assert.ok(fetches.length > 0 && fetches.every(url => url.startsWith(source)), group)
    assert.equal(await readFile(join(root, 'manifest.json'), 'utf8'), text, group)
  }
})

test('清单的整份锁哈希不是已知的前一版时停止，不改清单', async t => {
  const { root, temp } = await scratch(t)
  await mkdir(root)
  const text = JSON.stringify({ lockSha256: 'b'.repeat(64), artifacts: {}, gates: {}, stage: 'complete' })
  await writeFile(join(root, 'manifest.json'), text)
  await assert.rejects(install(shipped, root, temp, { groups: ['line'], gate: noGate }), /安装目录已有不同的清单，停止/)
  assert.equal(await readFile(join(root, 'manifest.json'), 'utf8'), text)
})

test('认领已有的 LightOn 权重：逐个核对后登记，不下载；之后再装就保留，锁改了这一组就停止', async t => {
  const { root, temp } = await scratch(t)
  const lock = tinyLock([tinyModel('vlm', 'lightonai/Tiny-Test')])
  await writeFiles(join(root, 'models', 'Tiny-Test'), tinyFiles)
  const gates = []
  const summary = await install(lock, root, temp, { groups: ['lighton'], gate: async mode => { gates.push(mode); return [{ passed: true }] } })
  assert.deepEqual([summary.groups, summary.downloadedBytes, gates], [{ lighton: 'adopt' }, 0, ['lighton']])
  const manifest = await readManifest(root)
  assert.deepEqual(manifest.groups.lighton, { lockSha256: groupHash(lock, 'lighton'), stage: 'complete', adopted: true, gate: GATE_VERSIONS.lighton })
  assert.equal(manifest.artifacts['lightonai/Tiny-Test/model.safetensors'].sha256, lfs('weights').sha256)
  assert.deepEqual((await install(lock, root, temp, { groups: ['lighton'], gate: noGate })).groups, { lighton: 'keep' })
  const changed = structuredClone(lock)
  changed.models[0].revision = 'c'.repeat(40)
  await assert.rejects(install(changed, root, temp, { groups: ['lighton'], gate: noGate }), /lighton 组按另一版清单装过，停止/)
  assert.deepEqual(fetches, [])
})

test('认领后门槛没通过：记为认领了、没装完；再装时重新认领，不联网，门槛通过后记为已装好', async t => {
  const { root, temp } = await scratch(t)
  const lock = tinyLock([tinyModel('vlm', 'lightonai/Tiny-Test')])
  await writeFiles(join(root, 'models', 'Tiny-Test'), tinyFiles)
  await assert.rejects(install(lock, root, temp, { groups: ['lighton'], gate: async () => { throw Error('layout zh 门槛未通过') } }), /layout zh 门槛未通过/)
  let manifest = await readManifest(root)
  assert.deepEqual(manifest.groups.lighton, { lockSha256: groupHash(lock, 'lighton'), stage: 'installing', adopted: true })
  assert.match(manifest.failure, /layout zh 门槛未通过/)
  const summary = await install(lock, root, temp, { groups: ['lighton'], gate: passGate })
  assert.deepEqual([summary.groups, summary.downloadedBytes], [{ lighton: 'adopt' }, 0])
  manifest = await readManifest(root)
  assert.deepEqual(manifest.groups.lighton, { lockSha256: groupHash(lock, 'lighton'), stage: 'complete', adopted: true, gate: GATE_VERSIONS.lighton })
  assert.equal(manifest.failure, undefined)
  assert.deepEqual(fetches, [])
})

test('已装好的组记下的门槛版本不是现在的版本时，再装只重跑门槛：不联网；门槛没通过时记录不变，下次再装还会重跑', async t => {
  const { root, temp } = await scratch(t)
  const lock = tinyLock([tinyModel('vlm', 'lightonai/Tiny-Test')])
  await writeFiles(join(root, 'models', 'Tiny-Test'), tinyFiles)
  await install(lock, root, temp, { groups: ['lighton'], gate: passGate })
  // 门槛版本加一以前写的记录：这里删掉版本，等同于那时的门槛不是现在这一版。
  const stale = await readManifest(root)
  delete stale.groups.lighton.gate
  const text = JSON.stringify(stale)
  await writeFile(join(root, 'manifest.json'), text)
  await assert.rejects(install(lock, root, temp, { groups: ['lighton'], gate: async () => { throw Error('layout ja 门槛未通过') } }), /layout ja 门槛未通过/)
  assert.equal(await readFile(join(root, 'manifest.json'), 'utf8'), text)
  const modes = []
  const summary = await install(lock, root, temp, { groups: ['lighton'], gate: async mode => { modes.push(mode); return [{ passed: true, version: 'new' }] } })
  assert.deepEqual([summary.groups, summary.downloadedBytes, modes], [{ lighton: 'recheck' }, 0, ['lighton']])
  const manifest = await readManifest(root)
  assert.deepEqual(manifest.groups.lighton, { ...stale.groups.lighton, gate: GATE_VERSIONS.lighton })
  assert.deepEqual(manifest.gates.lighton, [{ passed: true, version: 'new' }])
  assert.deepEqual((await install(lock, root, temp, { groups: ['lighton'], gate: noGate })).groups, { lighton: 'keep' })
  assert.deepEqual(fetches, [])
})

test('已装好的组少了模型文件：改为重新安装，先联网预检；预检失败时这一组仍记为已装好', async t => {
  const { root, temp } = await scratch(t)
  const lock = tinyLock([tinyModel('vlm', 'lightonai/Tiny-Test')])
  await writeFiles(join(root, 'models', 'Tiny-Test'), tinyFiles)
  await install(lock, root, temp, { groups: ['lighton'], gate: passGate })
  const complete = (await readManifest(root)).groups.lighton
  await rm(join(root, 'models', 'Tiny-Test', 'model.safetensors'))
  const logs = []
  await assert.rejects(install(lock, root, temp, { groups: ['lighton'], gate: noGate, log: line => logs.push(line) }), /测试不联网/)
  assert.deepEqual(logs, ['各组的处理方式：{"lighton":"install"}'])
  assert.deepEqual(fetches, ['https://huggingface.co/api/models/lightonai/Tiny-Test/tree/' + 'a'.repeat(40)])
  assert.deepEqual((await readManifest(root)).groups.lighton, complete)
})

test('认领时模型文件的字节数或哈希不对、或者缺文件，就停下报告，不登记也不改目录', async t => {
  const lock = tinyLock([tinyModel('vlm', 'lightonai/Tiny-Test')])
  for (const [problem, files, message] of [
    ['字节数', { ...tinyFiles, 'model.safetensors': 'weight' }, /model\.safetensors 与锁不符/],
    ['哈希', { ...tinyFiles, 'config.json': '{"a":2}\n' }, /config\.json 与锁不符/],
    ['缺文件', { 'config.json': tinyFiles['config.json'] }, /model\.safetensors 不存在/],
  ]) {
    const { root, temp } = await scratch(t)
    await writeFiles(join(root, 'models', 'Tiny-Test'), files)
    const before = await snapshot(root)
    await assert.rejects(install(lock, root, temp, { groups: ['lighton'], gate: noGate }), message, problem)
    assert.deepEqual(await snapshot(root), before, problem)
    await assert.rejects(access(join(root, 'manifest.json')), { code: 'ENOENT' })
  }
  assert.deepEqual(fetches, [])
})

test('目录里没有可认领的文件时，先联网预检要下载的组，预检失败就什么都不写', async t => {
  const { root, temp } = await scratch(t)
  const lock = tinyLock([tinyModel('vlm', 'lightonai/Tiny-Test')])
  await assert.rejects(install(lock, root, temp, { groups: ['lighton'], gate: noGate }), /测试不联网/)
  assert.deepEqual(fetches, ['https://huggingface.co/api/models/lightonai/Tiny-Test/tree/' + 'a'.repeat(40)])
  await assert.rejects(access(join(root, 'manifest.json')), { code: 'ENOENT' })
  await assert.rejects(access(join(root, 'models')), { code: 'ENOENT' })
})

/** 用 uv 离线建一个空的 venv，再放进只有元数据的包；不联网，也不装任何 wheel。 */
async function tinyVenv(venv, temp, packages) {
  await exec('/opt/homebrew/bin/uv', ['venv', '--offline', '--no-python-downloads', '--python', '/opt/homebrew/bin/python3.13', venv],
    { env: { HOME: temp, PATH: '/usr/bin:/bin', UV_NO_CONFIG: '1' }, cwd: temp })
  for (const [name, version] of packages) {
    await writeFiles(join(venv, 'lib', 'python3.13', 'site-packages', name.replaceAll('-', '_') + '-' + version + '.dist-info'), {
      METADATA: 'Metadata-Version: 2.1\nName: ' + name + '\nVersion: ' + version + '\n',
      WHEEL: 'Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n',
    })
  }
}

test('核对已有 venv 时，包名和版本要和锁一一相同', { skip: venvSkip }, async t => {
  const { root, temp } = await scratch(t)
  const venv = join(root, 'venv')
  await tinyVenv(venv, temp, [['tiny-pkg', '1.0']])
  await verifyVenv(venv, [{ name: 'tiny-pkg', version: '1.0' }], temp)
  await assert.rejects(verifyVenv(venv, [{ name: 'tiny-pkg', version: '1.1' }], temp), /tiny-pkg 装的是 1\.0，锁里是 1\.1/)
  await assert.rejects(verifyVenv(venv, [], temp), /多出 tiny-pkg==1\.0/)
  await assert.rejects(verifyVenv(venv, [{ name: 'tiny-pkg', version: '1.0' }, { name: 'other', version: '2.0' }], temp), /缺少 other==2\.0/)
})

test('认领 paddle-vl 时 venv 里的版本和锁不同就停止，模型核对通过也不登记、不改目录', { skip: venvSkip }, async t => {
  const { root, temp } = await scratch(t)
  const lock = tinyLock([tinyModel('paddle-vl', 'Fake/Tiny-VL')], { 'paddle-vl': [{ name: 'tiny-pkg', version: '1.1' }] })
  await writeFiles(join(root, 'paddle-vl', 'models', 'Tiny-VL'), tinyFiles)
  await tinyVenv(join(root, 'paddle-vl', 'venv'), temp, [['tiny-pkg', '1.0']])
  const before = await snapshot(root)
  await assert.rejects(install(lock, root, temp, { groups: ['paddle-vl'], gate: noGate }), /认领 paddle-vl 失败.*tiny-pkg 装的是 1\.0，锁里是 1\.1/)
  assert.deepEqual(await snapshot(root), before)
  await assert.rejects(access(join(root, 'manifest.json')), { code: 'ENOENT' })
  assert.deepEqual(fetches, [])
})

/** 用 Python 的 zipfile 打一个只含空模块的 wheel，RECORD 按 wheel 规范写好每个文件的哈希。 */
async function tinyWheel(path, name, version, modules) {
  const code = String.raw`
import base64, hashlib, sys, zipfile
path, name, version, *modules = sys.argv[1:]
info = name.replace("-", "_") + "-" + version + ".dist-info"
files = {module: b"" for module in modules}
files[info + "/METADATA"] = ("Metadata-Version: 2.1\nName: %s\nVersion: %s\n" % (name, version)).encode()
files[info + "/WHEEL"] = b"Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
digest = lambda data: "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
record = "".join("%s,%s,%d\n" % (file, digest(data), len(data)) for file, data in files.items()) + info + "/RECORD,,\n"
with zipfile.ZipFile(path, "w") as wheel:
    for file, data in files.items():
        wheel.writestr(file, data)
    wheel.writestr(info + "/RECORD", record)
`
  await exec('/opt/homebrew/bin/python3.13', ['-I', '-c', code, path, name, version, ...modules])
  const data = await readFile(path)
  return { name, version, filename: basename(path), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
}

test('已装好的组的 venv 丢了解释器：预检后清掉坏了的 venv，按锁里的 wheel 重建，检查通过后仍记为已装好', { skip: venvSkip }, async t => {
  const { root, temp } = await scratch(t)
  // layout 组的根依赖是 mlx-vlm==0.7.11，检查是导入 mlx_vlm.server：这里换成同名的空包，wheel 已在下载目录里。
  const wheelDir = join(root, 'wheels', 'layout')
  await mkdir(wheelDir, { recursive: true })
  const built = await tinyWheel(join(wheelDir, 'mlx_vlm-0.7.11-py3-none-any.whl'), 'mlx-vlm', '0.7.11', ['mlx_vlm/__init__.py', 'mlx_vlm/server.py'])
  const wheel = { ...built, url: 'https://files.pythonhosted.org/packages/00/test/' + built.filename }
  const lock = tinyLock([], { layout: [wheel] })
  const venv = join(root, 'vlm-venv')
  await tinyVenv(venv, temp, [])
  await rm(join(venv, 'bin', 'python'))
  await writeFile(join(root, 'manifest.json'), JSON.stringify({ format: 2, python: '/opt/homebrew/bin/python3.13',
    groups: { layout: { lockSha256: groupHash(lock, 'layout'), stage: 'complete' } }, artifacts: {}, gates: {} }))
  const pypi = 'https://pypi.org/pypi/mlx-vlm/0.7.11/json'
  responder = url => url === pypi ? Response.json({ urls: [{ filename: wheel.filename, url: wheel.url, size: wheel.bytes, digests: { sha256: wheel.sha256 }, yanked: false }] })
    : url === wheel.url + '.metadata' ? new Response('Metadata-Version: 2.1\nName: mlx-vlm\nVersion: 0.7.11\n') : undefined
  const summary = await install(lock, root, temp, { groups: ['layout'], gate: noGate })
  assert.deepEqual([summary.groups, summary.downloadedBytes], [{ layout: 'install' }, 0])
  assert.deepEqual([...new Set(fetches)], [pypi, wheel.url + '.metadata'])
  await exec(join(venv, 'bin', 'python'), ['-I', '-B', '-c', 'import mlx_vlm.server'])
  assert.deepEqual((await readManifest(root)).groups.layout, { lockSha256: groupHash(lock, 'layout'), stage: 'complete' })
})

test('PaddleOCR-VL 门槛的沙箱检查：规则放行的本机端口能连上，本机其他端口和外网地址被拒绝', { skip: sandboxSkip }, async t => {
  const { temp } = await scratch(t)
  // 用文档专用地址代替默认的 1.1.1.1，规则失效时也不会连到真实主机。
  const result = await checkWorkerRule('/usr/bin/python3', temp, { remote: '192.0.2.1:443' })
  assert.deepEqual(Object.values(result.targets), ['connected', 'denied', 'denied'])
  assert.equal(result.passed, true)
})

test('PaddleOCR-VL 门槛的沙箱检查：三个地址里任一个的结果不对就不合格', { skip: sandboxSkip }, async t => {
  const { temp } = await scratch(t)
  // 假解释器不管参数，只打印给定的结果。三种都不合格：本机其他端口只是没有服务在听（ConnectionRefusedError），
  // 没被沙箱拒绝；外网地址超时，也没被沙箱拒绝；规则放行的端口连不上。
  const fake = join(temp, 'python')
  for (const results of [['connected', 'ConnectionRefusedError', 'denied'], ['connected', 'denied', 'TimeoutError'], ['denied', 'denied', 'denied']]) {
    await writeFile(fake, "#!/bin/sh\nprintf '%s\\n' '" + JSON.stringify(results) + "'\n", { mode: 0o755 })
    const check = await checkWorkerRule(fake, temp, { remote: '192.0.2.1:443' })
    assert.deepEqual(Object.values(check.targets), results)
    assert.equal(check.passed, false, JSON.stringify(results))
  }
})
