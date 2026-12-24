import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { doctor, serverPathOf } from '../manage.js'

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.js')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'm08-doctor-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const dataDir = join(home, '.media-look')
  await mkdir(home, { recursive: true })
  const env = { HOME: home, MEDIA_LOOK_HOME: dataDir, PATH: '' }
  return { root, home, dataDir, env }
}

async function installFixture({ dataDir }) {
  const app = join(dataDir, 'app')
  const version = join(app, '1.0.0')
  await mkdir(join(version, 'mcp'), { recursive: true })
  await writeFile(join(version, 'mcp', 'server.js'), '')
  await symlink('1.0.0', join(app, 'current'))
  return serverPathOf(dataDir)
}

test('doctor CLI exits non-zero when the MCP package is not installed', async t => {
  const { root, env } = await fixture(t)
  const result = spawnSync(process.execPath, [cli, 'doctor'], { cwd: root, env, encoding: 'utf8' })
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /✗ 安装：/)
  assert.match(result.stdout, /✗ Claude Code：没有登记/)
  assert.match(result.stdout, /✗ Codex：没有登记/)
})

test('doctor marks the installation unhealthy when no supported client is registered', async t => {
  const { home, dataDir, env } = await fixture(t)
  await installFixture({ dataDir })
  const report = await doctor({ dataDir, env, home })
  assert.equal(report.healthy, false)
  assert.ok(report.lines.some(line => line.startsWith('✗ Claude Code：没有登记')))
  assert.ok(report.lines.some(line => line.startsWith('✗ Codex：没有登记')))
  const result = spawnSync(process.execPath, [cli, 'doctor'], { cwd: home, env, encoding: 'utf8' })
  assert.equal(result.status, 1, result.stdout + result.stderr)
})

/** npm install -g 之后的样子：<prefix>/lib/node_modules/media-look-mcp 和 <prefix>/bin/media-look-mcp。 */
async function npmFixture({ root }) {
  const from = join(root, 'prefix', 'lib', 'node_modules', 'media-look-mcp'), bin = join(root, 'prefix', 'bin')
  await mkdir(join(from, 'mcp'), { recursive: true })
  await mkdir(bin, { recursive: true })
  await writeFile(join(from, 'package.json'), JSON.stringify({ name: 'media-look-mcp', version: '1.2.3' }))
  await writeFile(join(from, 'mcp', 'server.js'), '')
  await writeFile(join(bin, 'media-look-mcp'), '#!/bin/sh\n')
  await chmod(join(bin, 'media-look-mcp'), 0o755)
  await writeFile(join(bin, 'npx'), '#!/bin/sh\n')
  await chmod(join(bin, 'npx'), 0o755)
  return { from, bin }
}

test('npm 全局安装：客户端登记 media-look-mcp 或 npx 时安装和登记都有效', async t => {
  for (const [command, args] of [['media-look-mcp', []], ['media-look-mcp', undefined], ['npx', ['-y', 'media-look-mcp']], ['npx', ['-y', 'media-look-mcp@latest']]]) {
    const { root, home, dataDir, env } = await fixture(t)
    const { from, bin } = await npmFixture({ root })
    await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'media-look': { command, args } } }))
    const report = await doctor({ dataDir, env: { ...env, PATH: bin }, home, from })
    assert.equal(report.healthy, true, report.lines.join('\n'))
    assert.ok(report.lines.includes(`✓ 安装：npm 包 1.2.3（${from}）`), report.lines.join('\n'))
    assert.ok(report.lines.includes(`✓ Claude Code：已登记（${command}）`), report.lines.join('\n'))
  }
  const { root, home, dataDir, env } = await fixture(t)
  const { from, bin } = await npmFixture({ root })
  await mkdir(join(home, '.codex'))
  await writeFile(join(home, '.codex', 'config.toml'), '[mcp_servers.media-look]\ncommand = "media-look-mcp"\n')
  const report = await doctor({ dataDir, env: { ...env, PATH: bin }, home, from })
  assert.equal(report.healthy, true, report.lines.join('\n'))
  assert.ok(report.lines.includes('✓ Codex：已登记'))
})

