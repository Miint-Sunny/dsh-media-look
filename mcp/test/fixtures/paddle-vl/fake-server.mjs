/** 只供 ocr-paddle-vl-engine.test.js：代替 mlx_vlm.server，在 --port 上提供 /health 和 /v1/chat/completions，行为按 --model 目录里的 fake.json。 */
import { createServer } from 'node:http'
import { control, exitOnStop, readKey, reporter, tryConnect, tryListen } from './common.mjs'

const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1]
const port = Number(option('--port')), model = option('--model')
const report = reporter('server', model)
const start = control(model)
// 和 paddle_vl_server.py 一样先从 stdin 拿口令；之后像 mlx_vlm 0.7.11 那样，每个路由都要 Authorization: Bearer <口令>。
const key = await readKey()
report({ event:'start', key, argv:args, env:Object.keys(process.env).sort(), envText:JSON.stringify(process.env), home:process.env.HOME, cwd:process.cwd(),
  ...(start.probe ? { probe:{ listenOther:await tryListen(), outbound:await tryConnect(443, '1.1.1.1') } } : {}) })
if (start.crashOnStart) process.exit(4)
exitOnStop(model, report)
let calls = 0
const server = createServer(async (request, response) => {
  const c = control(model)
  if (request.headers.authorization !== 'Bearer ' + key) {
    report({ event:'unauthorized', url:request.url })
    response.writeHead(401, { 'content-type':'application/json', 'www-authenticate':'Bearer' })
    return response.end(JSON.stringify({ detail:'Invalid API key' }))
  }
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type':'application/json' })
    return response.end(JSON.stringify({ status:'healthy', loaded_model:model }))
  }
  let body = ''
  for await (const chunk of request) body += chunk
  const n = ++calls, maxTokens = JSON.parse(body).max_tokens
  report({ event:'completion', n, maxTokens })
  if (c.exitOnCall === n) process.exit(7)
  if (c.hang) return
  const finish = c.finish?.[n - 1] ?? 'stop'
  response.writeHead(200, { 'content-type':'application/json' })
  response.end(JSON.stringify({ choices:[{ index:0, message:{ role:'assistant', content:c.contents?.[n - 1] ?? '识别文字' }, finish_reason:finish }],
    usage:{ prompt_tokens:12, completion_tokens:finish === 'length' ? maxTokens : 7 } }))
})
server.once('error', error => {
  // uvicorn 绑定失败时写的就是这一行，宿主按它判断端口被占。
  if (error.code === 'EADDRINUSE') process.stderr.write(`ERROR:    [Errno 48] error while attempting to bind on address ('127.0.0.1', ${port}): [errno 48] address already in use\n`)
  else process.stderr.write(String(error) + '\n')
  process.exit(3)
})
setTimeout(() => server.listen(port, '127.0.0.1', () => process.stderr.write(`INFO:     Uvicorn running on http://127.0.0.1:${port} (Press CTRL+C to quit)\n`)), start.loadMs ?? 0)
