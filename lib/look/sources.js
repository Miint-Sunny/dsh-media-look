/** 视频来源清单（数据目录下的 sources.jsonl）：每下载一个视频网站的视频记一行，两个入口共用，不随缓存和下载文件过期。
 * 一行一个 JSON：downloadedAt 是最近一次下载的 ISO 时间；url 去掉了 token、key、sig 这类参数；platform 是主机名去掉 www.；
 * sha256 是下载文件的内容哈希；savedTo 是 look_fetch 存到的位置（可能有几个，没有就不写）。
 * 同一个链接加同一个哈希只记一行，再下载时更新时间、补上新的保存位置。不记 cookie、请求头和下载用的临时地址；模型看不到这份清单。
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { atomicWrite } from '../io.js'
import { SENSITIVE_PARAM } from './web/address.js'

/** 去掉链接里名字像 token、key、sig、session、code、auth、password 的参数和 # 后面的部分。
 * @param {string} input 下载用的链接。
 * @returns {string} 写进清单的链接。
 */
export function cleanSourceUrl(input) {
  const url = new URL(input)
  for (const key of [...url.searchParams.keys()]) if (SENSITIVE_PARAM.test(key)) url.searchParams.delete(key)
  url.hash = ''
  return url.href
}

async function hashFile(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** 建来源清单。
 * @param {{file:string,withLock:(key:string,signal:AbortSignal|undefined,work:Function)=>Promise<unknown>,warn:(message:string)=>void,now?:()=>number}} options 清单文件、两个入口共用的文件锁、写失败时的警告和时钟。
 * @returns {{file:string,record:Function,count:Function}} 记一次下载、数条数。
 */
export function createSources({ file, withLock, warn, now = Date.now }) {
  async function lines() {
    try { return (await readFile(file, 'utf8')).split('\n').filter(Boolean) }
    catch (error) { if (error.code === 'ENOENT') return []; throw error }
  }
  const parse = line => { try { return JSON.parse(line) } catch { return undefined } }
  return {
    file,
    /** 记一次视频下载。写失败（比如磁盘满）只发警告，这次下载照常返回。
     * @param {{url:string,title?:string,durationSec?:number,path:string,savedTo?:string}} download 下载结果：来源链接、标题、时长、下载文件和 look_fetch 存到的位置。
     * @returns {Promise<void>}
     */
    async record({ url, title, durationSec, path, savedTo }) {
      try {
        const sha256 = await hashFile(path), clean = cleanSourceUrl(url), downloadedAt = new Date(now()).toISOString()
        await withLock('sources-list', undefined, async () => {
          const rows = await lines()
          // 解析不了的行原样留着，不当成同一条。
          const index = rows.findIndex(line => { const row = parse(line); return row?.url === clean && row.sha256 === sha256 })
          const old = index >= 0 ? parse(rows[index]) : undefined
          const saved = [...new Set([...(old?.savedTo ?? []), ...(savedTo ? [savedTo] : [])])]
          const row = JSON.stringify({ downloadedAt, url: clean, title: title ?? old?.title ?? '', platform: new URL(clean).hostname.replace(/^www\./, ''), durationSec, sha256, ...(saved.length ? { savedTo: saved } : {}) })
          if (index >= 0) rows[index] = row
          else rows.push(row)
          await atomicWrite(file, rows.join('\n') + '\n')
        })
      } catch (error) {
        warn(`视频来源清单未能写入：${error.message}`)
      }
    },
    /** @returns {Promise<number>} 清单里的条数；文件还没有时是 0。 */
    async count() { return (await lines()).length },
  }
}
