/** 生成同进程组的测试后代；后代关闭输出管道并忽略 TERM，不读文件或联网。 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MODES = ['descendant', 'cancelled', 'timeout', 'output_limit']
if (!MODES.includes(process.argv[2])) {
  // 只由 test/process.test.js 带模式参数启动；直接运行（例如不带参数的 node --test）会留下忽略 TERM 的后代。
  process.stderr.write('process-tree.mjs 只由 test/process.test.js 启动，参数为 ' + MODES.join('、') + '\n')
  process.exit(2)
}
if (process.argv[2] === 'descendant') {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
  process.send(process.pid)
} else {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'descendant'], {
    env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  child.once('message', pid => {
    process.stdout.write(`ready ${pid}\n`)
    if (process.argv[2] === 'output_limit') process.stdout.write('x'.repeat(4096))
  })
  setInterval(() => {}, 1000)
}
