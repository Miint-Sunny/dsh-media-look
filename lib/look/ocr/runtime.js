/** 用相同的页面缓存和费用回执串起 Paddle、可选本机版面引擎与用户选定的云端提供方。 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cacheKey } from '../../cache.js'
import { formatRegion } from '../anchor.js'
import { platformError } from '../capabilities.js'
import { routeOcr } from '../router.js'
import { createCloudOcr } from './cloud.js'
import { createLocalOcr } from './local.js'
import { createLayoutCandidate } from './layout.js'

function layoutProvider(settings, makeLayout, injected, idleSeconds, platform) {
  let queue=Promise.resolve(),worker,timer,generation=0,closed=false
  function enqueue(work){const job=queue.then(work);queue=job.catch(()=>{});return job}
  async function retire(){const previous=worker;worker=undefined;await previous?.close?.()}
  return {
    async available(){
      if(platform!=='darwin') return {ok:false,reason:platformError(platform,'layout').message}
      if(!settings?.enabled) return {ok:false,reason:'本机版面解析未启用'}
      if(injected) return await injected.available?.()??{ok:true}
      try {
        await access(settings.python,constants.X_OK)
        await access(join(settings.modelsDir,'config.json'),constants.R_OK)
        return {ok:true}
      } catch {return {ok:false,reason:'本机缺少版面解析程序或模型'}}
    },
    recognize(image,options){
      const token=++generation;clearTimeout(timer)
      return enqueue(async()=>{
        if(closed) throw Error('版面解析已关闭')
        if(platform!=='darwin') throw platformError(platform,'layout')
        options.signal.throwIfAborted()
        worker??=injected??makeLayout(settings)
        try {return await worker.recognize(image,options)}
        catch(error){await retire();throw error}
        finally {
          if(!closed && token===generation && worker) {
            timer=setTimeout(()=>{void enqueue(async()=>{if(token===generation) await retire()})},idleSeconds*1000)
            timer.unref()
          }
        }
      })
    },
    close(){closed=true;++generation;clearTimeout(timer);return enqueue(retire)},
  }
}
function content(raw,engine,model) {
  const blocks=(raw.blocks??[]).map(({anchor,id,figureAnchor,...block})=>block)
  const lines=raw.lines??blocks.map(block=>({text:block.text||block.latex||block.markdown||'',...(block.box?{box:block.box}:{})})).filter(line=>line.text)
  if(!lines.length&&!blocks.length&&raw.text?.trim()) lines.push({text:raw.text})
  return {engine,model,width:raw.width,height:raw.height,lines,blocks,...(raw.truncated?{truncated:true}:{}),...(typeof raw.text==='string'?{text:raw.text}:{})}
}
function present(record,width,height,page,firstFigure) {
  const sx=width/record.width,sy=height/record.height
  const mapped=item=>item.box?{...item,box:item.box.map((n,i)=>n*(i%2?sy:sx))}:{...item}
  let n=firstFigure
  const blocks=record.blocks.map(b=>{
    const v=mapped(b)
    if(v.area){const [x,y,w,h]=v.area;v.anchor='p'+page+formatRegion({x,y,w,h})}
    if(v.type==='figure') v.id='img'+n++
    return v
  })
  return {...record,width,height,blocks,lines:record.lines.map(mapped)}
}
const receipt=(provider,cost,destination,reason)=>({provider,destination,estimatedYuan:cost.estimatedYuan,pages:1,reason})
const costNote=r=>`本次向 ${r.provider==='openai'?'OpenAI':'Gemini'}（${r.destination}）提交 1 页，估算 ${r.estimatedYuan} 元。原因：${r.reason}。`

/** readPage 返回上层原图坐标及本次请求回执，命中识别缓存时带 reused；kind 为 layout 时 cloud 为 true 表示只用云端模型（会话传了 assist="cloud"）。close 取消在途工作并等待本机进程退出。 */
export function createOcrRuntime({config,cloud,cache,io,sharp,environment,speed,local,layout,gemini,openai,makeLocal=createLocalOcr,makeLayout=createLayoutCandidate,resolveBaseURL,platform=process.platform}) {
  const ocr=config.ocr,lifetime=new AbortController(),jobs=new Set()
  async function measure(row,signal) {
    try {await speed?.record({...row,units:1},signal)} catch {signal?.throwIfAborted()}
  }
  const paddle=local??makeLocal({config,platform,recordSpeed:row=>measure(row,lifetime.signal)})
  const layoutSettings=ocr.layout
  // 本机版面结果只跟模型和生成参数有关：开关、运行位置、超时都不改读出的内容，不进缓存键。
  const {enabled:_enabled,runLocation:_runLocation,timeoutSeconds:_timeoutSeconds,...layoutSpec}=layoutSettings
  const parser=layoutProvider(layoutSettings,makeLayout,layout,ocr.local.idleSeconds,platform)
  const selected=ocr.cloud.provider,label=selected==='openai'?'OpenAI':'Gemini'
  const remote=(selected==='openai'?openai:gemini)??(cloud?createCloudOcr({config,client:cloud,sharp}):undefined)
  const layoutModel=layoutSettings?.modelsDir??'LightOnOCR-3-0.8B'
  let closing
  async function cloudTarget() {
    const fallback={model:ocr.cloud[selected].model,baseURL:ocr.cloud[selected].baseURL}
    if(typeof remote?.resolveTarget!=='function') return fallback
    try {
      const target=await remote.resolveTarget()
      return target?.model&&target?.baseURL?target:fallback
    } catch {return {model:null,baseURL:null}}
  }
  async function read(image,{kind='lines',cloud:cloudOnly=false,lang='auto',page=1,pages=1,remainingPages,firstFigure=1,progress,signal,expectedTarget}={}) {
    const active=signal?AbortSignal.any([signal,lifetime.signal]):lifetime.signal
    active.throwIfAborted()
    if(!['lines','layout'].includes(kind)) throw Error('未知页面识别类别')
    lang=(lang||'auto').toLowerCase().split(/[-_]/)[0]
    const pipeline=sharp(image,{limitInputPixels:config.look.image.maxInputPixels}).autoOrient().flatten({background:'white'}).removeAlpha()
    const metadata=await pipeline.metadata(),{width,height}=metadata.autoOrient??metadata
    const ratio=Math.min(1,Math.sqrt(ocr.maxInputPixels/(width*height)))
    if(ratio<1) pipeline.resize(Math.max(1,Math.floor(width*ratio)),Math.max(1,Math.floor(height*ratio)),{fit:'inside'})
    const bytes=await pipeline.png().toBuffer()
    active.throwIfAborted()
    const hash=createHash('sha256').update(bytes).digest('hex')
    const key=cacheKey(hash,'page-recognition-lock',{lang})
    const target=expectedTarget??await cloudTarget()
    const keys={
      lines:cacheKey(hash,'paddle-lines-v1',{lang,engine:ocr.local.engine,model:ocr.local.model,modelsDir:ocr.local.modelsDir,retry:ocr.local.retryModel,minScore:ocr.minScore,lowScoreRatio:ocr.lowScoreRatio}),
      layout:cacheKey(hash,'local-layout-v1',{lang,settings:layoutSpec}),
      [selected]:cacheKey(hash,selected+'-layout-v1',{lang,model:target.model,endpoint:target.baseURL}),
    }
    return io.withLock(key,active,async lockSignal=>{
      const scoped=lockSignal??active
      scoped.throwIfAborted()
      const notes=[],receipts=[]
      function result(record,extra={}){
        const value=record?present(record,width,height,page,firstFigure):{width,height,lines:[],blocks:[]}
        if(value.truncated) notes.push('版面解析达到输出上限，本页可能只解析了一部分。')
        const told=new Set(receipts.map(r=>r.reason))
        return {...value,kind,complete:!!record && !record.truncated,notes:[...notes.filter(line=>!told.has(line)),...receipts.map(costNote)],receipts,...extra}
      }
      let route
      if(kind==='layout') route=await routeOcr({config,environment,kind,cloud:cloudOnly,resolveBaseURL,platform})
      const slots=kind==='layout'?route.order.map(step=>step==='local'?'layout':step):['lines',selected,'layout']
      let saved
      for(const slot of slots){saved=await cache.get(keys[slot]);if(saved) break}
      if(saved) {notes.push('复用本页已识别的内容。');return result(saved,{reused:true})}
      const provider=kind==='layout'?parser:paddle
      const options={lang,signal:scoped,page,firstFigure}
      const availability=route && !route.order.includes('local') ? undefined : await provider.available(options)
      const engine=kind==='layout'?'LightOnOCR':ocr.local.engine,model=kind==='layout'?layoutModel:ocr.local.model
      const remaining=Math.max(1,remainingPages??(pages-page+1))
      const estimate=route?undefined:await speed?.estimate(engine,model,remaining)
      if(estimate?.notes) notes.push(...estimate.notes)
      route??=await routeOcr({config,environment,pages:remaining,kind,localAvailable:availability?.ok,estimatedSeconds:estimate?.seconds,resolveBaseURL,platform})
      notes.push(route.reason)
      return io.temp(async dir=>{
        const path=join(dir,'page.png');await writeFile(path,bytes,{mode:0o600})
        async function attempt(slot,impl,check,reason=route.reason) {
          scoped.throwIfAborted()
          if(!check.ok){if(check.reason&&!notes.includes(check.reason)) notes.push(check.reason);return}
          progress?.({stage:'ocr',page,total:pages,engine:slot===selected?selected:slot==='layout'?'LightOnOCR':ocr.local.engine})
          let raw
          try {
            raw=await impl.recognize(path,{...options,reason,...(slot===selected?{expectedTarget:target}:{})})
          } catch(error){
            if(slot===selected && error.estimatedCost) receipts.push(receipt(selected,error.estimatedCost,error.destination,reason))
            if(scoped.aborted) throw Object.assign(scoped.reason,{receipts})
            notes.push((slot===selected?label:'本机识别')+'未完成：'+error.message)
            return
          }
          if(slot===selected && raw.cost) receipts.push(receipt(selected,raw.cost,raw.destination,reason))
          if(scoped.aborted) throw Object.assign(scoped.reason,{receipts})
          if(slot==='layout') await measure({engine:'LightOnOCR',model:layoutModel,ms:raw.ms},scoped)
          if(slot!==selected && raw.notes) notes.push(...raw.notes)
          const record=content(raw,raw.engine??(slot==='layout'?'LightOnOCR':ocr.local.engine),raw.model??(slot==='layout'?layoutModel:ocr.local.model))
          try {await cache.put(keys[slot],record)}
          catch {scoped.throwIfAborted();notes.push('本次识别结果未能写入缓存，下次可能需要重新识别。')}
          return record
        }
        for(const [i,step] of route.order.entries()){
          scoped.throwIfAborted()
          const why=i && step===selected?(kind==='layout'?'本机版面解析未完成，改用云端':'本机识别未完成，改用云端'):route.reason
          const record=step==='local'?await attempt(kind,provider,availability):remote?await attempt(selected,remote,await remote.available(),why):undefined
          if(record) return result(record)
        }
        notes.push(kind==='layout'?'本页未能解析公式和插图，可以查看页面图，或联网后重试。':'本页没有可用的识别结果，可以查看页面图。')
        if(kind==='layout'){
          const line=await cache.get(keys.lines)??await attempt('lines',paddle,await paddle.available(options))
          if(line) return result(line,{pageImage:image,kind:'lines',complete:false,linesComplete:true})
        }
        return result(undefined,{pageImage:image})
      })
    })
  }
  return {
    layoutModel:platform==='darwin' && layoutSettings?.enabled?layoutModel:null,
    cloudTarget,
    /** 配置页显示的本机引擎状态：PaddleOCR 行识别和 LightOnOCR-3 版面解析各自能不能用。 */
    async status(){return {paddle:await paddle.available(),layout:await parser.available()}},
    readPage(image,options){
      const job=read(image,options);jobs.add(job);job.then(()=>jobs.delete(job),()=>jobs.delete(job));return job
    },
    close(){
      if(!closing){lifetime.abort(Error('文字识别已关闭'));closing=(async()=>{await Promise.allSettled([...jobs]);await Promise.all([paddle.close(),parser.close()])})()}
      return closing
    },
  }
}
