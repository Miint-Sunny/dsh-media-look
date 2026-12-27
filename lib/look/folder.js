/** 文件夹和 ZIP 压缩包的查看：look 列出每一项（类型加一句概览，位置写 item3），look_zoom 对第 N 项调用查看，
 * look_find 只按名字搜索。概览只读文件头和元数据：图片尺寸、音视频时长、PDF 页数和 ZIP 条目数，不转写、不识别、不渲染。
 * ZIP 用中央目录读条目（lib/look/doc/zip-directory.js 的检查都在），解压单个条目放进缓存目录的 zip-entries：
 * 按「压缩包路径、文件版本、条目名」的哈希分子目录，两个入口共用，插件重启后同一条目还是同一个路径，已解压过的直接复用；
 * 两个入口把这个目录加进路径检查的允许目录，结果的「下一步」引用解压出的路径。最后一次使用超过 cache.mediaFileTtlHours 后由到期清理删除。
 */
import { crc32 } from 'node:zlib'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { windowsFilename } from '../windows.js'
import { mapSettled } from '../process.js'
import { limitRows } from './render.js'
import { clockText } from './anchor.js'
import { LookError } from './errors.js'
import { fileVersion } from './paths.js'
import { readDocSource } from './doc/source.js'
import { pruneExpiredGroups } from '../owned-directory.js'
import { listZip, openZip } from './doc/zip.js'
import { subtitleExtensions, textExtensions } from './doc/text.js'

/** 音视频的扩展名；look 服务的分派和这里的概览共用这一份。m4s 是 DASH 分段（哔哩哔哩的音轨、画面各一个）；ts 也常是 TypeScript 源码，不列。 */
export const MEDIA_EXTENSIONS = ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'flv', 'm4s', 'mts', 'm2ts', 'mpg', 'mpeg', '3gp', 'wmv', 'ogv',
  'mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg', 'opus', 'oga', 'mka', 'wma', 'amr', 'aif', 'aiff', 'caf', 'weba']
const MEDIA = new Set(MEDIA_EXTENSIONS)
/** 图片的扩展名；look 服务按图片大小上限检查的只有这些，其余不认识的扩展名先用 ffprobe 看是不是音视频。 */
export const RASTER_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'tif', 'tiff', 'heic', 'heif', 'avif', 'svg', 'bmp'])
const RASTER = RASTER_EXTENSIONS
/** 还不能查看的压缩包格式；结果里说明目前支持 ZIP。 */
export const UNFINISHED_ARCHIVES = /\.(?:tar|tgz|tar\.gz|tbz2|tar\.bz2|txz|tar\.xz|7z|rar)$/i
const MAX_FIND_HITS = 50
const MB = 1024 * 1024
/** PDF 页数只读文件头尾各 4 MB 的原始字节，不启动 PDFKit。 */
const PDF_SCAN_BYTES = 4 * MB

/** 解压出的 ZIP 条目所在的目录；入口把它加进路径检查的允许目录。
 * @param {string} cacheDir 缓存目录（两个入口共用）。
 * @returns {string} 目录的绝对路径。
 */
export const zipEntriesDir = cacheDir => join(cacheDir, 'zip-entries')
const ENTRY_GROUP = /^[0-9a-f]{64}$/
const groupName = key => createHash('sha256').update(JSON.stringify(key)).digest('hex')
const originFile = group => join(group, '.zip-source')
/** 删除最后一次使用超过 ttlMs 的解压条目。
 * @param {string} dir zipEntriesDir 的结果。
 * @param {{ttlMs:number,now?:()=>number}} options 保留时长和时钟。
 * @returns {Promise<void>}
 */
export const cleanupZipEntries = (dir, { ttlMs, now = Date.now }) => pruneExpiredGroups(dir, { name: ENTRY_GROUP, ttlMs, now })

