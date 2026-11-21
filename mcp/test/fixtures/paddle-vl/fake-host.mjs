/** 只供 ocr-paddle-vl-engine.test.js：代替宿主进程。按 argv[2] 的 JSON（settings、tmpDir、image）建 PaddleOCR-VL 引擎，解析一页后在 stdout 写一行 ready，
 * 然后一直运行，直到被信号结束；不处理 SIGTERM，和没有为它装处理函数的宿主一样直接退出。 */
import { createPaddleVl } from '../../../../lib/look/ocr/paddle-vl-engine.js'

const { settings, tmpDir, image } = JSON.parse(process.argv[2])
const engine = createPaddleVl({ settings, killGraceMs:300, tmpDir })
await engine.recognize(image)
process.stdout.write('ready\n')
setInterval(() => {}, 1000)
