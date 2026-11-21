/** yt-dlp 的本机适配；cookie 文件复制后使用，原件只读。 */
import * as fs from 'node:fs/promises'
import { dirname, join, resolve, relative } from 'node:path'
import { homedir } from 'node:os'
import { LookError } from './look/errors.js'

/** 创建下载端口。
 * @param {object} config 完整配置。
 * @param {object} mediaIo 受控子进程、临时目录和锁。
 * @returns {object} 下载 I/O。
 */
export function createDownloadIo(config, mediaIo, { platform = process.platform } = {}) {
  const c=config.download
  const expand=p=>p.startsWith('~/')?join(homedir(),p.slice(2)):p
  const root=resolve(c.dir?expand(c.dir):join(dirname(mediaIo.root),'downloads'))
  const ownDir=record=>{if(!/^[a-zA-Z0-9-]+$/.test(record.id))throw Error('下载登记标识无效');return join(root,record.id)}
  const baseArgs=['--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-playlist','--no-warnings','--no-progress','--socket-timeout',String(c.socketTimeoutSeconds),'--retries',String(c.retries),'--fragment-retries',String(c.retries)]
  async function withCookies(work) {
    if(c.cookiesFile)return mediaIo.temp(async dir=>{const copy=join(dir,'cookies.txt');await fs.copyFile(expand(c.cookiesFile),copy);await fs.chmod(copy,0o600);return work(['--cookies',copy])})
    if(c.cookiesFromBrowser)return work(['--cookies-from-browser',c.cookiesFromBrowser])
    return work(['--no-cookies','--no-cookies-from-browser'])
  }
  async function run(args,signal) {
    try{return await withCookies(cookieArgs=>mediaIo.run(c.command,[...baseArgs,...cookieArgs,...args],{signal,timeoutMs:c.timeoutSeconds*1000,windowsTree:true}))}
    catch(error){signal?.throwIfAborted();if(error instanceof LookError)throw error;throw Error(`yt-dlp 执行失败（退出码 ${error.exitCode??'未知'}），请检查链接、Cookie 副本和站点支持情况`)}
  }
  function estimated(format,duration){return format.filesize??format.filesize_approx??(Number.isFinite(format.tbr)?format.tbr*duration*125:0)}
  async function statOwned(record, { allowReplacement = false } = {}) {
    const dir=ownDir(record)
    if(dirname(record.path)!==dir||!/^media\.[a-z0-9]+$/.test(record.path.slice(dir.length+1)))throw Error('下载登记路径不属于插件')
    let directory;try{directory=await fs.lstat(dir)}catch(e){if(e.code==='ENOENT')return null;throw e}
    if (directory.isSymbolicLink() || !directory.isDirectory() || await fs.realpath(dir) !== dir) {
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
    root, withLock:mediaIo.withLock,
    async initialize(){await fs.mkdir(root,{recursive:true,mode:0o700});if((await fs.lstat(root)).isSymbolicLink())throw Error('下载目录不能是符号链接')},
    async metadata(url,signal){
      const {stdout}=await run(['--skip-download','--dump-single-json','-f',`bestvideo[height<=${c.visualHeight}]+bestaudio/best[height<=${c.visualHeight}]`,url],signal)
      let info;try{info=JSON.parse(stdout)}catch{throw Error('yt-dlp 返回了无效元信息')}
      const durationSec=info.duration,estimates={}
      for(const height of [c.speechHeight,c.visualHeight]){
        const video=info.formats?.filter(f=>f.vcodec!=='none'&&f.height<=height).at(-1)
        const audio=info.formats?.filter(f=>f.vcodec==='none'&&f.acodec!=='none').at(-1)
        const size=(video?estimated(video,durationSec):0)+(audio&&video?.acodec==='none'?estimated(audio,durationSec):0)
        if(size>0)estimates[height]=size
      }
      return {url:info.webpage_url??url,title:String(info.title??'视频').slice(0,300),durationSec,isLive:!!info.is_live,estimatedBytes:info.filesize??info.filesize_approx,estimates}
    },
    async download(record,height,signal){
      const ffmpeg=platform==='win32'?mediaIo.resolveMediaProgram(config.ffmpegPath):config.ffmpegPath
      const dir=ownDir(record);await fs.mkdir(dir,{recursive:false,mode:0o700})
      const {stdout}=await run(['--max-filesize',String(Math.floor(c.maxFileMB*1e6)),'--ffmpeg-location',ffmpeg,'--merge-output-format','mp4','--remux-video','mp4','--no-write-thumbnail','--no-write-info-json','--print','after_move:filepath','-f',`bestvideo[height<=${height}]+bestaudio/best[height<=${height}]`,'-o',join(dir,'media.%(ext)s'),record.url],signal)
      const path=stdout.trim().split('\n').at(-1)
      if(!path||dirname(path)!==dir||relative(dir,path).startsWith('..'))throw Error('yt-dlp 未返回插件目录内的媒体文件')
      const stat=await statOwned({...record,path})
      if(!stat?.size)throw Error('下载没有生成完整媒体文件')
      return {path,sizeBytes:stat.size,identity:identity(stat),height}
    },
    async sameFile(record){const stat=await statOwned(record, { allowReplacement: true });return !!stat && Object.entries(record.identity).every(([k,v])=>identity(stat)[k]===v)},
    async missing(record){return !await statOwned(record)},
    async remove(record){if(!await api.sameFile(record))throw Error('下载文件发生变化');await fs.rm(record.path,{force:true});await fs.rmdir(ownDir(record)).catch(e=>{if(e.code!=='ENOTEMPTY'&&e.code!=='ENOENT')throw e})},
    async removeIncomplete(record){const dir=ownDir(record);let stat;try{stat=await fs.lstat(dir)}catch(e){if(e.code==='ENOENT')return;throw e}if(stat.isSymbolicLink()||!stat.isDirectory()||await fs.realpath(dir)!==dir)throw Error('临时下载目录发生变化');await fs.rm(dir,{recursive:true,force:true})},
  }
  return api
}
