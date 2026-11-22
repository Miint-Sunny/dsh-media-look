/** 在系统临时目录建一个测试用目录，这个测试文件的测试全部结束后整个删掉。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

const made = []
after(() => Promise.all(made.map(dir => rm(dir, { recursive: true, force: true }))))

/**
 * @param prefix 目录名前缀，放在系统临时目录下。
 * @returns 新建目录的路径。
 */
export async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
