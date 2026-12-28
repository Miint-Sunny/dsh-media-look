#!/usr/bin/env node
/** media-look-mcp 命令。不带参数时启动 MCP 服务器（MCP 客户端和 npx 都这样调用）；install、setup、doctor 管理安装和客户端登记，install-ocr 安装本机文字识别，结果写 stdout，出错写 stderr。 */
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const USAGE = `用法：
  media-look-mcp                 启动 MCP 服务器（stdio，由 MCP 客户端调用）
  media-look-mcp install         将当前安装包安装到 ~/.media-look/app/<版本>+<提交号>/，并让 current 指向它
  media-look-mcp setup claude    在 Claude Code 中登记为用户级 MCP 服务器
  media-look-mcp setup codex     在 Codex 中登记
  media-look-mcp doctor          检查运行时、外部程序、密钥文件和两个客户端的登记
  media-look-mcp install-ocr     核对本机文字识别的下载清单；加 --install 开始下载和安装
`

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 19)) {
  process.stderr.write(`media-look 需要 Node.js 22.19 或更高版本，当前版本是 ${process.versions.node}\n`)
  process.exit(1)
}

const [command, ...rest] = process.argv.slice(2)
if (!command) {
  await (await import('./server.js')).serve()
} else if (['help', '--help', '-h'].includes(command)) {
  process.stdout.write(USAGE)
} else if (command === 'install-ocr') {
  const script = fileURLToPath(new URL('../scripts/install-ocr.mjs', import.meta.url))
  process.exitCode = spawnSync(process.execPath, [script, ...rest], { stdio: 'inherit' }).status ?? 1
} else {
  const manage = await import('./manage.js')
  const env = process.env
  const home = homedir()
  try {
    const dataDir = await manage.dataDirOf({ home, env })
    const runtime = manage.runtimeCommand({ env })
    const next = `${manage.runtimeText(runtime)} ${JSON.stringify(manage.serverPathOf(dataDir).replace(/server\.js$/, 'cli.js'))}`
    if (command === 'install' && rest.length === 0) {
      const done = await manage.install({ dataDir })
      const kept = done.previous && done.previous !== done.version ? `，保留上一个版本 ${done.previous}` : ''
      if (done.untracked.length) process.stdout.write(`无法确认旧版本 ${done.untracked.join('、')} 是否仍在使用，已保留目录。重启使用它的客户端并确认旧服务器已退出后可手动清理。\n`)
      const removed = done.removed.length ? `，已删除 ${done.removed.join('、')}` : ''
      process.stdout.write(`已安装 ${done.version}：${done.target}，current 指向它${kept}${removed}。\n接入客户端：\n  ${next} setup claude\n  ${next} setup codex\n`)
    } else if (command === 'setup' && rest.length === 1 && rest[0] === 'claude') {
      const done = await manage.setupClaude({ dataDir, env, home, runtime })
      process.stdout.write(`已在 Claude Code 中登记 ${manage.SERVER_NAME}（用户级；会话开始时只向模型提供工具名）：${manage.runtimeText(runtime)} ${JSON.stringify(done.spec.args[0])}。新建的会话生效。${done.backup ? `\n修改前的配置已复制到 ${done.backup}` : ''}\n`)
    } else if (command === 'setup' && rest.length === 1 && rest[0] === 'codex') {
      const done = await manage.setupCodex({ dataDir, env, home, runtime })
      process.stdout.write(`已在 Codex 中登记 ${manage.SERVER_NAME}（工具超时 ${manage.CODEX_TOOL_TIMEOUT_SECONDS} 秒）：${manage.runtimeText(runtime)} ${JSON.stringify(done.server)}。新建的会话生效。${done.backup ? `\n修改前的配置已复制到 ${done.backup}` : ''}\n`)
    } else if (command === 'doctor' && rest.length === 0) {
      const { lines, healthy } = await manage.doctor({ dataDir, env, home })
      process.stdout.write(lines.join('\n') + '\n')
      process.exitCode = healthy ? 0 : 1
    } else {
      process.stderr.write(USAGE)
      process.exitCode = 2
    }
  } catch (error) {
    process.stderr.write(`media-look：${error.message}\n`)
    process.exitCode = 1
  }
}
