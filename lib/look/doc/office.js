/** Office 子进程和 iWork 私有副本的生命周期。转换结果移入 tmpDir 并保留到 close。Windows 未确认进程树退出时保留独立的转换暂存目录。 */
import { randomUUID } from 'node:crypto'
import { access,chmod,copyFile,lstat,mkdtemp,mkdir,realpath,rename,rm } from 'node:fs/promises'
import { homedir,tmpdir } from 'node:os'
import { basename,dirname,extname,isAbsolute,join,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runProcess } from '../../process.js'
import { windowsDocumentEnv } from '../../windows.js'
import { verifyZip } from './zip.js'
import { checkOfficeProtection, passwordRequired } from './protection.js'
import { platformError } from '../capabilities.js'
import { createWindowsLookScratch } from '../temp.js'
import { LookError } from '../errors.js'

const worker=fileURLToPath(new URL('./office-worker.mjs',import.meta.url))
const appleScript=fileURLToPath(new URL('./iwork.jxa.js',import.meta.url))
const appFormats={Pages:['.pages','docx','Microsoft Word'],Numbers:['.numbers','xlsx','Microsoft Excel'],Keynote:['.key','pdf','PDF']}
/** Apple Creator Studio 与 iWork 14 的名称相同，AppleEvents 用独立的 bundle ID 指定目标。 */
export const IWORK_BUNDLE_IDS = Object.freeze({ Pages: 'com.apple.Pages', Keynote: 'com.apple.Keynote', Numbers: 'com.apple.Numbers' })
const appTurns=new Map()
const converterPolicy=`(version 1)
(allow default)
(deny network*)
(deny lsopen)
(deny appleevent-send)
(deny file-read-data file-write* (subpath (param "USER_HOME")) (subpath "/Users") (subpath "/Volumes")
  (subpath "/Network") (subpath "/private/var/folders") (subpath "/private/tmp"))
(allow file-read-data (literal (param "NODE")) (literal (param "WORKER")) (literal (param "KIT"))
  (subpath (param "DEPENDENCIES")))
(allow file-read-data file-write* (subpath (param "STAGE")))`
async function sandboxArgs(kit,dir) {
  const entry=await realpath(kit), modulesDir=dirname(dirname(dirname(dirname(entry))))
  // 套件的原生引擎和字体解析依赖从同一 node_modules 加载；单文件适配器只能读入口。
  const dependencies=basename(modulesDir)==='node_modules' ? modulesDir : entry
  return ['-p',converterPolicy,'-D','USER_HOME='+homedir(),'-D','NODE='+await realpath(process.execPath),'-D','WORKER='+await realpath(worker),
    '-D','KIT='+entry,'-D','DEPENDENCIES='+dependencies,'-D','STAGE='+await realpath(dir)]
}
const unavailable=(message='LibreOffice 套件不可用')=>new LookError('unavailable',message)
/** 转换进程失败时给调用方的原因：超时、输出超限和进程出错分开写，都按「不可用」处理，调用方可以退回只提取文字。
 * @param {Error} error runProcess 的失败。
 * @param {number} timeoutSeconds doc.office.timeoutSeconds。
 * @returns {LookError} code 为 unavailable 的错误。
 */
export function conversionFailure(error,timeoutSeconds) {
  if(error.treeStopFailed) return Object.assign(unavailable('LibreOffice 转换已中断，Windows 未确认子进程全部退出。'),{treeStopFailed:true})
  if(error.interruption==='timeout') return unavailable(`LibreOffice 转换超时（${timeoutSeconds} 秒）`)
  if(error.interruption==='output_limit') return unavailable('LibreOffice 转换输出超过上限（配置项 process.maxOutputMB）')
  return unavailable('LibreOffice 转换进程出错')
}
const untrusted=()=>new LookError('unsupported','转换器的输出不是其输出目录中的普通文件，已丢弃')
/** 转换器在沙盒里写的文件可能被换成软链接或硬链接。确认是 stage 里只有一个名字的普通文件，再挪到 hostDir（沙盒写不到），之后只读挪过去的那份。 */
async function adopt(path,stage,hostDir) {
  if(typeof path!=='string'||!isAbsolute(path)) throw untrusted()
  const root=await realpath(stage), parent=await realpath(dirname(path))
  if(parent!==root && !parent.startsWith(root+sep)) throw untrusted()
  const before=await lstat(path)
  if(!before.isFile()||before.nlink!==1) throw untrusted()
  const target=join(hostDir,'office-'+randomUUID()+extname(path))
  await rename(path,target)
  const after=await lstat(target)
  if(!after.isFile()||after.nlink!==1||after.ino!==before.ino||after.dev!==before.dev) {await rm(target,{force:true});throw untrusted()}
  return target
}
const denyPermission=()=>Object.assign(new LookError('needs_permission','请在「系统设置 → 隐私与安全性 → 自动化」中允许控制对应的 iWork App'),{permission:'automation'})
const source=file=>typeof file==='string'?file:file.realPath||file.path

