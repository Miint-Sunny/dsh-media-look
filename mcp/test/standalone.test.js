import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, readlink, realpath, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { tempDir } from '../../test/support/temp-dir.js'
import { mergeDependencies, packMcp } from '../../scripts/pack-mcp.mjs'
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
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@miint-sunny/media-look-mcp', version: packageVersion, ...(gitHead ? { gitHead } : {}) }))
  await writeFile(join(dir, 'mcp', 'server.js'), '')
  return dir
}

/** 起 cli.js（不带参数）当 MCP 服务器，列工具并 look 一个文件，然后关掉。 */
async function lookThrough(cli, env, target) {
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
    const timer = setTimeout(() => reject(new Error(`${method} 没有回应；stderr：${stderr}`)), 20000)
    waiting.set(++id, message => { clearTimeout(timer); resolve(message) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'standalone-test', version: '1' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const tools = (await request('tools/list', {})).result.tools.map(tool => tool.name).sort()
  const look = await request('tools/call', { name: 'look', arguments: { target } })
  child.stdin.end()
  const code = await new Promise(resolve => child.on('exit', resolve))
  return { init, tools, look, code }
}

test('mergeDependencies：同名依赖写法一致时合并，不一致时报错并写出包名', () => {
  assert.deepEqual(mergeDependencies({ b: '1.0.0', a: '2.0.0' }, { b: '1.0.0', c: '3.0.0' }, undefined), { a: '2.0.0', b: '1.0.0', c: '3.0.0' })
  assert.throws(() => mergeDependencies({ sharp: '0.35.5' }, { sharp: '0.35.4' }), /sharp 的版本两边不一致：0\.35\.5 和 0\.35\.4/)
})

test('打包：npm 包不带依赖；安装包带好依赖，放到仓库外解开也能启动并查看图片', { timeout: 120000 }, async () => {
  const out = await realpath(await tempDir('look-pack-'))
  const packed = await packMcp({ root: repo, out, bundle: true })
  const pkg = JSON.parse(await readFile(join(packed.dir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@miint-sunny/media-look-mcp')
  assert.equal(pkg.version, version)
  assert.deepEqual(pkg.bin, { 'media-look-mcp': 'mcp/cli.js' })
  assert.match(pkg.gitHead, new RegExp('^' + run('git', ['-C', repo, 'rev-parse', '--short=12', 'HEAD']).trim() + '(\\.dirty)?$'))
  for (const name of ['defuddle', 'linkedom', 'puppeteer-core', '@modelcontextprotocol/server', 'sharp', 'zod', '@deepseek-ai/schemastery']) assert.ok(pkg.dependencies[name], name)
  assert.ok(!Object.keys(pkg.dependencies).some(name => name.startsWith('@deepseek-ai/dsh-') || name === '@deepseek-ai/cordis'), '不应带 DSH 的 peer')

  const npmFiles = run('tar', ['-tzf', packed.npmTarball], { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }).split('\n')
  for (const file of ['package/mcp/cli.js', 'package/mcp/server.js', 'package/mcp/runtime.js', 'package/mcp/manage.js', 'package/lib/look/service.js', 'package/scripts/install-ocr.mjs', 'package/README.md', 'package/docs/transcript-format.md', 'package/docs/transcript-format.en.md']) assert.ok(npmFiles.includes(file), file)
  assert.ok(!npmFiles.some(file => file.includes('node_modules/') || file.includes('/test/')), 'npm 包里不应有依赖和测试')
  assert.doesNotMatch(await readFile(join(packed.dir, 'README.md'), 'utf8'), /\]\(\.\.\//, 'README 里不应留指向包外的相对链接')

  const digest = createHash('sha256').update(await readFile(packed.bundle.file)).digest('hex')
  assert.equal(packed.bundle.sha256, digest)
  assert.equal((await readFile(packed.bundle.file + '.sha256', 'utf8')).split(' ')[0], digest)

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
  assert.deepEqual((await readdir(join(dataDir, 'app'))).sort(), ['1.1.0', '1.2.0', 'current'])

  await writeFile(join(dataDir, 'app', '1.2.0', 'in-use'), '')
  const again = await install({ from: await fakePackage(base, '1.2.0'), dataDir })
  assert.ok(existsSync(join(dataDir, 'app', '1.2.0', 'in-use')), '同一版本不应重新复制')
  assert.deepEqual(again.removed, [])
  assert.deepEqual((await readdir(join(dataDir, 'app'))).sort(), ['1.1.0', '1.2.0', 'current'])

  // 版本号没变、提交号不同的一次打包：装进新目录并切过去，不当成已经装过。
  const build = await install({ from: await fakePackage(base, '1.2.0', 'abcdef123456'), dataDir })
  assert.equal(build.version, '1.2.0+abcdef123456')
  assert.equal(await readlink(join(dataDir, 'app', 'current')), '1.2.0+abcdef123456')
  assert.deepEqual(build.removed, ['1.1.0'])
  assert.deepEqual((await readdir(join(dataDir, 'app'))).sort(), ['1.2.0', '1.2.0+abcdef123456', 'current'])

  await assert.rejects(install({ from: repo, dataDir }), /不是 @miint-sunny\/media-look-mcp 的安装包/)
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
  await assert.rejects(setupClaude({ dataDir, env, home }), /还没有安装/)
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
  await assert.rejects(setupClaude({ dataDir, env: { PATH: '/usr/bin:/bin', HOME: home }, home }), /没找到 Claude Code 的命令行/)
})

test('doctor：缺的外部程序写明影响和装法；没装、没登记都说出来；配置写错时 healthy 为 false', async () => {
  const home = await realpath(await tempDir('look-doctor-'))
  const dataDir = join(home, '.media-look')
  await mkdir(dataDir)
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ ffmpegPath: join(home, 'no-ffmpeg') }))
  const env = { PATH: '/usr/bin:/bin', HOME: home, MEDIA_LOOK_HOME: dataDir }
  const report = await doctor({ dataDir, env, home })
  assert.equal(report.healthy, true)
  assert.ok(report.lines.includes(`✗ ffmpeg：没找到 ${join(home, 'no-ffmpeg')}（查看音视频要用）。brew install ffmpeg`), report.lines.join('\n'))
  assert.ok(report.lines.some(line => line.startsWith('✗ 安装：') && line.endsWith('运行 media-look-mcp install')))
  assert.ok(report.lines.includes('✗ Claude Code：没有登记。运行 media-look-mcp setup claude'))
  assert.ok(report.lines.includes('✗ Codex：没有登记。运行 media-look-mcp setup codex'))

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
  assert.match(refused.stderr, /不是 @miint-sunny\/media-look-mcp 的安装包.*scripts\/pack-mcp\.mjs/)
  assert.ok(!existsSync(join(home, '.media-look', 'app', 'current')))
  const unknown = spawnSync(process.execPath, [join(repo, 'mcp', 'cli.js'), 'setup', 'cursor'], { env, encoding: 'utf8' })
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /用法：/)
})
