import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, symlink, mkdir, readFile, readdir, readlink, realpath, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { tempDir } from '../../test/support/temp-dir.js'
import { mergeDependencies, npmPackArguments, packMcp } from '../../scripts/pack-mcp.mjs'
import { doctor, install, serverPathOf, setupClaude, setupCodex } from '../manage.js'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const version = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')).version

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  assert.equal(result.status, 0, `${command} ${args.join(' ')}：${result.stderr}`)
  return result.stdout
}

/** 一个只有 package.json 和空 mcp/server.js 的假安装包；gitHead 是打包时的提交号。 */
async function fakePackage(base, packageVersion, gitHead) {
  const dir = join(base, 'pkg-' + packageVersion + (gitHead ? '-' + gitHead : ''))
  await mkdir(join(dir, 'mcp'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'media-look-mcp', version: packageVersion, mediaLookServerLease: 1, ...(gitHead ? { gitHead } : {}) }))
  await writeFile(join(dir, 'mcp', 'server.js'), '')
  return dir
}

/** 起 cli.js（不带参数）当 MCP 服务器，列工具并 look 一个文件，然后关掉。 */
async function lookThrough(cli, env, target, beforeLook) {
  const child = spawn(process.execPath, [cli], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = '', stderr = '', id = 0
  const waiting = new Map()
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.on('data', chunk => {
    buffer += chunk
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      waiting.get(message.id)?.(message)
    }
  })
  const request = (method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} 没有回应；stderr：${stderr}`)), 120000)
    waiting.set(++id, message => { clearTimeout(timer); resolve(message) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'standalone-test', version: '1' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const tools = (await request('tools/list', {})).result.tools.map(tool => tool.name).sort()
  await beforeLook?.()
  const look = await request('tools/call', { name: 'look', arguments: { target } })
  child.stdin.end()
  const code = await new Promise(resolve => child.on('exit', resolve))
  return { init, tools, look, code }
}

test('mergeDependencies：同名依赖写法一致时合并，不一致时报错并写出包名', () => {
  assert.deepEqual(mergeDependencies({ b: '1.0.0', a: '2.0.0' }, { b: '1.0.0', c: '3.0.0' }, undefined), { a: '2.0.0', b: '1.0.0', c: '3.0.0' })
  assert.throws(() => mergeDependencies({ sharp: '0.35.5' }, { sharp: '0.35.4' }), /sharp 的版本两边不一致：0\.35\.5 和 0\.35\.4/)
})

test('MCP npm pack 显式离线运行并跳过生命周期脚本', () => {
  assert.deepEqual(npmPackArguments('/fixture/out'), [
    'pack', '--json', '--offline', '--ignore-scripts', '--pack-destination', '/fixture/out',
  ])
})

test('打包：npm 包不带依赖；安装包带好依赖，放到仓库外解开也能启动并查看图片', { timeout: 600000 }, async () => {
  const out = await realpath(await tempDir('look-pack-'))
  const packed = await packMcp({ root: repo, out, bundle: true })
  const platform = process.platform === 'darwin' ? 'macos' : process.platform
  const archive = `media-look-mcp-${version}-${platform}-${process.arch}.tgz`
  assert.equal(packed.bundle.file, join(out, archive))
  const pkg = JSON.parse(await readFile(join(packed.dir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'media-look-mcp')
  assert.equal(pkg.version, version)
  assert.deepEqual(pkg.bin, { 'media-look-mcp': 'mcp/cli.js' })
  assert.match(pkg.gitHead, new RegExp('^' + run('git', ['-C', repo, 'rev-parse', '--short=12', 'HEAD']).trim() + '(\\.dirty)?$'))
  for (const name of ['defuddle', 'linkedom', 'puppeteer-core', '@modelcontextprotocol/server', 'sharp', 'zod', 'smol-toml', '@deepseek-ai/schemastery']) assert.ok(pkg.dependencies[name], name)
  assert.ok(!Object.keys(pkg.dependencies).some(name => name.startsWith('@deepseek-ai/dsh-') || name === '@deepseek-ai/cordis'), '不应带 DSH 的 peer')

  const { ocrInstall } = await import(pathToFileURL(join(packed.dir, 'lib/look/install-hints.js')))
  assert.equal(ocrInstall('--install'), '需经用户批准后运行 media-look-mcp install-ocr --install')
  const usage = spawnSync(process.execPath, [join(packed.dir, 'mcp', 'cli.js'), 'install-ocr', '--unknown'], { encoding: 'utf8' })
  assert.equal(usage.status, 1)
  assert.match(usage.stderr, /用法：.*--preflight \| --install/)

  const npmFiles = run('tar', ['-tzf', packed.npmTarball], { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }).split('\n')
  for (const file of ['package/mcp/cli.js', 'package/mcp/server.js', 'package/mcp/runtime.js', 'package/mcp/manage.js', 'package/lib/look/service.js', 'package/scripts/install-ocr.mjs', 'package/README.md', 'package/docs/transcript-format.md', 'package/docs/transcript-format.en.md']) assert.ok(npmFiles.includes(file), file)
  assert.ok(!npmFiles.some(file => file.includes('node_modules/') || file.includes('/test/')), 'npm 包里不应有依赖和测试')
  assert.doesNotMatch(await readFile(join(packed.dir, 'README.md'), 'utf8'), /\]\(\.\.\//, 'README 里不应留指向包外的相对链接')

  const digest = createHash('sha256').update(await readFile(packed.bundle.file)).digest('hex')
  assert.equal(packed.bundle.sha256, digest)
  assert.equal(await readFile(packed.bundle.file + '.sha256', 'utf8'), `${digest}  ${archive}\n`)

  const away = await realpath(await tempDir('look-unpacked-'))
  run('tar', ['-xzf', packed.bundle.file, '-C', away])
  const home = join(away, 'home')
  await mkdir(home)
  await writeFile(join(home, 'a.png'), await sharp({ create: { width: 320, height: 200, channels: 3, background: '#336699' } }).png().toBuffer())
  const served = await lookThrough(join(away, 'media-look-mcp', 'mcp', 'cli.js'), { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: away }, join(home, 'a.png'))
  assert.deepEqual(served.init.result.serverInfo, { name: 'media-look', version })
  for (const name of ['transcript-format.md', 'transcript-format.en.md']) {
    const path = join(away, 'media-look-mcp', 'docs', name)
    assert.ok(served.init.result.instructions.includes(path), path)
    assert.ok(existsSync(path), path)
  }
  assert.deepEqual(served.tools, ['look', 'look_fetch', 'look_find', 'look_zoom'])
  assert.notEqual(served.look.result.isError, true)
  assert.deepEqual(served.look.result.content.map(block => block.type), ['text', 'image'])
  assert.equal(served.code, 0)
})

test('install：装进「版本+提交号」目录并切换 current，只留在用的和上一个；同一目录不再复制；不是安装包就拒绝', async () => {
  const base = await realpath(await tempDir('look-install-'))
  const dataDir = join(base, 'data')
  const first = await install({ from: await fakePackage(base, '1.0.0'), dataDir })
  assert.equal(first.previous, undefined)
  assert.equal(await readlink(join(dataDir, 'app', 'current')), '1.0.0')
  assert.ok(existsSync(serverPathOf(dataDir)))
  await install({ from: await fakePackage(base, '1.1.0'), dataDir })
  const third = await install({ from: await fakePackage(base, '1.2.0'), dataDir })
  assert.equal(third.previous, '1.1.0')
  assert.deepEqual(third.removed, ['1.0.0'])
  assert.deepEqual((await readdir(join(dataDir, 'app'))).sort(), ['.install-lock.sqlite', '1.1.0', '1.2.0', 'current'])

  await writeFile(join(dataDir, 'app', '1.2.0', 'in-use'), '')
  const again = await install({ from: await fakePackage(base, '1.2.0'), dataDir })
  assert.ok(existsSync(join(dataDir, 'app', '1.2.0', 'in-use')), '同一版本不应重新复制')
  assert.deepEqual(again.removed, [])
  assert.deepEqual((await readdir(join(dataDir, 'app'))).sort(), ['.install-lock.sqlite', '1.1.0', '1.2.0', 'current'])

  // 版本号没变、提交号不同的一次打包：装进新目录并切过去，不当成已经装过。
  const build = await install({ from: await fakePackage(base, '1.2.0', 'abcdef123456'), dataDir })
  assert.equal(build.version, '1.2.0+abcdef123456')
  assert.equal(await readlink(join(dataDir, 'app', 'current')), '1.2.0+abcdef123456')
  assert.deepEqual(build.removed, ['1.1.0'])
  assert.deepEqual((await readdir(join(dataDir, 'app'))).sort(), ['.install-lock.sqlite', '1.2.0', '1.2.0+abcdef123456', 'current'])

  await assert.rejects(install({ from: repo, dataDir }), /不是 media-look-mcp 的安装包/)
})

/** 假的 claude 和 codex：记下参数，按真命令的样子改 $HOME/.claude.json 和 $CODEX_HOME/config.toml。 */
async function fakeClients(base) {
  const bin = join(base, 'bin')
  await mkdir(bin)
  const claude = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_LOG, JSON.stringify(['claude', ...args]) + '\\n')
const file = process.env.HOME + '/.claude.json'
const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
if (args[1] === 'add-json' && process.env.FAIL_ADD) process.exit(9)
if (args[1] === 'add-json') config.mcpServers = { ...config.mcpServers, [args[4]]: JSON.parse(args[5]) }
if (args[1] === 'remove') delete config.mcpServers[args[2]]
writeFileSync(file, JSON.stringify(config))
`
  const codex = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(process.env.FAKE_LOG, JSON.stringify(['codex', ...args]) + '\\n')
const file = process.env.CODEX_HOME + '/config.toml'
const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\\n') : []
const name = args[2]
const start = lines.findIndex(line => line === '[mcp_servers.' + name + ']')
let end = start
if (start >= 0) { end = start + 1; while (end < lines.length && !(lines[end].startsWith('[') && !lines[end].startsWith('[mcp_servers.' + name + '.'))) end++ }
if (args[1] === 'get') {
  if (start < 0) process.exit(1)
  const table = lines.slice(start, end)
  const value = key => table.find(line => line.startsWith(key + ' = '))?.slice(key.length + 3)
  process.stdout.write(JSON.stringify({ tool_timeout_sec: value('tool_timeout_sec') ? Number(value('tool_timeout_sec')) : null, transport: { command: JSON.parse(value('command')), args: JSON.parse(value('args')) } }))
} else if (args[1] === 'remove') {
  lines.splice(start, end - start)
  writeFileSync(file, lines.join('\\n'))
} else if (args[1] === 'add') {
  if (process.env.FAIL_ADD) process.exit(9)
  const env = []
  let at = 3
  while (args[at] === '--env') { env.push(args[at + 1].split('=')); at += 2 }
  const [command, ...rest] = args.slice(at + 1)
  const block = ['[mcp_servers.' + name + ']', 'command = ' + JSON.stringify(command), 'args = ' + JSON.stringify(rest), '']
  if (env.length) block.push('[mcp_servers.' + name + '.env]', ...env.map(([key, value]) => key + ' = ' + JSON.stringify(value)), '')
  writeFileSync(file, [...lines, ...block].join('\\n'))
}
`
  await writeFile(join(bin, 'claude'), claude)
  await writeFile(join(bin, 'codex'), codex)
  await chmod(join(bin, 'claude'), 0o755)
  await chmod(join(bin, 'codex'), 0o755)
  return bin
}

test('setup：两个客户端都登记到 current 的入口，重复登记先删后加；Codex 补上超时、保留别的配置；改前备份', async () => {
  const base = await realpath(await tempDir('look-setup-'))
  const home = join(base, 'home')
  const dataDir = join(home, '.media-look')
  await mkdir(join(home, '.codex'), { recursive: true })
  const log = join(base, 'calls.jsonl')
  const env = { PATH: (await fakeClients(base)) + ':/usr/bin:/bin', HOME: home, CODEX_HOME: join(home, '.codex'), FAKE_LOG: log }
  await assert.rejects(setupClaude({ dataDir, env, home }), /尚未安装/)
  await install({ from: await fakePackage(base, '2.0.0'), dataDir })
  const server = serverPathOf(dataDir)

  for (let round = 0; round < 2; round++) await setupClaude({ dataDir, env, home, runtime: { command: '/opt/node/bin/node', env: {} } })
  assert.deepEqual(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers['media-look'], { type: 'stdio', command: '/opt/node/bin/node', args: [server], alwaysLoad: false })
  const claudeCalls = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(JSON.parse).filter(call => call[0] === 'claude').map(call => call.slice(1, 3).join(' '))
  assert.deepEqual(claudeCalls, ['mcp add-json', 'mcp remove', 'mcp add-json'])

  await writeFile(join(home, '.codex', 'config.toml'), 'model = "kept"\n\n[mcp_servers.other]\ncommand = "other"\n')
  const dsh = { command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', env: { ELECTRON_RUN_AS_NODE: '1' } }
  for (let round = 0; round < 2; round++) await setupCodex({ dataDir, env, home, runtime: dsh })
  const toml = await readFile(join(home, '.codex', 'config.toml'), 'utf8')
  assert.equal(toml.match(/^\[mcp_servers\.media-look\]$/gm)?.length, 1)
  assert.equal(toml.match(/^tool_timeout_sec = 300$/gm)?.length, 1)
  assert.match(toml, /^\[mcp_servers\.media-look\.env\]\nELECTRON_RUN_AS_NODE = "1"$/m)
  assert.match(toml, new RegExp(`^args = \\[${JSON.stringify(server).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\]$`, 'm'))
  assert.match(toml, /^model = "kept"$/m)
  assert.match(toml, /^\[mcp_servers\.other\]\ncommand = "other"$/m)

  const backups = await readdir(join(dataDir, 'app', 'backups'))
  assert.equal(backups.filter(name => name.startsWith('claude.json-')).length, 1, '第一次登记前还没有 .claude.json，只有第二次的备份')
  assert.equal(backups.filter(name => name.startsWith('codex-config.toml-')).length, 2)

  // PATH 上没有 claude、主目录下也没有 Claude 桌面端自带的命令行。
  await assert.rejects(setupClaude({ dataDir, env: { PATH: '/usr/bin:/bin', HOME: home }, home }), /未找到 Claude Code 的命令行/)
})

test('doctor：缺的外部程序写明影响和装法；没装、没登记都说出来；配置写错时 healthy 为 false', async () => {
  const home = await realpath(await tempDir('look-doctor-'))
  const dataDir = join(home, '.media-look')
  await mkdir(dataDir)
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ ffmpegPath: join(home, 'no-ffmpeg') }))
  const env = { PATH: '/usr/bin:/bin', HOME: home, MEDIA_LOOK_HOME: dataDir }
  const report = await doctor({ dataDir, env, home })
  assert.equal(report.healthy, false)
  assert.ok(report.lines.includes(`✗ ffmpeg：未找到 ${join(home, 'no-ffmpeg')}（查看音视频需要此程序）。brew install ffmpeg`), report.lines.join('\n'))
  assert.ok(report.lines.some(line => line.startsWith('✗ 安装：') && line.endsWith('运行 npm install -g media-look-mcp')))
  assert.ok(report.lines.includes('✗ Claude Code：未登记。运行 claude mcp add media-look -s user -- media-look-mcp'))
  assert.ok(report.lines.includes('✗ Codex：未登记。运行 codex mcp add media-look -- media-look-mcp'))

  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ mcp: { waitSecond: 40 } }))
  const broken = await doctor({ dataDir, env, home })
  assert.equal(broken.healthy, false)
  assert.ok(broken.lines.some(line => line.startsWith('✗ 配置：') && line.includes('waitSecond')))
})

test('命令行：在源码仓库里 install 会拒绝并说明先打包；不认识的命令打印用法、退出码 2', async () => {
  const home = await realpath(await tempDir('look-cli-'))
  const env = { PATH: '/usr/bin:/bin', HOME: home }
  const refused = spawnSync(process.execPath, [join(repo, 'mcp', 'cli.js'), 'install'], { env, encoding: 'utf8' })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /不是 media-look-mcp 的安装包.*scripts\/pack-mcp\.mjs/)
  assert.ok(!existsSync(join(home, '.media-look', 'app', 'current')))
  const unknown = spawnSync(process.execPath, [join(repo, 'mcp', 'cli.js'), 'setup', 'cursor'], { env, encoding: 'utf8' })
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /用法：/)
})

test('install：拒绝只在包外存在的生产依赖，保留旧版且可用完整包重试', async () => {
  const base = await tempDir('look-install-')
  const dataDir = join(base, 'data')
  await install({ from: await fakePackage(base, '1.0.0'), dataDir })
  const from = await fakePackage(base, '2.0.0')
  const manifest = join(from, 'package.json')
  const pkg = JSON.parse(await readFile(manifest))
  await writeFile(manifest, JSON.stringify({ ...pkg, dependencies: { 'sample-dep': '1.0.0' } }))
  await writeFile(join(from, 'mcp', 'server.js'), "import 'sample-dep'")
  const dependency = async root => {
    const dir = join(root, 'node_modules', 'sample-dep')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), '{"main":"index.js"}')
    await writeFile(join(dir, 'index.js'), '')
  }
  await dependency(base)
  run(process.execPath, [join(from, 'mcp', 'server.js')])
  await assert.rejects(install({ from, dataDir }), /sample-dep/)
  assert.equal(await readlink(join(dataDir, 'app', 'current')), '1.0.0')
  await dependency(from)
  await install({ from, dataDir })
  assert.equal(await readlink(join(dataDir, 'app', 'current')), '2.0.0')
  run(process.execPath, [serverPathOf(dataDir)])
})

test('setup 和 doctor 按客户端核对自定义数据目录', async () => {
  const home = await tempDir('look-setup-')
  const dataDir = join(home, '自定义 目录')
  const codex = join(home, '.codex')
  await mkdir(codex)
  const env = { PATH: await fakeClients(home), HOME: home, CODEX_HOME: codex, FAKE_LOG: join(home, 'calls'), MEDIA_LOOK_HOME: '~/自定义 目录' }
  const options = { dataDir, env, home, runtime: { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } } }
  await install({ from: await fakePackage(home, '2.0.0'), dataDir })
  const { spec } = await setupClaude(options)
  await setupCodex(options)
  assert.deepEqual(spec.env, { ELECTRON_RUN_AS_NODE: '1', MEDIA_LOOK_HOME: dataDir })
  const file = join(codex, 'config.toml')
  const text = await readFile(file, 'utf8')
  assert.ok(text.includes('MEDIA_LOOK_HOME = ' + JSON.stringify(dataDir)))
  const report = await doctor(options)
  assert.equal(report.lines.filter(line => /^✓ (Claude Code|Codex)/.test(line)).length, 2)
  delete spec.env.MEDIA_LOOK_HOME
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'media-look': spec } }))
  await writeFile(file, text.replace('MEDIA_LOOK_HOME = ', 'OTHER = ') + '\n[mcp_servers.other.env]\nMEDIA_LOOK_HOME = ' + JSON.stringify(dataDir))
  const broken = await doctor(options)
  assert.equal(broken.healthy, false)
  assert.equal(broken.lines.filter(line => line.includes('MEDIA_LOOK_HOME')).length, 2)
})

for (const setup of [setupClaude, setupCodex]) {
  test(setup.name + ' 重新登记失败会恢复旧条目并指明备份', async () => {
    const home = await tempDir('look-setup-')
    const dataDir = join(home, 'custom')
    const codex = join(home, '.codex')
    await mkdir(codex)
    const env = { PATH: await fakeClients(home), HOME: home, CODEX_HOME: codex, FAKE_LOG: join(home, 'calls') }
    const options = { dataDir, env, home }
    await install({ from: await fakePackage(home, '2.0.0'), dataDir })
    await setup(options)
    const file = setup === setupClaude ? join(home, '.claude.json') : join(codex, 'config.toml')
    const old = await readFile(file, 'utf8')
    env.FAIL_ADD = '1'
    const error = await setup(options).catch(error => error)
    assert.equal((await readFile(file, 'utf8')).trim(), old.trim())
    assert.match(error.message, /9.*已恢复.*backups/)
  })
}

test('连续升级两次后，旧服务器仍可首次加载运行时，退出后可清理', async () => {
  const home = await tempDir('look-upgrade-')
  const dataDir = join(home, '.media-look')
  const from = await fakePackage(home, '1.0.0')
  await copyFile(join(repo, 'mcp', 'server.js'), join(from, 'mcp', 'server.js'))
  await symlink(join(repo, 'lib'), join(from, 'lib'), 'dir')
  await symlink(join(repo, 'mcp', 'node_modules'), join(from, 'mcp', 'node_modules'), 'dir')
  await writeFile(join(from, 'mcp', 'runtime.js'), `
    export function createRuntime() {
      return { service: { look: () => ({ title: 'old-runtime', lines: [], images: [], next: [], elapsedMs: 0 }) }, close() {} }
    }
  `)
  const old = await install({ from, dataDir })
  const result = await lookThrough(serverPathOf(dataDir), { HOME: home }, 'a.png', async () => {
    for (const version of ['2.0.0', '3.0.0']) await install({ from: await fakePackage(home, version), dataDir })
  })
  assert.match(result.look.result.content[0].text, /old-runtime/)
  await install({ from: await fakePackage(home, '4.0.0'), dataDir })
  assert.equal(existsSync(old.target), false)
})

test('旧版本目录被换成符号链接时不在链接目标里创建占用记录', async () => {
  const home = await tempDir('look-upgrade-')
  const dataDir = join(home, 'data')
  const external = await fakePackage(home, 'external')
  await install({ from: await fakePackage(home, '1.0.0'), dataDir })
  await symlink(external, join(dataDir, 'app', '0.9.0'), 'dir')
  await install({ from: await fakePackage(home, '2.0.0'), dataDir })
  assert.deepEqual((await readdir(external)).sort(), ['mcp', 'package.json'])
})

test('改名以前装的版本照样清理', async () => {
  const base = await tempDir('look-install-'), dataDir = join(base, 'data'), app = join(dataDir, 'app')
  await install({ from: await fakePackage(base, '1.0.0'), dataDir })
  const manifest = join(app, '1.0.0/package.json')
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, 'utf8')), name: '@miint-sunny/media-look-mcp' }))
  await install({ from: await fakePackage(base, '1.1.0'), dataDir })
  const third = await install({ from: await fakePackage(base, '1.2.0'), dataDir })
  assert.deepEqual(third.removed, ['1.0.0'])
})

test('安装升级保留普通文件、手工目录和没有安装标记的同名包', async () => {
  const base = await tempDir('look-install-')
  const dataDir = join(base, 'data'), app = join(dataDir, 'app')
  await install({ from: await fakePackage(base, '1.0.0'), dataDir })
  await mkdir(join(app, 'notes'))
  await writeFile(join(app, 'notes/a.md'), 'keep')
  await writeFile(join(app, 'README.local'), 'keep')
  await mkdir(join(app, '0.7.0'))
  await writeFile(join(app, '0.7.0/package.json'), JSON.stringify({ name: 'media-look-mcp', version: '0.7.0' }))
  const update = await install({ from: await fakePackage(base, '2.0.0'), dataDir })
  assert.deepEqual(update.removed, [])
  for (const file of ['notes/a.md', 'README.local', '0.7.0/package.json']) assert.ok(existsSync(join(app, file)))
  await assert.rejects(install({ from: await fakePackage(base, 'notes'), dataDir }))
  assert.equal(await readFile(join(app, 'notes/a.md'), 'utf8'), 'keep')
})

test('同版本重装修复丢失的入口，缺少入口的新包不切换 current', async () => {
  const base = await tempDir('look-install-')
  const dataDir = join(base, 'data')
  const from = await fakePackage(base, '2.0.0')
  await writeFile(join(from, 'mcp/server.js'), 'export const ok = true')
  await install({ from, dataDir })
  await unlink(serverPathOf(dataDir))
  const repaired = await install({ from, dataDir })
  assert.match(repaired.version, /^2\.0\.0\.repair-/)
  assert.equal(await readFile(serverPathOf(dataDir), 'utf8'), 'export const ok = true')
  const broken = await fakePackage(base, '3.0.0')
  await unlink(join(broken, 'mcp/server.js'))
  await assert.rejects(install({ from: broken, dataDir }), /server.js/)
  assert.equal(await readlink(join(dataDir, 'app/current')), repaired.version)
})

test('重新打包时源码检查失败保留已有目录及其资料', async () => {
  const root = await tempDir('look-pack-input-'), out = join(root, 'out')
  await mkdir(join(root, 'mcp'))
  for (const folder of [root, join(root, 'mcp')]) await writeFile(join(folder, 'package.json'), '{}')
  const existing = join(out, 'media-look-mcp')
  await mkdir(existing, { recursive: true })
  const note = join(existing, 'local.txt')
  await writeFile(note, 'keep')
  await assert.rejects(packMcp({ root, out, bundle: false }))
  assert.equal(await readFile(note, 'utf8'), 'keep')
  assert.deepEqual(await readdir(out), ['media-look-mcp'])
})

test('升级两次仍保留不支持占用锁的旧入口及其尚未加载的运行时', async () => {
  const home = await tempDir('look-upgrade-legacy-')
  const dataDir = join(home, '.media-look')
  const from = await fakePackage(home, '1.0.0')
  // 模拟旧版入口，只保留协议与延迟加载，不建立新版 .in-use.sqlite。
  const server = await readFile(join(repo, 'mcp', 'server.js'), 'utf8')
  const oldServer = server.slice(0, server.indexOf('  // 安装版持有')) + server.slice(server.indexOf('  const warn ='))
  assert.ok(!oldServer.includes('.in-use.sqlite'))
  await writeFile(join(from, 'mcp', 'server.js'), oldServer)
  await writeFile(join(from, 'package.json'), JSON.stringify({ name: 'media-look-mcp', version: '1.0.0' }))
  await symlink(join(repo, 'lib'), join(from, 'lib'), 'dir')
  await symlink(join(repo, 'mcp', 'node_modules'), join(from, 'mcp', 'node_modules'), 'dir')
  await writeFile(join(from, 'mcp', 'runtime.js'), `
    export function createRuntime() {
      return { service: { look: () => ({ title: 'legacy-runtime', lines: [], images: [], next: [], elapsedMs: 0 }) }, close() {} }
    }
  `)
  const old = await install({ from, dataDir })
  let upgraded
  const result = await lookThrough(serverPathOf(dataDir), { HOME: home }, 'a.png', async () => {
    for (const version of ['2.0.0', '3.0.0']) upgraded = await install({ from: await fakePackage(home, version), dataDir })
  })
  assert.match(result.look.result.content[0].text, /legacy-runtime/)
  assert.deepEqual(upgraded.untracked, ['1.0.0'])
  assert.ok(existsSync(old.target))
})

async function packageWithDependency(base) {
  const from = await fakePackage(base, '2.0.0')
  const manifest = join(from, 'package.json')
  const pkg = JSON.parse(await readFile(manifest))
  await writeFile(manifest, JSON.stringify({ ...pkg, dependencies: { 'sample-dep': '1.0.0' } }))
  await writeFile(join(from, 'mcp/server.js'), "import 'sample-dep'")
  const folder = join(from, 'node_modules/sample-dep')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'package.json'), '{"name":"sample-dep","version":"1.0.0","main":"index.js"}')
  return { from, entry: join(folder, 'index.js') }
}

test('安装时依赖仅剩清单不得切换，补齐入口后可安装', async () => {
  const base = await tempDir('look-missing-dep-'), dataDir = join(base, 'data')
  await install({ from: await fakePackage(base, '1.0.0'), dataDir })
  const { from, entry } = await packageWithDependency(base)
  await assert.rejects(install({ from, dataDir }), /依赖|入口/)
  assert.equal(await readlink(join(dataDir, 'app/current')), '1.0.0')
  await writeFile(entry, '')
  await install({ from, dataDir })
  run(process.execPath, [serverPathOf(dataDir)])
})

for (const active of [false, true]) test('完整离线包修复同名残缺目录，当前版本=' + active, async () => {
  const { cp, rm } = await import('node:fs/promises')
  const base = await tempDir('look-repair-dep-'), dataDir = join(base, 'data')
  const { from, entry } = await packageWithDependency(base)
  await writeFile(entry, '')
  const damaged = join(dataDir, 'app/2.0.0')
  if (active) {
    await install({ from, dataDir })
    await unlink(join(damaged, 'node_modules/sample-dep/index.js'))
  } else {
    await install({ from: await fakePackage(base, '1.0.0'), dataDir })
    await cp(from, damaged, { recursive: true })
    await rm(join(damaged, 'node_modules'), { recursive: true })
  }
  await writeFile(join(damaged, 'keep.txt'), '原目录')
  const repaired = await install({ from, dataDir })
  run(process.execPath, [serverPathOf(dataDir)])
  assert.equal(await readFile(join(damaged, 'keep.txt'), 'utf8'), '原目录')
  assert.equal((await install({ from, dataDir })).target, repaired.target)
})

for (const style of ['混合表头', '单引号表头', '行内服务表', '查询失败且写入一半', '原登记无法解析']) {
  test('Codex 更新失败核对完整旧登记和其他服务修改：' + style, async () => {
    const home = await tempDir('look-recover-codex-')
    const dataDir = join(home, 'data'), file = join(home, 'config.toml'), log = join(home, 'calls')
    await install({ from: await fakePackage(home, '2.0.0'), dataDir })
    const previous = style === '原登记无法解析' ? '[mcp_servers.media-look]\nargs = [' :
      style === '行内服务表' ? "[mcp_servers]\n'media-look' = { command = 'old', args = ['old.js'], tool_timeout_sec = 88, env = { MEDIA_LOOK_HOME = 'old #1' } }" :
      [style === '混合表头' ? '[mcp_servers.media-look]' : "[mcp_servers.'media-look'] # 原入口",
        "command = 'old'", "args = ['old.js']", 'tool_timeout_sec = 88', "[mcp_servers.'media-look'.env]", "MEDIA_LOOK_HOME = 'old #1'"].join('\n')
    await writeFile(file, previous + '\n')
    const keep = '# 保留客户端修改\n[mcp_servers.other]\ncommand = "updated"\n'
    const cli = join(home, 'codex')
    await writeFile(cli, `#!${process.execPath}
      import fs from 'node:fs'
      const op = process.argv[3]
      fs.appendFileSync(${JSON.stringify(log)}, op + '\\n')
      const partial = ${style === '查询失败且写入一半'}
      if (op === 'get') { if (partial) process.exit(1); console.log('{}') }
      if (op === 'remove') fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(keep)})
      if (op === 'add') {
        if (partial) fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(keep + "[mcp_servers.'media-look']\ncommand = 'partial'\n")})
        process.exit(9)
      }
    `, { mode: 0o700 })
    const error = await setupCodex({ dataDir, home, env: { HOME: home, CODEX_HOME: home, PATH: home } }).catch(e => e)
    const current = await readFile(file, 'utf8')
    if (style === '原登记无法解析') {
      assert.equal(await readFile(log, 'utf8'), 'get\n')
      assert.equal(current, previous + '\n')
      assert.doesNotMatch(error.message, /已恢复/)
      return
    }
    const { parse } = await import('smol-toml')
    assert.ok(current.includes(keep))
    assert.deepEqual(parse(current).mcp_servers['media-look'], parse(previous).mcp_servers['media-look'])
    assert.match(error.message, /9.*已恢复.*backups/)
  })
}

test('Codex 首次登记读回的内容与预期不一致时写明没有备份，缺失的超时和入口写未返回', async () => {
  const home = await tempDir('look-codex-first-')
  const dataDir = join(home, 'data'), codexHome = join(home, '.codex')
  await mkdir(codexHome, { recursive: true })
  await install({ from: await fakePackage(home, '2.0.0'), dataDir })
  const cli = join(home, 'codex')
  await writeFile(cli, `#!${process.execPath}
    import fs from 'node:fs'
    const op = process.argv[3]
    const file = process.env.CODEX_HOME + '/config.toml'
    if (op === 'get') { if (!fs.existsSync(file)) process.exit(1); console.log('{}'); process.exit(0) }
    if (op === 'add') { fs.writeFileSync(file, '[mcp_servers.media-look]\\ncommand = "other"\\nargs = ["other.js"]\\n'); process.exit(0) }
    if (op === 'remove') { fs.rmSync(file, { force: true }); process.exit(0) }
  `, { mode: 0o755 })
  const error = await setupCodex({ dataDir, home, env: { HOME: home, CODEX_HOME: codexHome, PATH: home }, runtime: { command: '/opt/node/bin/node', env: {} } }).catch(e => e)
  assert.match(error.message, /超时 未返回，入口 未返回；此前没有配置文件，未生成备份/)
  assert.doesNotMatch(error.message, /undefined/)
})