async function privateCopy(file,tmpDir,{platform,windowsTempRoot}={}) {
  await mkdir(tmpDir,{recursive:true,mode:0o700})
  const dir=await (platform==='win32'?createWindowsLookScratch(windowsTempRoot):mkdtemp(join(tmpDir,'office-')))
  if(!file) return {dir}
  const input=join(dir,'input'+extname(source(file)).toLowerCase())
  try {await copyFile(source(file),input);await chmod(input,0o600);return {dir,input}}
  catch(error){await rm(dir,{recursive:true,force:true});throw error}
}
function processOptions(config,signal,dir,timeoutMs,timeoutSetting) {
  return {signal,cwd:dir,timeoutMs,timeoutSetting,killGraceMs:config.process.killGraceMs,maxBytes:config.process.maxOutputMB*1e6,
    env:{PATH:'/usr/bin:/bin:/usr/sbin',LANG:'en_US.UTF-8',HOME:dir,TMPDIR:dir,ELECTRON_RUN_AS_NODE:'1'}}
}
/** 在与套件相同的网络和文件限制下读取 RTF 或旧 Office 的纯文字。 */
export async function readOfficeText(file,{config,run=runProcess,signal,tmpDir=tmpdir(),platform=process.platform}) {
  signal?.throwIfAborted()
  if(platform!=='darwin') throw platformError(platform,'rtf')
  const {dir,input}=await privateCopy(file,tmpDir)
  try {
    await checkOfficeProtection(input,{run,limits:config.doc,signal})
    const binary='/usr/bin/textutil', options=processOptions(config,signal,dir,config.process.timeoutSeconds*1000)
    const {stdout}=await run('/usr/bin/sandbox-exec',[...await sandboxArgs(binary,dir),binary,'-convert','txt','-stdout','-encoding','UTF-8','-noload','-nostore','--',input],{...options,encoding:'buffer'})
    return stdout
  } catch (error) {
    if (error.interruption==='output_limit') throw new LookError('too_large','textutil 输出超过 process.maxOutputMB（'+config.process.maxOutputMB+' MB）。请分段保存文档后重试。')
    throw error
  } finally {await rm(dir,{recursive:true,force:true})}
}

