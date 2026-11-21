/** 在独立子进程中执行一次文档转换，输入输出均在宿主持有的临时目录。 */
import { pathToFileURL } from 'node:url'

const [kit,mode,json,timeout]=process.argv.slice(2)
let converter
try {
  const {maxInputBytes,...req}=JSON.parse(json)
  try {
    const {createConverter}=await import(pathToFileURL(kit).href)
    converter=await createConverter({timeoutMs:Number(timeout),fontMetadataCacheDirectory:false,...(maxInputBytes?{maxInputBytes}:{})})
  } catch { throw Object.assign(Error('LibreOffice 套件或原生引擎无法加载'),{code:'unavailable'}) }
  const result=mode==='available'?true:mode==='images'?await converter.renderImages(req):await converter.convert(req)
  process.stdout.write(JSON.stringify({result}))
} catch(error) {
  process.stdout.write(JSON.stringify({error:error.code||'failed',message:String(error.message)}))
} finally { await converter?.dispose() }
