/** 只供 ocr-bench-paddle-vl.test.js：代替基准直接起的 mlx_vlm.server，在 --port 上提供 /health。和真服务一样不读 stdin，只在收到信号时退出；收到 SIGTERM 时记下 term。 */
import { createServer } from 'node:http'
import { reporter } from './common.mjs'

const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1]
const port = Number(option('--port')), model = option('--model')
const report = reporter('server', model)
process.on('SIGTERM', () => {report({ event:'term' });process.exit(0)})
createServer((request, response) => {
  response.writeHead(200, { 'content-type':'application/json' })
  response.end(JSON.stringify({ status:'healthy', loaded_model:model }))
}).listen(port, '127.0.0.1', () => report({ event:'start' }))
