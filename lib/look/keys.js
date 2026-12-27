/** 云端请求用的凭据读取：MCP 入口，以及 dsh.keySource 为 file 时的 DSH 入口，读用户配置的 KEY=VALUE 文件（fileKeys）；DSH 入口跟随「模型」页时见 look/dsh-models.js。
 * 返回 {name, value, missing, where}：name 是查的凭据名，value 是值（没有时为空），missing 是缺少值时给模型和用户的说明，where 是密钥所在的位置，提供方拒绝密钥时写进报错。
 * 值不进任何日志、结果和报错。 */
import { open, readFile } from 'node:fs/promises'
import { LookError } from './errors.js'

/** 读 key 文件。文件不存在时返回空表，云端引擎会报「没有 key」，路由退回本地；别的读取错误报 bad_config，原来的文件系统错误放在 cause 里。
 * 认 KEY=VALUE、export KEY=VALUE 和带引号的值；# 开头的行是注释。
 * @param {string} path key 文件路径。
 * @param {Function} [read] 可注入的读文件函数。
 * @returns {Promise<Map<string,string>>} 名字到值。
 */
export async function loadKeys(path, read = readFile) {
  let text
  try {
    text = await read(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return new Map()
    throw Object.assign(new LookError('bad_config', `密钥文件 ${path} 无法读取（${error.code ?? '未知错误'}）`), { cause: error })
  }
  const keys = new Map()
  for (const line of text.split('\n')) {
    if (/^\s*(#|$)/.test(line)) continue
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (match) keys.set(match[1], match[2].replace(/^(['"])(.*)\1$/, '$2'))
  }
  return keys
}

/** 按需从同一个已打开文件取时间戳和内容，替换、编辑或删除在下一次查询生效。 */
export function createKeyResolver(path) {
  let cached
  return async name => {
    let file
    try {
      file=await open(path,'r')
      const {dev,ino,size,mtimeNs,ctimeNs}=await file.stat({bigint:true})
      const version=[dev,ino,size,mtimeNs,ctimeNs].join(':')
      if(cached?.version===version) return cached.keys.get(name)
      const keys=await loadKeys(path,()=>file.readFile('utf8'))
      cached={version,keys}
      return keys.get(name)
    } catch(error) {
      cached=undefined
      if(error.code==='ENOENT') return undefined
      if(error instanceof LookError) throw error
      throw new LookError('bad_config',`密钥文件 ${path} 无法读取（${error.code??'未知错误'}）`)
    } finally {await file?.close()}
  }
}

/** MCP 入口和 dsh.keySource 为 file 时 DSH 入口的云端凭据：按引擎配置里的名字（apiKeyEnv、keyEnv）从 key 文件取值。
 * @param {string} path key 文件路径。
 * @returns {(provider:string,name:string)=>Promise<{name:string,value?:string,missing:string,where:string}>} 按提供方和配置里的名字查凭据。
 */
export function fileKeys(path) {
  const resolve = createKeyResolver(path)
  return async (_provider, name) => ({ name, value: await resolve(name), missing: `未配置凭据：${name}`, where: `密钥文件 ${path} 中的 ${name}` })
}
