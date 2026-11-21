/** 假服务和假版面检测进程共用：读 --model 目录里的 fake.json，把事件逐行追加到它指定的 report 目录，探测网络是否被沙箱拒绝，从 stdin 读口令。 */
import { appendFileSync, readFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** 每次调用都重新读，测试在两页之间改写它来切换行为。 */
export const control = model => JSON.parse(readFileSync(join(model, 'fake.json'), 'utf8'))

export function reporter(role, model) {
  return event => appendFileSync(join(control(model).report, 'events.jsonl'), JSON.stringify({ role, pid:process.pid, at:Date.now(), ...event }) + '\n')
}

/** 连接成功写 connected，被拒绝写错误码（沙箱拒绝是 EPERM），3 秒没有结果写 timeout。 */
export function tryConnect(port, host) {
  return new Promise(resolve => {
    const socket = connect(port, host)
    socket.setTimeout(3000, () => {socket.destroy();resolve('timeout')})
    socket.once('connect', () => {socket.destroy();resolve('connected')})
    socket.once('error', error => resolve(error.code))
  })
}

export function tryListen() {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', error => resolve(error.code))
    server.listen(0, '127.0.0.1', () => server.close(() => resolve('listening')))
  })
}

/** 和真进程一样，stdin 的第一行是本次启动的口令，之后每行交给 onLine；口令不是 64 位十六进制时写 stderr 并以退出码 2 退出。 */
export function readKey(onLine = () => {}) {
  return new Promise(resolve => {
    let key
    createInterface({ input:process.stdin }).on('line', line => {
      if (key !== undefined) return onLine(line)
      key = line
      if (!/^[0-9a-f]{64}$/.test(key)) {process.stderr.write('stdin 的第一行必须是 64 位十六进制口令\n');process.exit(2)}
      resolve(key)
    }).on('close', () => {if (key === undefined) {process.stderr.write('stdin 在给出口令之前关闭\n');process.exit(2)}})
  })
}

/** 和真进程一样：收到 SIGTERM 或 stdin 关闭就退出；fake.json 的 ignoreStop 为 true 时都不理，只能被 SIGKILL 结束。 */
export function exitOnStop(model, report) {
  const stop = event => () => {report({ event });if (!control(model).ignoreStop) process.exit(0)}
  process.on('SIGTERM', stop('term'))
  process.stdin.on('end', stop('stdin-end'))
  process.stdin.resume()
  // 不理停止请求时，stdin 关闭后事件循环也不能空，否则进程会自己退出。
  if (control(model).ignoreStop) setInterval(() => {}, 1000)
}
