/** 保留生产入口与 runProcess，只把系统媒体命令换为测试拥有的 Node 进程；禁止访问真实屏幕和网络。 */
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./entry-process.mjs', import.meta.url))
const spawn = childProcess.spawn
globalThis.fetch = () => { throw Error('入口取消测试禁止网络请求') }
childProcess.spawn = function(command, args, options) {
  // 源文件快照用 cp 在测试目录内复制，照常执行。
  if (command === '/bin/cp') return spawn(command, args, options)
  const stage = command === '/usr/bin/osascript' ? 'state' : command === '/usr/sbin/screencapture' ? 'capture' : command === '/usr/bin/sips' ? 'convert' : undefined
  if (!stage) throw Error('入口取消测试拒绝启动未声明的程序：' + command)
  return spawn(process.execPath, [fixture, stage], options)
}
syncBuiltinESMExports()
