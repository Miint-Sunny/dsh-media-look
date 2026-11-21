/** 配置并发测试：只访问参数指定的合成目录；凭据查询可暂停，文件读写和锁均使用生产实现。 */
import Schema from '@deepseek-ai/schemastery'
import { join } from 'node:path'
import { createSettings } from '../../../lib/look/settings.js'

const home = process.argv[2]
let release, waiting
const settings = createSettings({ home, env: { MEDIA_LOOK_HOME: home }, Schema, cordis: { cache: { dir: join(process.env.HOME, 'cache') } },
  readCloud: async () => {
    if (waiting) { process.send({ event: 'holding' }); await waiting }
    return { asr: [], ocr: [] }
  },
})
process.on('message', async message => {
  if (message.method === 'release') { release?.(); waiting = undefined; return }
  if (message.hold) waiting = new Promise(resolve => { release = resolve })
  try { await settings[message.method](message.request); process.send({ id: message.id, ok: true }) }
  catch (error) { process.send({ id: message.id, ok: false, code: error.code, message: error.message }) }
})
process.send({ event: 'ready' })
