/** 合成媒体进程：状态查询可直接返回固定数据；被测阶段一直等待取消。 */
import { appendFileSync } from 'node:fs'

const stage = process.argv[2]
const record = event => appendFileSync(process.env.MEDIA_LOOK_TEST_EVENTS, JSON.stringify({ event, stage, pid: process.pid }) + '\n')
process.on('SIGTERM', () => { record('terminated'); process.exit(0) })
if (stage === 'state' && process.env.MEDIA_LOOK_TEST_STAGE !== 'state') {
  process.stdout.write(JSON.stringify({ screenCapture: true, self: 1, displays: [{ main: true }], windows: [] }))
} else {
  record('started')
  setInterval(() => {}, 1000)
}
