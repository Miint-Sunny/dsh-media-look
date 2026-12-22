/** 只供 ocr-bench-paddle-vl.test.js：代替 ocr-bench-paddle-vl.py，每行请求回一页空结果。和真 worker 一样 stdin 读到结束就退出。
 * 收到 SIGTERM 时记下 term：真 worker 收到它时，PaddlePaddle 的崩溃信号处理会自己触发 SIGSEGV。
 * fake.json 的 ignoreStop 为 true 时 stdin 关闭后也不退出，只能被 SIGKILL 结束。 */
import { createInterface } from 'node:readline'
import { control, reporter } from './common.mjs'

// argv 和真进程相同：-I <worker.py> <版面模型目录> <模型目录> <服务地址> <服务进程号> <临时目录> <流水线版本> <版面模型名>。
const [, script, , model] = process.argv.slice(2)
const report = reporter('worker', model)
report({ event:'start', script })
process.on('SIGTERM', () => {report({ event:'term' });process.exit(0)})
createInterface({ input:process.stdin }).on('line', line => {
  const { id } = JSON.parse(line)
  process.stdout.write(JSON.stringify({ id, width:10, height:10, inputWidth:10, inputHeight:10, text:'', parsing:[], calls:[{ finish:'stop', tokens:3 }], ms:1, cold:true }) + '\n')
}).on('close', () => {
  report({ event:'stdin-end' })
  if (!control(model).ignoreStop) process.exit(0)
  setInterval(() => {}, 1000)
})
