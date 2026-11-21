/** 清理测试只创建私有合成目录，不读取用户缓存。 */
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export async function cacheFiles(t) {
  const base = resolve('.local/review6/core')
  await fs.mkdir(base, { recursive: true })
  const root = await fs.mkdtemp(join(base, 'cache-files-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return {
    root,
    async write(name, data, time = Date.now()) {
      const path = join(root, name)
      await fs.mkdir(dirname(path), { recursive: true })
      await fs.writeFile(path, data)
      await fs.utimes(path, new Date(time), new Date(time))
    },
    async exists(name) {
      try { await fs.lstat(join(root, name)); return true }
      catch (error) { if (error.code === 'ENOENT') return false; throw error }
    },
  }
}