test('npm 全局安装：命令不在 PATH、登记的是别的包时登记无效，并写出登记命令', async t => {
  const { root, home, dataDir, env } = await fixture(t)
  const { from, bin } = await npmFixture({ root })
  const report = entry => writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'media-look': entry } }))
  await report({ command: 'media-look-mcp', args: [] })
  const lost = await doctor({ dataDir, env, home, from })
  assert.equal(lost.healthy, false)
  assert.ok(lost.lines.includes('✗ Claude Code：登记的命令或入口无效。运行 claude mcp remove media-look -s user，再运行 claude mcp add media-look -s user -- media-look-mcp'), lost.lines.join('\n'))
  assert.ok(lost.lines.includes('✗ Codex：没有登记。运行 codex mcp add media-look -- media-look-mcp'), lost.lines.join('\n'))
  await report({ command: 'npx', args: ['-y', 'other-mcp'] })
  assert.equal((await doctor({ dataDir, env: { ...env, PATH: bin }, home, from })).healthy, false)
})

test('Claude Code 或 Codex 任一登记当前安装版即可；可选能力缺失不影响健康', async t => {
  for (const client of ['claude', 'codex']) {
    const { home, dataDir, env } = await fixture(t)
    const server = await installFixture({ dataDir })
    await writeFile(join(dataDir, 'config.json'), JSON.stringify({
      ffmpegPath: 'missing-ffmpeg',
      ffprobePath: 'missing-ffprobe',
      download: { command: 'missing-yt-dlp' },
      asr: { moss: { command: 'missing-speech' } },
      web: { chrome: { path: join(home, 'missing-chrome') } },
      doc: { office: { kit: join(home, 'missing-libreoffice') } },
      ocr: { local: { python: join(home, 'missing-python') } },
    }))
    if (client === 'claude') {
      await writeFile(join(home, '.claude.json'), JSON.stringify({
        mcpServers: { 'media-look': { command: process.execPath, args: [server] } },
      }))
    } else {
      const codex = join(home, '.codex')
      await mkdir(codex)
      await writeFile(join(codex, 'config.toml'), `[mcp_servers.media-look]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(server)}]\n`)
    }

    const report = await doctor({ dataDir, env, home })
    assert.equal(report.healthy, true, report.lines.join('\n'))
    assert.ok(report.lines.some(line => line.startsWith('✗ ffmpeg：')))
    assert.ok(report.lines.some(line => line.startsWith('✗ yt-dlp：')))
    assert.ok(report.lines.some(line => line.startsWith('✗ 转写模型：') && line.endsWith('speech transcribe /System/Library/Sounds/Glass.aiff --engine moss --backend mlx')), report.lines.join('\n'))
    assert.ok(report.lines.some(line => line.startsWith(client === 'claude' ? '✗ Codex：没有登记' : '✗ Claude Code：没有登记')))
  }
})

test('doctor 忽略注释及其他服务器入口并拒绝缺失或悬空的安装入口', async t => {
  const options = await fixture(t)
  const server = await installFixture(options)
  const dir = join(options.home, '.codex')
  await mkdir(dir)
  const register = path => writeFile(join(dir, 'config.toml'), [
    '[mcp_servers.media-look]', 'command = "node"', 'args = [' + JSON.stringify(path) + ']',
    '# args = [' + JSON.stringify(server) + ']', '[mcp_servers.other]', 'args = [' + JSON.stringify(server) + ']',
  ].join('\n'))
  await register('old.js')
  assert.equal((await doctor(options)).healthy, false)
  await register(server)
  assert.equal((await doctor(options)).healthy, true)
  await rm(server)
  assert.equal((await doctor(options)).healthy, false)
  await rm(join(options.dataDir, 'app', '1.0.0'), { recursive: true })
  assert.equal((await doctor(options)).healthy, false)
})

