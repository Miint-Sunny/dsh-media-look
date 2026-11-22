// 测试夹具：用 `node --import` 预先加载，把本进程加载的每个 file: 模块（import 和 require 都算）逐行写进 MEDIA_LOOK_TEST_MODULES 指定的文件。
import { appendFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

const file = process.env.MEDIA_LOOK_TEST_MODULES
if (!file) throw new Error('MEDIA_LOOK_TEST_MODULES 没有设置')
registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file:')) appendFileSync(file, url + '\n')
    return nextLoad(url, context)
  },
})
