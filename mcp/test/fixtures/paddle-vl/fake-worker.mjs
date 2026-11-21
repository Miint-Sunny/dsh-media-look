/** 只供 ocr-paddle-vl-engine.test.js：代替 paddle_vl_worker.py，讲同样的 JSON Lines 协议：stdin 第一行是口令，之后每页先等服务的 /health，再按 fake.json 向服务发块请求，都带 Authorization: Bearer <口令>。 */
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { control, exitOnStop, readKey, reporter, tryConnect } from './common.mjs'

// argv 和真进程相同：-I -B <worker.py> <版面模型目录> <模型目录> <服务地址> <临时目录> <启动秒数>。
const [, , , layoutDir, model, url, pages, startupSeconds] = process.argv.slice(2)
const report = reporter('worker', model)
const start = control(model), started = Date.now()

// 页可能在顶层代码还停在 await 时开始处理，所以 page 用到的状态先在这里声明。
let queue = Promise.resolve(), cold = true
const keyRead = readKey(line => {
  // 收到就记下，不等前一页：宿主若同时发两页，received 会连着出现两次。
  report({ event:'received', id:JSON.parse(line).id })
  queue = queue.then(async () => {
    const reply = await page(line, await keyRead)
    report({ event:'reply', id:reply.id })
    process.stdout.write(JSON.stringify(reply) + '\n')
  })
})
const key = await keyRead
report({ event:'start', key, argv:process.argv.slice(2), env:Object.keys(process.env).sort(), envText:JSON.stringify(process.env), home:process.env.HOME, cwd:process.cwd(), layoutDir, pages,
  ...(start.probe ? { probe:{ outbound:await tryConnect(443, '1.1.1.1'), otherPort:await tryConnect(start.otherPort, '127.0.0.1') } } : {}) })
exitOnStop(model, report)

function call(method, target, token, body) {
  return new Promise((resolve, reject) => {
    const sent = httpRequest(target, { method, headers:{ 'content-type':'application/json', authorization:'Bearer ' + token } }, response => {
      let text = ''
      response.on('data', chunk => {text += chunk})
      response.on('end', () => {try {resolve({ status:response.statusCode, json:JSON.parse(text) })} catch (error) {reject(error)}})
    })
    sent.once('error', reject)
    sent.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

/** 和真进程一样：401 说明端口上的服务不认这个口令，立刻报 WrongServer，不再等。 */
async function waitForServer(token) {
  for (;;) {
    let health
    try {health = await call('GET', new URL(url).origin + '/health', token)} catch {/* 还没有监听，或端口上是别的进程 */}
    if (health?.status === 401) throw Error('WrongServer: 端口上的服务拒绝了本次启动的口令')
    if (health?.json.loaded_model === model) return
    if (Date.now() - started > Number(startupSeconds) * 1000) throw Error('ServerNotReady: 服务在启动时限内未就绪')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

async function page(line, token) {
  const req = JSON.parse(line), c = control(model)
  if (c.workerError) return { id:req.id, error:c.workerError }
  try {await waitForServer(token)} catch (error) {return { id:req.id, error:error.message }}
  const png = readFileSync(req.image), width = png.readUInt32BE(16), height = png.readUInt32BE(20)
  const calls = [], parsing = []
  for (let i = 0; i < (c.blocks ?? 1); i++) {
    let r
    try {r = await call('POST', url + '/chat/completions', token, { model, max_tokens:req.maxBlockTokens, messages:[{ role:'user', content:'OCR:' }] })}
    catch (error) {
      if (c.waitOnServerError) return new Promise(() => {})
      return { id:req.id, error:'ConnectionError: ' + error.message }
    }
    if (r.status !== 200) return { id:req.id, error:'AuthenticationError: Error code: ' + r.status }
    calls.push({ finish:r.json.choices[0].finish_reason, tokens:r.json.usage.completion_tokens, maxTokens:req.maxBlockTokens })
    parsing.push({ block_label:c.labels?.[i] ?? 'text', block_content:r.json.choices[0].message.content, block_bbox:[30, 20 + 60 * i, 270, 70 + 60 * i], block_order:i + 1 })
  }
  const reply = { id:req.id, width, height, inputWidth:width, inputHeight:height, parsing, calls, ms:3, cold, ...(cold ? { startup:{ pipelineMs:1, readyMs:2 } } : {}) }
  cold = false
  return reply
}
