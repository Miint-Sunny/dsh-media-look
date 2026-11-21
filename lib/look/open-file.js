/** 使用系统关联的应用打开已核对的本机配置或来源清单。 */
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { safeEnvironment } from '../process.js'
import { LookError } from './errors.js'

const exec = promisify(execFile)

/** Windows 把文件名作为字面路径传给 PowerShell，macOS 使用默认文本编辑器。 */
export async function openDefaultFile(file, { platform = process.platform, env = process.env, run = exec } = {}) {
  if (platform === 'darwin') {
    await run('/usr/bin/open', ['-t', file])
    return
  }
  if (platform !== 'win32') throw new LookError('unsupported', '当前系统不支持从配置页打开文件。')
  const powershell = win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const encode = value => Buffer.from(value, 'utf16le').toString('base64')
  const command = "Invoke-Item -LiteralPath ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + encode(file) + "'))) -ErrorAction Stop"
  try {
    await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encode(command)], { windowsHide: true, env: safeEnvironment(env) })
  } catch {
    throw new LookError('unavailable', '无法使用默认应用打开文件。请检查 Windows 的文件关联，或在文件资源管理器中打开。')
  }
}