test('单个客户端配置损坏时继续检查另一客户端', async t => {
  const options = await fixture(t)
  const server = await installFixture(options)
  const codex = join(options.home, '.codex')
  await mkdir(codex)
  await writeFile(join(codex, 'config.toml'), `[mcp_servers.media-look]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(server)}]\n`)
  await writeFile(join(options.home, '.claude.json'), '{broken json')

  let report = await doctor(options)
  assert.equal(report.healthy, true, report.lines.join('\n'))
  assert.ok(report.lines.some(line => line.startsWith('✗ Claude Code：') && /解析|有效/.test(line)))
  assert.ok(report.lines.some(line => line.startsWith('✓ Codex：')))

  await writeFile(join(options.home, '.claude.json'), JSON.stringify({
    mcpServers: { 'media-look': { command: process.execPath, args: [server] } },
  }))
  await writeFile(join(codex, 'config.toml'), '[mcp_servers.media-look]\ncommand = "node"\nargs = [\n')
  report = await doctor(options)
  assert.equal(report.healthy, true, report.lines.join('\n'))
  assert.ok(report.lines.some(line => line.startsWith('✓ Claude Code：')))
  assert.ok(report.lines.some(line => line.startsWith('✗ Codex：') && line.includes('config.toml')))
})

test('doctor 按 TOML 读取单引号、行内环境、点分键、注释和多行参数', async t => {
  const options = await fixture(t)
  options.dataDir = join(options.home, '目录 #1')
  options.env.MEDIA_LOOK_HOME = options.dataDir
  const server = await installFixture(options)
  const dir = join(options.home, '.codex')
  await mkdir(dir)
  const check = async (lines, expected) => {
    await writeFile(join(dir, 'config.toml'), lines.join('\n'))
    const report = await doctor(options)
    assert.equal(report.healthy, expected, report.lines.find(s => s.includes('Codex：')))
  }
  const actual = `args = ['${server}']`
  const head = '[mcp_servers.media-look]', command = "command = 'node'"
  const env = `env = { MEDIA_LOOK_HOME = '${options.dataDir}' } # 目录名含 #`
  await check([head, command, actual, env], true)
  await check(["[ 'mcp_servers' . 'media-look' ] # 客户端", command, "args = [ # 参数", "  '" + server + "',", "]",
    '[mcp_servers."media-look".env]', `'MEDIA_LOOK_HOME' = '${options.dataDir}' # 注释`], true)
  await check([head, command, actual, `env.MEDIA_LOOK_HOME = '${options.dataDir}'`], true)
  await check([head, command, "args = ['old.js'] # " + actual, env, '[mcp_servers.other]', actual], false)
  await check([head, command, actual, "env = { MEDIA_LOOK_HOME = 'other' }"], false)
  await check([head, command, "args = ['old.js', '" + server + "']", env], false)
  await check([head, actual, env, '# ' + command], false)
  await check([head, command, actual, 'env = { bad = "broken"'], false)
})

test('doctor 在 npm 安装下提示忽略的配置项，只有拼写错误阻止使用配置', async t => {
  const options = await fixture(t)
  const { home, dataDir, env } = options
  const { from, bin } = await npmFixture(options)
  await mkdir(dataDir)
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'media-look': { command: 'media-look-mcp' } } }))
  const check = async raw => {
    await writeFile(join(dataDir, 'config.json'), JSON.stringify(raw))
    return doctor({ dataDir, env: { ...env, PATH: bin }, home, from })
  }
  const warning = await check({ web: { newerKey: 'fixture-hidden-value' } })
  assert.equal(warning.healthy, true)
  assert.match(warning.lines.join('\n'), /忽略.*web\.newerKey/)
  assert.doesNotMatch(warning.lines.join('\n'), /fixture-hidden-value/)
  const typo = await check({ offlineOnyl: true })
  assert.equal(typo.healthy, false)
  assert.match(typo.lines.join('\n'), /offlineOnyl/)
})