/** 创建一次操作范围内共用的转换器，调用方在用完文件后 await close()。 */
export function createOffice({config,run=runProcess,tmpDir=tmpdir(),platform=process.platform,env=process.env,windowsTempRoot}) {
  const office=config.doc.office, tasks=new Set(), outputs=new Set(), lifetime=new AbortController()
  const keep=async(path,stage)=>{const target=await adopt(path,stage,tmpDir);outputs.add(target);return target}
  const timeoutMs=office.timeoutSeconds*1000
  function staged(file,signal,action) {
    const active=signal?AbortSignal.any([signal,lifetime.signal]):lifetime.signal
    const task=(async()=>{
      active.throwIfAborted()
      const {dir,input}=await privateCopy(file,tmpDir,{platform,windowsTempRoot})
      let treeStopFailed=false
      try {
        if(input) await checkOfficeProtection(input,{run,limits:config.doc,signal:active})
        if(input && ['.docx','.pptx','.xlsx','.odt','.odp','.ods'].includes(extname(input))) {
          await verifyZip(input,{limits:config.doc,signal:active,timeoutMs})
        }
        const result=await action(dir,input,active)
        active.throwIfAborted()
        return result
      } catch(error) {
        treeStopFailed=error.treeStopFailed===true
        throw error
      } finally {
        if(!treeStopFailed) await rm(dir,{recursive:true,force:true})
      }
    })()
    tasks.add(task);task.then(()=>tasks.delete(task),()=>tasks.delete(task))
    return task
  }
  const opts=(signal,dir)=>processOptions(config,signal,dir,timeoutMs,'doc.office.timeoutSeconds')
  async function available() {
    // 探测失败（缺套件、加载出错、超时）都当作不可用，文档文字照常返回。
    try { return await staged(null,undefined,(dir,input,active)=>invoke('available',{},active,dir)) }
    catch {return false}
  }
  async function invoke(mode,req,active,dir) {
    if(platform==='win32' && config.offlineOnly) throw unavailable('已开启「仅本地处理」。Windows 的 LibreOffice 转换无法隔离网络，请提供可直接读取的 Office 文档。')
    if(platform!=='darwin' && platform!=='win32') throw unavailable()
    try {await access(office.kit)} catch {
      if(platform==='win32') throw unavailable('LibreOffice 套件未安装。请使用带 LibreOffice 的 DeepSeek Harness，或将 doc.office.kit 设为已安装套件的入口路径。')
      throw unavailable()
    }
    let response
    try {
      const args=[worker,office.kit,mode,JSON.stringify(req),String(timeoutMs)]
      let result
      if(platform==='win32') {
        result=await run(process.execPath,args,{...opts(active,dir),windowsTree:true,env:windowsDocumentEnv(dir,env)})
      } else result=await run('/usr/bin/sandbox-exec',[...await sandboxArgs(office.kit,dir),process.execPath,...args],opts(active,dir))
      response=JSON.parse(result.stdout)
    } catch(error) {
      if(!error.treeStopFailed) active?.throwIfAborted()
      throw conversionFailure(error,office.timeoutSeconds)
    }
    if(response.error==='unavailable') throw unavailable()
    if(response.error) {
      // Kit 的原生瓦片像素检查会抛出没有错误码的 Error。
      const tileLimit=platform==='win32' && mode==='images' && response.message==='Tile exceeds the 16 megapixel allocation limit.'
      throw new LookError(response.error==='output-too-large'||tileLimit?'too_large':'unsupported','Office 文档转换失败：'+response.message)
    }
    return response.result
  }
  async function appAction(mode,app,input,output,option,active,dir,notes) {
    try {
      const options=opts(active,dir), openSeconds=Math.min(10,office.timeoutSeconds)
      if(mode==='cleanup') { options.timeoutMs=Math.min(5000,timeoutMs); options.timeoutSetting=null }
      const {stdout}=await run('/usr/bin/osascript',['-l','JavaScript',appleScript,mode,IWORK_BUNDLE_IDS[app],input,output,option,notes?'notes':'',String(openSeconds)],options)
      return JSON.parse(stdout)
    } catch(error) {
      active?.throwIfAborted()
      const detail=error.stderr||error.message
      if(/-174[34]\b/.test(detail)) throw denyPermission()
      if(/-1713\b|-1712\b/.test(detail)) throw new LookError('unsupported','iWork 无法在无交互模式下打开文档，可能需要密码或其他确认。请提供可直接打开的副本。')
      throw new LookError('unavailable',mode==='cleanup'?'iWork 未能确认临时文档已关闭。':'iWork 无法完成文档导出，请提供可直接打开的副本。')
    }
  }
  return {
    available,
    convert(file,toExt,{signal}={}) {
      if(!['pdf','docx','pptx','xlsx','txt','csv'].includes(toExt)) throw new LookError('unsupported','不支持该 Office 导出格式')
      return staged(file,signal,async(dir,inputPath,active)=>{
        const outputPath=join(dir,'output.'+toExt)
        await invoke('convert',{inputPath,outputPath},active,dir)
        return keep(outputPath,dir)
      })
    },
    renderImages(file,{pages,sheet,range,maxPixels,maxDimension,maxInputBytes,dpi=config.doc.renderDpi,signal}={}) {
      return staged(file,signal,async(dir,inputPath,active)=>{
        const outputDir=join(dir,'images')
        const manifest=await invoke('images',{inputPath,outputDir,pages,sheet,range,maxPixels,maxDimension,maxInputBytes,dpi,maxPages:Math.min(config.doc.maxPages,10000)},active,dir)
        const images=[]
        for(const image of Array.isArray(manifest?.images)?manifest.images:[]) images.push({...image,path:await keep(image?.path,outputDir)})
        return {...manifest,images}
      })
    },
    exportWithApp(app,file,format,{signal,notes}={}) {
      if(platform!=='darwin') throw platformError(platform,'iWork')
      const spec=Object.hasOwn(appFormats,app)?appFormats[app]:undefined
      if(!spec||extname(source(file)).toLowerCase()!==spec[0]||format!==spec[1]) throw new LookError('unsupported','iWork 只能导出对应 App 的文档')
      if(!office.automation) throw new LookError('needs_permission','iWork 自动化已关闭。请把 config.json 中的 doc.office.automation 设为 true，或在原应用中导出为 PDF 后重新查看。')
      const previous=appTurns.get(app)??Promise.resolve()
      const operation=staged(file,signal,async(dir,input,active)=>{
        await previous
        active.throwIfAborted()
        const output=join(dir,'output.'+format)
        const {running}=await appAction('status',app,input,output,'',active,dir)
        let failed=false
        try {
          const result=await appAction('export',app,input,output,spec[2],active,dir,notes&&app==='Keynote')
          if(result.encrypted) throw passwordRequired('iWork')
          if(notes && Array.isArray(result.notes)) notes.push(...result.notes)
          return await keep(output,dir)
        } catch(error) {failed=true;throw error}
        finally {
          try {await appAction('cleanup',app,input,output,running?'keep':'quit',undefined,dir)}
          catch(error) {if(!failed) throw error} // 打开、授权或取消的错误优先。
        }
      })
      const turn=operation.catch(()=>{})
      appTurns.set(app,turn)
      turn.then(()=>{if(appTurns.get(app)===turn) appTurns.delete(app)})
      return operation
    },
    async close() {
      lifetime.abort();await Promise.allSettled([...tasks])
      await Promise.all([...outputs].map(path=>rm(path,{force:true})));outputs.clear()
    },
  }
}