const WORD = new Set(['doc', 'docx', 'odt', 'rtf', 'pages'])
const SLIDES = new Set(['ppt', 'pptx', 'odp', 'key'])
const SHEETS = new Set(['xls', 'xlsx', 'ods', 'csv', 'tsv', 'numbers'])
const TEXT = new Set([...textExtensions, ...subtitleExtensions])
export const DOCUMENTS = new Set([...WORD, ...SLIDES, ...SHEETS, ...TEXT, 'epub', 'pdf'])
function needsZipOrigin(path) {
  const ext = extname(path).slice(1).toLowerCase()
  return ext === 'zip' || ext !== 'pdf' && DOCUMENTS.has(ext)
}
const LINK_SUMMARY = '符号链接｜不读取链接目标'
// 概览期间被替换、换成链接或有多个硬链接的条目不读元数据，也不写大小，只标出来；其余条目照常列出。
const CHANGED_FILE = '未读取｜读取期间被移动、替换或有多个硬链接'
const CHANGED_FOLDER = '文件夹｜读取期间被移动或替换，未统计项数'
const UNREADABLE_FOLDER = '文件夹｜无权限读取，未统计项数'
/** 按名称排序，数字按数值比较（2.mp4 在 10.mp4 前面），和 Finder 的顺序一致；look 和 look_zoom 用同一个顺序编号。 */
const NAME_ORDER = new Intl.Collator('zh-Hans-CN', { numeric: true })
const byName = (a, b) => NAME_ORDER.compare(a.name, b.name)

