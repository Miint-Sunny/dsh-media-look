/** yt-dlp 的本机适配；cookie 文件复制后使用，原件只读；浏览器的 Cookie 按 download.cookiesFromBrowser 的顺序检测，由插件导出成临时文件，下载结束后删除。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve, relative } from 'node:path'
import { homedir } from 'node:os'
import { outputRootCheck } from './look/paths.js'
import { LookError } from './look/errors.js'
import { cookieSources, detectCookieSource, exportBrowserCookies } from './browser-cookies.js'

/** 创建下载端口。
 * @param {object} config 完整配置。
 * @param {object} mediaIo 受控子进程、临时目录和锁。
 * @param {{platform?:string,browserPaths?:object}} [options] 运行平台；各浏览器的数据目录（见 detectCookieSource 的 paths）。
 * @returns {object} 下载 I/O。
 */
export function createDownloadIo(config, mediaIo, { platform = process.platform, browserPaths = {} } = {}) {
  const c=config.download
  const expand=p=>p.startsWith('~/')?join(homedir(),p.slice(2)):p
  const root=resolve(c.dir?expand(c.dir):join(dirname(mediaIo.root),'downloads'))
  const verifyRoot = outputRootCheck(root)
  const ownDir=record=>{if(!/^[a-zA-Z0-9-]+$/.test(record.id))throw Error('下载记录标识无效');return join(root,record.id)}
  const baseArgs=['--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-playlist','--no-warnings','--no-progress','--socket-timeout',String(c.socketTimeoutSeconds),'--retries',String(c.retries),'--fragment-retries',String(c.retries)]
  const sources=cookieSources(c.cookiesFromBrowser,platform)
  const passthrough=sources[0]?.browser==='yt-dlp'?sources[0].value:undefined
  const cookieSession=new AsyncLocalStorage()
  // b23.tv 是哔哩哔哩短链，普通短链 Cookie 不能证明视频站已登录。
  function hostsFor(url) {
    if (!url) return c.allowedHosts
    const host = new URL(url).hostname
    const bilibili = name => name === 'bilibili.com' || name.endsWith('.bilibili.com')
    return c.allowedHosts.filter(name => host === 'b23.tv' || bilibili(host) ? bilibili(name) : name === host)
  }
  const detect=url=>mediaIo.temp(workDir=>detectCookieSource({sources,hosts:hostsFor(url),workDir,paths:browserPaths}))
  async function removeSqliteCopies(dir) {
    for (const name of await fs.readdir(dir)) {
      if (name.endsWith('.sqlite') || name.endsWith('.sqlite-wal') || name.endsWith('.sqlite-journal') || name.endsWith('.sqlite-shm')) {
        await fs.rm(join(dir, name), { force: true })
      }
    }
  }
  async function prepareBrowserCookies(dir, signal, hosts) {
    const detected = await detectCookieSource({ sources, hosts, workDir: dir, paths: browserPaths })
    if (!detected.chosen) {
      await removeSqliteCopies(dir)
      return { detected, args: ['--no-cookies', '--no-cookies-from-browser'] }
    }
    const file = join(dir, 'cookies.txt')
    try {
      await exportBrowserCookies({ check: detected.chosen, file, workDir: dir, hosts, run: (command, args, options) => mediaIo.run(command, args, { ...options, timeoutSetting: 'download.timeoutSeconds' }), signal, timeoutMs: c.timeoutSeconds * 1000, platform })
    } finally {
      await removeSqliteCopies(dir)
    }
    return { detected, args: ['--cookies', file] }
  }
  async function withCookies(work,signal,url) {
    if(c.cookiesFile)return mediaIo.temp(async dir=>{const copy=join(dir,'cookies.txt');await fs.copyFile(expand(c.cookiesFile),copy);await fs.chmod(copy,0o600);return work(['--cookies',copy])})
    if(passthrough)return work(['--cookies-from-browser',passthrough])
    if(!sources.length)return work(['--no-cookies','--no-cookies-from-browser'])
    return mediaIo.temp(async dir=>{
      const { args, detected } = await prepareBrowserCookies(dir, signal, hostsFor(url))
      const session = cookieSession.getStore()
      if (session) session.detected = detected
      return work(args)
    })
  }
  async function run(args,signal) {
    try{return await withCookies(cookieArgs=>mediaIo.run(c.command,[...baseArgs,...cookieArgs,...args],{signal,timeoutMs:c.timeoutSeconds*1000,windowsTree:true,timeoutSetting:'download.timeoutSeconds'}),signal,args.at(-1))}
    catch(error){signal?.throwIfAborted();if(error instanceof LookError)throw error;const reason=ytDlpError(error.stderr);throw Error(`yt-dlp 执行失败（退出码 ${error.exitCode??'未知'}${reason?'：'+reason:''}），请检查链接、下载用的 Cookie 和站点支持情况`)}
  }
  const selection = (audio, height) => audio ? 'bestaudio' : `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]`
  function estimated(format,duration){return format.filesize??format.filesize_approx??(Number.isFinite(format.tbr)?format.tbr*duration*125:0)}
  async function statOwned(record, { allowReplacement = false } = {}) {
    const realRoot = await verifyRoot()
    const dir=ownDir(record)
    if(dirname(record.path)!==dir||!/^media\.[a-z0-9]+$/.test(record.path.slice(dir.length+1)))throw Error('下载记录路径不属于插件')
    let directory;try{directory=await fs.lstat(dir)}catch(e){if(e.code==='ENOENT')return null;throw e}
    if (directory.isSymbolicLink() || !directory.isDirectory() || await fs.realpath(dir) !== join(realRoot, record.id)) {
      if (allowReplacement) return null
      throw Error('下载目录发生变化')
    }
    let stat;try{stat=await fs.lstat(record.path)}catch(e){if(e.code==='ENOENT')return null;throw e}
    if (stat.isSymbolicLink() || !stat.isFile()) {
      if (allowReplacement) return null
      throw Error('下载文件不再是普通文件')
    }
    return stat
  }
  const identity=stat=>({dev:stat.dev,ino:stat.ino,size:stat.size,mtimeMs:stat.mtimeMs})
  const api={
    root, verifyRoot, withLock:mediaIo.withLock,
    /** 仅探测提示沿用本次检测结果。每个子进程都重新核对登录情况，用独立副本。 */
    withCookieSession(work){
      if(c.cookiesFile||passthrough||!sources.length||cookieSession.getStore())return work()
      return cookieSession.run({},work)
    },
    /** 仅探测时说明下载会带哪里的 Cookie：kind 为 file（副本文件）、yt-dlp（原样交给 yt-dlp 的浏览器名 value）、browser（chosen 是第一个有登录 Cookie 的浏览器，checked 是检查过的浏览器）或 none。 */
    async cookieSource(url){
      if(c.cookiesFile)return {kind:'file'}
      if(passthrough)return {kind:'yt-dlp',value:passthrough}
      if(!sources.length)return {kind:'none'}
      const detected=cookieSession.getStore()?.detected ?? await detect(url)
      return {kind:'browser',chosen:detected.chosen?.label,checked:detected.checks.map(check=>check.label)}
    },
    async initialize(){await fs.mkdir(root,{recursive:true,mode:0o700});if((await fs.lstat(root)).isSymbolicLink())throw Error('下载目录不能是符号链接');await verifyRoot()},
    async metadata(url,signal,{audio=false}={}){
      const {stdout}=await run(['--skip-download','--dump-single-json','-f',selection(audio,c.visualHeight),url],signal)
      let info;try{info=JSON.parse(stdout)}catch{throw Error('yt-dlp 返回了无效元信息')}
      const durationSec=info.duration,estimates={}
      const bestAudio=info.formats?.filter(f=>f.vcodec==='none'&&f.acodec!=='none').at(-1)
      if(bestAudio&&estimated(bestAudio,durationSec)>0)estimates.audio=estimated(bestAudio,durationSec)
      for(const height of [c.speechHeight,c.visualHeight]){
        const video=info.formats?.filter(f=>f.vcodec!=='none'&&f.height<=height).at(-1)
        const audio=info.formats?.filter(f=>f.vcodec==='none'&&f.acodec!=='none').at(-1)
        const size=(video?estimated(video,durationSec):0)+(audio&&video?.acodec==='none'?estimated(audio,durationSec):0)
        if(size>0)estimates[height]=size
      }
      return {url:info.webpage_url??url,title:String(info.title??'视频').slice(0,300),durationSec,isLive:!!info.is_live,estimatedBytes:info.filesize??info.filesize_approx,estimates}
    },
    /** 下载到插件自己的目录。audio 为 true 时只取音频流，保留原容器（哔哩哔哩是 m4a），不合并画面。 */
    async download(record,height,signal,{audio=false}={}){
      const ffmpeg=platform==='win32'?mediaIo.resolveMediaProgram(config.ffmpegPath):config.ffmpegPath
      await verifyRoot()
      const dir=ownDir(record);await fs.mkdir(dir,{recursive:false,mode:0o700})
      const format=[...(audio?[]:['--merge-output-format','mp4','--remux-video','mp4']),'-f',selection(audio,height)]
      // 按 10 MB 分块请求（带 Range）：哔哩哔哩的 Akamai 镜像（upos-hz-mirrorakam.akamaized.net）对不带 Range 的整段请求回 HTTP 403。分块后 yt-dlp 按块比较 --max-filesize，文件大小靠下载前的估算和下载后的检查。
      const {stdout}=await run(['--http-chunk-size','10M','--max-filesize',String(Math.floor(c.maxFileMB*1e6)),'--ffmpeg-location',ffmpeg,'--no-write-thumbnail','--no-write-info-json','--print','after_move:filepath',...format,'-o',join(dir,'media.%(ext)s'),record.url],signal)
      const path=stdout.trim().split('\n').at(-1)
      if(!path||dirname(path)!==dir||relative(dir,path).startsWith('..'))throw Error('yt-dlp 未返回插件目录内的媒体文件')
      const stat=await statOwned({...record,path})
      if(!stat?.size)throw Error('下载没有生成完整媒体文件')
      return {path,sizeBytes:stat.size,identity:identity(stat),height}
    },
    async sameFile(record){const stat=await statOwned(record, { allowReplacement: true });return !!stat && Object.entries(record.identity).every(([k,v])=>identity(stat)[k]===v)},
    async missing(record){return !await statOwned(record)},
    async remove(record){if(!await api.sameFile(record))throw Error('下载文件发生变化');await fs.rm(record.path,{force:true});await fs.rmdir(ownDir(record)).catch(e=>{if(e.code!=='ENOTEMPTY'&&e.code!=='ENOENT')throw e})},
    async removeIncomplete(record) {
      const realRoot = await verifyRoot()
      const dir = ownDir(record)
      let stat
      try { stat = await fs.lstat(dir) } catch (error) { if (error.code === 'ENOENT') return; throw error }
      if (stat.isSymbolicLink() || !stat.isDirectory() || await fs.realpath(dir) !== join(realRoot, record.id)) throw Error('临时下载目录发生变化')
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
  return api
}

/** yt-dlp 的 stderr 里最后一条 ERROR 的原因，去掉网址（下载地址带签名参数），最长 200 字；没有 ERROR 时为空字符串。
 * @param {string|Buffer|undefined} stderr yt-dlp 的标准错误输出。
 * @returns {string} 放进报错信息的原因。
 */
export function ytDlpError(stderr) {
  const line = String(stderr ?? '').split('\n').filter(text => text.startsWith('ERROR:')).at(-1)
  return line ? line.slice('ERROR:'.length).replace(/https?:\/\/\S+/g, '<链接>').trim().slice(0, 200) : ''
}
