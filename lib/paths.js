/** 输入文件只来自解析符号链接后的工作区或 allowedRoots。 */
import { posix, win32 } from 'node:path'
import * as nativeFs from 'node:fs/promises'
import { createPathGuard } from './look/paths.js'

const blocked = new Set(['.m3u', '.m3u8', '.pls', '.ffconcat', '.concat', '.sdp', '.mpd'])

/** 校验媒体入口路径。
 * @param {string} path 调用者给的路径。
 * @param {{cwd?:string,allowedRoots:string[]}} scope 会话和配置授权目录。
 * @param {object} fs 可注入文件元数据读取器。
 * @returns {Promise<string>} 普通文件的规范绝对路径。
 */
export async function resolveMediaPath(path, scope, fs = nativeFs, { platform = process.platform, deniedPaths = [], configFile = 'config.json' } = {}) {
  const { isAbsolute, relative, resolve, extname, sep } = platform === 'win32' ? win32 : posix
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw Error('媒体路径不能为空')
  if (!isAbsolute(path) && !scope.cwd) throw Error('没有会话工作区时必须传绝对路径')
  const allowedRoots = [...(scope.cwd ? [scope.cwd] : []), ...scope.allowedRoots]
  for (const root of allowedRoots) if (!isAbsolute(root)) throw Error('allowedRoots 必须是绝对路径')
  let candidate
  if (platform === 'win32') {
    const guard = createPathGuard({ allowedRoots, deniedPaths, cwd: scope.cwd, configFile, fs, platform })
    candidate = (await guard.resolve(path)).realPath
  } else {
    candidate = await fs.realpath(isAbsolute(path) ? path : resolve(scope.cwd, path))
    const roots = await Promise.all(allowedRoots.map(root => fs.realpath(root)))
    if (!roots.some(root => { const rel = relative(root, candidate); return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel)) })) throw Error('媒体文件不在会话工作区或 allowedRoots 内')
    if (!(await fs.stat(candidate)).isFile()) throw Error('媒体路径必须是普通文件')
  }
  if (blocked.has(extname(candidate).toLowerCase()) || blocked.has(extname(path).toLowerCase())) throw Error('不支持播放列表或 concat 格式')
  return candidate
}

/** 拒绝改名后的播放列表；ffmpeg 还需限制允许的解封装器。
 * @param {Buffer} bytes 文件开头的字节。
 * @returns {void}
 */
export function checkMediaHeader(bytes) {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart()
  if (/^(#EXTM3U|ffconcat\s|\[playlist\]|<\?xml|<MPD\b|v=0\s)/i.test(text)) throw Error('不支持播放列表或外部引用格式')
}

/** 限制解封装器，防止容器把另一文件当作输入。白名单要覆盖 lib/look/folder.js 的 MEDIA_EXTENSIONS（test/media-types.test.js 核对）。
 * @type {string[]}
 */
export const inputOptions = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,avi,flv,mpeg,mpegts,mp3,wav,flac,ogg,aac,aiff,asf,amr,caf']