function sizeText(bytes) {
  return bytes >= MB ? `${(bytes / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function entrySummary(row) {
  if (row.kind === 'link') return LINK_SUMMARY
  if (row.kind === 'directory') return row.entries === undefined ? row.unread : `文件夹｜${row.entries} 项`
  return row.summary
}

/** 列目录时同时核对的项数。 */
const ENTRIES_AT_ONCE = 16

/** 文件夹的条目：按名称排序，隐藏文件和 .DS_Store 不列，deniedPaths 里的不列，符号链接只标出、不解析目标。
 * 禁止路径在开始时解析一次，用于逐项核对；列完后再解析一次，期间改变了指向的，按新的规则重新列出。
 * @param {string} dir 已通过路径检查的目录。
 * @param {{denyFilter:(previous?:Function)=>Promise<(realPath:string)=>Promise<boolean>>}} options 路径检查器的 denyFilter。
 * @returns {Promise<{name:string,path:string,realPath?:string,kind:'file'|'directory'|'link'}[]>} 排序后的条目。
 */
export async function readFolderEntries(dir, { denyFilter, signal, platform = process.platform }) {
  const list = async isDenied => {
    signal?.throwIfAborted()
    const dirents = (await readdir(dir, { withFileTypes: true })).filter(dirent => !dirent.name.startsWith('.'))
    const rows = await mapSettled(dirents, ENTRIES_AT_ONCE, async dirent => {
      signal?.throwIfAborted()
      const path = join(dir, dirent.name)
      const info = await lstat(path).catch(error => { if (error.code!=='ENOENT') throw error })
      if (!info) return
      const kind = info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : undefined
      if (!kind) return
      // Windows 的链接可能指向网络共享，列出名称时无需解析目标。
      const realPath = platform === 'win32' && kind === 'link' ? undefined : await realpath(path).catch(() => undefined)
      const checked = platform === 'win32' ? realPath ?? path : realPath
      if (checked && await isDenied(checked)) return
      return { name: dirent.name, path, ...(realPath ? { realPath } : {}), kind, info, version:fileVersion(info) }
    })
    signal?.throwIfAborted()
    return rows.filter(Boolean).sort(byName)
  }
  const isDenied = await denyFilter()
  const rows = await list(isDenied)
  const current = await denyFilter(isDenied)
  return current === isDenied ? rows : list(current)
}

/** 一项的概览：类型和一句说明。只读元数据；读不出来的只写大小。 */
async function describeFile(row, { sharp, loadSharp = async () => sharp, run, probe, config, signal, platform }) {
  const {path,name,info,version}=row
  const ext = extname(name).slice(1).toLowerCase()
  const parts = []
  try {
    if (RASTER.has(ext) || MEDIA.has(ext) || ext==='pdf' || ext==='zip') {
      const windows=platform==='win32'
      const maxBytes=windows && RASTER.has(ext)?Math.min(config.maxInputGB*1e9,config.look.image.maxInputMB*MB):config.maxInputGB*1e9
      await readDocSource({realPath:path,size:info.size,mtimeMs:info.mtimeMs,version}, {maxBytes,signal}, async handle => {
        if (RASTER.has(ext)) {
          const sharp = await loadSharp()
          let source='/dev/fd/'+handle.fd
          if (windows) {
            const {buffer,bytesRead}=await handle.read(Buffer.alloc(info.size),0,info.size,0)
            source=buffer.subarray(0,bytesRead)
          }
          const meta=await sharp(source,{limitInputPixels:config.look.image.maxInputPixels}).metadata()
          if (meta.width && meta.height) parts.push(`图片｜${meta.width}×${meta.height}`)
        } else if (MEDIA.has(ext)) {
          const openedRun=(command,args,options)=>run(command,args.map(arg=>arg===path?'/dev/fd/3':arg),{...options,extraFds:[handle.fd]})
          const probed=await probe(path,windows?{run,config,signal,fd:handle.fd}:{run:openedRun,config,signal})
          if (probed.durationSec != null) parts.push(`${probed.hasVideo?'视频':'音频'}｜${clockText(Math.round(probed.durationSec))}`)
        } else if (ext==='pdf') {
          const pages=await countPdfPages(handle,info.size)
          parts.push(pages?`PDF｜${pages} 页`:'PDF')
        } else {
          const entries=await listZip(handle,{limits:{maxZipEntries:config.doc.maxZipEntries,maxUnzippedMB:config.doc.maxUnzippedMB},signal})
          parts.push(`ZIP 压缩包｜${entries.length} 个条目`)
        }
      })
    } else if (UNFINISHED_ARCHIVES.test(name)) parts.push('压缩包｜目前仅支持查看 ZIP')
    else if (WORD.has(ext)) parts.push('Word 文档')
    else if (SLIDES.has(ext)) parts.push('幻灯片')
    else if (SHEETS.has(ext)) parts.push('表格')
    else if (ext==='epub') parts.push('电子书')
    else if (TEXT.has(ext)) parts.push(subtitleExtensions.includes(ext)?'字幕':'文本')
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code==='denied') return CHANGED_FILE
    if (['PROCESS_INTERRUPTED','ABORT_ERR'].includes(error.code) || error.name==='AbortError') throw error
    // 普通格式失败仍只显示已检查文件的大小。
  }
  signal?.throwIfAborted()
  parts.push(sizeText(info.size))
  return parts.join('｜')
}

/** 读 PDF 的头尾两段（文件不大时整份），按文件中的顺序拼接；增量更新写在文件末尾，最新的 /Root 和对象定义都在尾部。 */
async function readPdfEnds(handle, size) {
  const read = async (position, length) => {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, position)
    return buffer.subarray(0, bytesRead).toString('latin1')
  }
  if (size <= 2 * PDF_SCAN_BYTES) return await read(0, size)
  return (await read(0, PDF_SCAN_BYTES)) + '\\n' + (await read(size - PDF_SCAN_BYTES, PDF_SCAN_BYTES))
}

const lastMatch = (text, pattern) => {
  let last
  for (const match of text.matchAll(pattern)) last = match
  return last
}

/** 对象 number 在文件中最后一次定义的内容；增量更新重新定义的对象写在后面，以最后一次为准。 */
function lastObject(text, number) {
  const start = new RegExp(`(?<![0-9])${number}\\s+\\d+\\s+obj\\b`, 'g')
  const stop = /\bendobj\b/g
  let body
  for (let match; (match = start.exec(text));) {
    stop.lastIndex = start.lastIndex
    const end = stop.exec(text)
    if (!end) return undefined
    body = text.slice(start.lastIndex, end.index)
    start.lastIndex = stop.lastIndex
  }
  return body
}

/** PDF 的页数：最后一个 /Root 指向的目录对象 → 它的 /Pages 指向的页树根节点 → 根节点的 /Count。
 * 增量更新过的 PDF 里旧修订的页对象仍在文件中，按对象号取最后一次定义，不会重复计算。
 * 目录或页树在压缩的对象流里（PDF 1.5 起）、或不在读取的头尾范围内时返回 undefined，概览只报类型。
 */
async function countPdfPages(handle, size) {
  const text = await readPdfEnds(handle, size)
  const root = lastMatch(text, /\/Root\s+(\d+)\s+\d+\s+R\b/g)?.[1]
  const catalog = root && lastObject(text, root)
  const tree = catalog && /\/Pages\s+(\d+)\s+\d+\s+R\b/.exec(catalog)?.[1]
  const pages = tree && lastObject(text, tree)
  const count = pages && /\/Count\s+(\d+)\b(?!\s+\d+\s+R)/.exec(pages)?.[1]
  return count ? Number(count) : undefined
}

/** 建文件夹和压缩包的查看服务。dispatch 由 look 服务提供：对一个已通过检查的普通文件执行 look。
 * @param {{config:object,sharp:Function,run:Function,probe:Function,zipDir:string,dispatch:(path:string,args:object,context:object,scope:object)=>Promise<object>}} options 配置和注入的依赖；probe 读音视频时长；zipDir 放解压出的条目（zipEntriesDir 的结果）。
 * @returns {{lookFolder:Function,zoomFolderItem:Function,findFolder:Function,lookZip:Function,zoomZipItem:Function,findZip:Function,verifyZipEntry:Function}} 两个目标的 look、zoom（at 为 itemN）和 find，以及解压条目的来源检查。
 */
export function createFolderViews({ config, sharp, loadSharp, run, probe, zipDir, dispatch, platform = process.platform }) {
  const bounded = (rows, lines, query) => limitRows(rows, config.look.budget?.textChars ?? Infinity, lines, query)
  const limits = () => ({ maxZipEntries: config.doc.maxZipEntries, maxUnzippedMB: config.doc.maxUnzippedMB })

  /** look 一个文件夹：只给列出的那些项算概览。 */
  async function lookFolder(file, context, scope) {
    const rows = await readFolderEntries(file.realPath, {...context,signal:scope?.signal,platform})
    const shown = rows.slice(0, config.look.folder.maxItems)
    // 组件加载失败是安装问题，不是某个文件读不出来：逐项概览会收起报错，所以先加载一次，让原因交回调用方。
    if (shown.some(row => row.kind === 'file' && RASTER.has(extname(row.name).slice(1).toLowerCase()))) await loadSharp?.()
    await mapSettled(shown, config.look.folder.metadataConcurrency, async row => {
      scope?.signal?.throwIfAborted()
      if (row.kind === 'directory') {
        // 只核对目录身份和真实路径：子文件夹里增删文件不影响计数；被换成别的目录或链接时不统计，不读链接目标。
        const same=async()=>{
          const info=await lstat(row.path).catch(()=>undefined)
          return !!info?.isDirectory() && info.dev===row.info.dev && info.ino===row.info.ino && await realpath(row.path).catch(()=>undefined)===row.path
        }
        row.unread=CHANGED_FOLDER
        if (!await same()) return
        let dirents
        try { dirents=await readdir(row.path,{withFileTypes:true}) }
        catch (error) { if (['EACCES','EPERM'].includes(error.code)) { row.unread=UNREADABLE_FOLDER; return } if (['ENOENT','ENOTDIR'].includes(error.code)) return; throw error }
        if (await same()) row.entries=dirents.filter(dirent=>!dirent.name.startsWith('.')).length
      }
      else if (row.kind === 'file') row.summary = await describeFile(row, { sharp, loadSharp, run, probe, config, signal: scope?.signal, platform })
    })
    scope?.signal?.throwIfAborted()
    const lines = []
    let partial = false
    if (rows.length > shown.length) { partial = true; lines.push(`共 ${rows.length} 项，列出前 ${shown.length} 项，还有 ${rows.length - shown.length} 项未列出。`) }
    if (!rows.length) lines.push('文件夹为空。')
    const first = rows.findIndex(row => row.kind !== 'link' && row.realPath) + 1
    return {
      kind: 'doc', title: `【文件夹】${basename(file.realPath)}｜${rows.length} 项`, lines, partial,
      ...bounded(shown.map((row, index) => `item${index + 1}｜${row.name}｜${entrySummary(row)}`), lines),
      images: [],
      next: [
        ...(first ? [`look_zoom(target=${JSON.stringify(file.realPath)}, at='item${first}') 查看第 ${first} 项（位置为清单中的编号）`] : []),
        `look_find(target=${JSON.stringify(file.realPath)}, query="文件名") 按文件名搜索，不读取文件内容`,
      ],
      ui: { toc: shown.map((row, index) => ({ anchor: `item${index + 1}`, label: row.name })), read: [{ stage: 'source', route: 'folder' }] },
    }
  }

  /** zoom itemN：第 N 项是文件时对它调用 look，是子文件夹时列出它；结果写明原路径。 */
  async function zoomFolderItem(file, index, args, context, scope) {
    const rows = await readFolderEntries(file.realPath, {...context,signal:scope?.signal,platform})
    const row = rows[index - 1]
    if (!row) throw new LookError('bad_anchor', `该文件夹共 ${rows.length} 项，没有第 ${index} 项。`)
    const origin = `第 ${index} 项来自 ${file.realPath}`
    if (row.kind === 'link') throw new LookError('unsupported', `第 ${index} 项「${row.name}」是符号链接，不读取链接目标。`)
    if (row.kind === 'directory') {
      const inner = await lookFolder({ realPath: row.realPath }, context, scope)
      return { ...inner, lines: [`${origin}，这一项是子文件夹。`, ...inner.lines], next: [`look(target=${JSON.stringify(row.realPath)}) 查看该文件夹`, ...inner.next] }
    }
    const inner = await dispatch(row.realPath, { ...args, target: row.realPath, at: undefined }, context, scope)
    return { ...inner, lines: [`${origin}。`, ...inner.lines] }
  }

  /** find：只按名字。 */
  async function findFolder(file, query, context, scope) {
    const rows = await readFolderEntries(file.realPath, {...context,signal:scope?.signal,platform})
    return hitsResult(`【文件夹】${basename(file.realPath)}`, 'folder', query, rows, (row, anchor) => {
      const text = `${row.name}｜${row.path}`
      return { anchor, text }
    })
  }

  /** ZIP 的条目清单：中央目录里的全部条目按名称排序，目录条目（名字以 / 结尾）只标类型。 */
  const rowsOf = entries => entries.map(entry => ({ name: entry.name, directory: entry.name.endsWith('/'), size: entry.size, crc: entry.crc })).sort(byName)
  const zipRows = async (path, signal) => rowsOf(await listZip(path, { limits: limits(), signal }))

  /** ZIP 清单与条目读取共用同一已验证文件描述符，不复制整个压缩包。 */
  function readZipSource(file, signal, read) {
    return readDocSource(file, { maxBytes: config.maxInputGB * 1e9, signal }, async handle =>
      read(handle, file.version ?? fileVersion(await handle.stat())))
  }

  async function lookZip(file, _context, scope) {
    const rows = await readZipSource(file, scope?.signal, path => zipRows(path, scope?.signal))
    const shown = rows.slice(0, config.look.folder.maxItems)
    const lines = []
    let partial = false
    if (rows.length > shown.length) { partial = true; lines.push(`共 ${rows.length} 个条目，列出前 ${shown.length} 个，还有 ${rows.length - shown.length} 个未列出。`) }
    if (!rows.length) lines.push('压缩包中没有条目。')
    const first = rows.findIndex(row => !row.directory && (platform !== 'win32' || windowsFilename(basename(row.name)))) + 1
    return {
      kind: 'doc', title: `【压缩包】${basename(file.realPath)}｜${rows.length} 个条目`, lines, partial,
      ...bounded(shown.map((row, index) => `item${index + 1}｜${row.name}｜${row.directory ? '文件夹条目' : zipDescribe(row)}`), lines),
      images: [],
      next: [
        ...(first ? [`look_zoom(target=${JSON.stringify(file.realPath)}, at='item${first}') 解压第 ${first} 项并查看`] : []),
        `look_find(target=${JSON.stringify(file.realPath)}, query="条目名") 按条目名搜索`,
      ],
      ui: { toc: shown.map((row, index) => ({ anchor: `item${index + 1}`, label: row.name })), read: [{ stage: 'source', route: 'archive' }] },
    }
  }

  function zipDescribe(row) {
    const ext = extname(row.name).slice(1).toLowerCase()
    const type = RASTER.has(ext) ? '图片' : MEDIA.has(ext) ? '音视频' : ext === 'pdf' ? 'PDF' : WORD.has(ext) ? 'Word 文档' : SLIDES.has(ext) ? '幻灯片' : SHEETS.has(ext) ? '表格' : ext === 'epub' ? '电子书' : TEXT.has(ext) ? (subtitleExtensions.includes(ext) ? '字幕' : '文本') : '文件'
    return `${type}｜${sizeText(row.size)}`
  }

  async function matchesZipEntry(file, row, signal) {
    if (!row || row.directory || file.size !== row.size) return false
    return readDocSource(file, { maxBytes: row.size, signal }, async handle => {
      let value = 0
      for await (const chunk of handle.createReadStream({ autoClose: false, signal })) value = crc32(chunk, value)
      return value === row.crc
    })
  }

  // 来源记录只用于定位压缩包。每次续读都用当前权限重新打开原件，核对条目名、目录、文件版本和内容。
  async function verifyZipEntry(file, guard, signal, seen = new Set()) {
    const group = dirname(file.realPath)
    if (!needsZipOrigin(file.realPath) || !ENTRY_GROUP.test(basename(group)) || seen.has(group)) return false
    seen.add(group)
    try {
      if (dirname(group) !== await guard.verifyOutputRoot(zipDir)) return false
      const { source, key, version } = await readDocSource({ realPath: originFile(group) }, { maxBytes: MB, signal },
        async handle => JSON.parse(await handle.readFile({ encoding: 'utf8', signal })))
      if (version !== file.version || !Array.isArray(key) || groupName(key) !== basename(group) ||
          basename(key[2]) !== basename(file.realPath) || !/\.zip$/i.test(key[0])) return false
      const zip = await guard.resolveEntry(source, entry => verifyZipEntry(entry, guard, signal, seen))
      if (zip.realPath !== key[0] || zip.version !== key[1]) return false
      return await readZipSource(zip, signal, async path => {
        const row = (await zipRows(path, signal)).find(entry => entry.name === key[2])
        return matchesZipEntry(file, row, signal)
      })
    } catch {
      signal?.throwIfAborted()
      return false
    }
  }

  async function writeEntryFile(group, target, bytes, signal) {
    const partial = join(group, `.${randomUUID()}.part`)
    try {
      signal?.throwIfAborted()
      await writeFile(partial, bytes, { mode: 0o600, flag: 'wx', signal })
      signal?.throwIfAborted()
      await rename(partial, target)
    } catch (error) {
      await rm(partial, { force: true })
      throw error
    }
  }

  /** 解压过的条目放在 zipDir/<哈希>/<条目文件名>。再次使用时更新修改时间，到期清理按最后一次使用计算。 */
  let zipRoot
  const preparedZipRoot = () => zipRoot ??= mkdir(zipDir, { recursive: true, mode: 0o700 }).then(() => realpath(zipDir))
  async function extractEntry(file, index, signal, guard) {
    const root = await guard?.verifyOutputRoot?.(zipDir) ?? await preparedZipRoot()
    const source = await readZipSource(file, signal, async (path, version) => {
      const zip = await openZip(path, { limits: limits(), signal }), rows = rowsOf(zip.entries)
      const row = rows[index - 1]
      if (!row) throw new LookError('bad_anchor', `该压缩包共 ${rows.length} 个条目，没有第 ${index} 项。`)
      if (row.directory) throw new LookError('unsupported', `第 ${index} 项「${row.name}」是文件夹条目；其中的文件是单独的条目，可用 look_find 按名称查找。`)
      const key = [file.realPath, version, row.name]
      const name = basename(row.name)
      if (platform === 'win32' && !windowsFilename(name)) {
        throw new LookError('unsupported', 'ZIP 条目名无法在 Windows 上保存。请重命名该条目后重新打包。')
      }
      let group, target
      for (;;) {
        group = join(root, groupName(key))
        target = join(group, name)
        const existing = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (!existing) break
        if (existing.isFile() && existing.nlink === 1 && await matchesZipEntry({
          realPath: target, size: existing.size, version: fileVersion(existing),
        }, row, signal)) {
          const time = new Date()
          await utimes(target, time, time); await utimes(group, time, time)
          return { row, group, target, key }
        }
        // 保留已修改的副本，下次仍能按其版本找到新解压的原文。
        key.push(fileVersion(existing))
      }
      const bytes = await zip.read(row.name)
      return { row, group, target, key, bytes }
    })
    const { row, group, target, key, bytes } = source
    const verified = await guard?.verifyOutputRoot?.(zipDir)
    if (bytes) await mkdir(group, { recursive: true, mode: 0o700 })
    if (await realpath(group) !== group) throw new LookError('denied', '解压目录已改变，请重试。')
    if (bytes) await writeEntryFile(group, target, bytes, signal)
    if (verified && needsZipOrigin(target)) {
      const origin = { source: file.path ?? file.realPath, key, version: fileVersion(await lstat(target)) }
      await writeEntryFile(group, originFile(group), JSON.stringify(origin), signal)
    }
    return { row, path: target }
  }

  async function zoomZipItem(file, index, args, context, scope) {
    const { row, path } = await extractEntry(file, index, scope?.signal, context.guard)
    const inner = await dispatch(path, { ...args, target: path, at: undefined }, context, scope)
    return { ...inner, lines: [`第 ${index} 项「${row.name}」来自 ${file.realPath}，已解压查看。`, ...inner.lines], next: [...inner.next, `look(target=${JSON.stringify(file.realPath)}) 查看压缩包的全部条目`] }
  }

  async function findZip(file, query, scope) {
    const rows = await readZipSource(file, scope?.signal, path => zipRows(path, scope?.signal))
    return hitsResult(`【压缩包】${basename(file.realPath)}`, 'archive', query, rows, (row, anchor) => ({ anchor, text: row.name }))
  }

  /** 命中清单：素材里写「itemN｜名字」，最多 50 处。 */
  function hitsResult(title, route, query, rows, present) {
    const needle = String(query).toLowerCase()
    const result = { kind: 'doc', title: `${title}｜按名称搜索「${query}」`, lines: [], material: [], images: [], next: [], ui: { hits: { query, items: [] }, read: [{ stage: 'source', route }] } }
    let omitted = false
    rows.forEach((row, index) => {
      if (!row.name.toLowerCase().includes(needle)) return
      if (result.ui.hits.items.length === MAX_FIND_HITS) { omitted = true; return }
      const anchor = `item${index + 1}`
      const { text } = present(row, anchor)
      result.material.push(`${anchor}｜${text}`)
      result.ui.hits.items.push({ anchor, text })
    })
    if (omitted) { result.partial = true; result.lines.push(`已达到 ${MAX_FIND_HITS} 处命中上限，还有命中未列出。`) }
    if (!result.material.length) result.lines.push('未找到名称包含该文本的项。')
    return { ...result, ...bounded(result.material, result.lines, query) }
  }

  return { lookFolder, zoomFolderItem, findFolder, lookZip, zoomZipItem, findZip, verifyZipEntry }
}
