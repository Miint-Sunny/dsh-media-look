/** 用相同的页面缓存和费用回执串起 Paddle 文字行识别、本机版面引擎链（ocr.layout.engines：PaddleOCR-VL、LightOnOCR-3）与用户选定的云端提供方。 */
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { cacheKey } from '../../cache.js'
import { formatRegion } from '../anchor.js'
import { hostCapabilities, platformError } from '../capabilities.js'
import { routeOcr } from '../router.js'
import { createCloudOcr } from './cloud.js'
import { createLocalOcr } from './local.js'
import { createLayoutCandidate } from './layout.js'
import { createPaddleVl } from './paddle-vl-engine.js'

/** 一个本机版面引擎的进程：请求排队，一次一页；出错时关闭，空闲 idleSeconds 秒后关闭，下一页用 make() 重新建一个。
 * release 在解析过页、且没有排队的页时立刻关闭进程，另一个引擎启动前调用，两个引擎不同时常驻。 */
function layoutEngine(make,idleSeconds) {
  let queue=Promise.resolve(),engine,used=false,timer,generation=0,waiting=0,closed=false
  function enqueue(work){const job=queue.then(work);queue=job.catch(()=>{});return job}
  async function retire(){const previous=engine;engine=undefined;used=false;await previous?.close()}
  return {
    /** 不起进程；没有现成的引擎时建一个，只查文件。 */
    available(){return (engine??=make()).available()},
    recognize(image,options){
      const {signal}=options
      signal.throwIfAborted()
      const token=++generation;clearTimeout(timer);waiting++
      const cancelled=Promise.withResolvers()
      const abort=()=>cancelled.reject(signal.reason)
      signal.addEventListener('abort',abort,{once:true})
      const job=enqueue(async()=>{
        signal.removeEventListener('abort',abort)
        try {
          if(closed) throw Error('版面解析已关闭')
          options.signal.throwIfAborted()
          engine??=make();used=true
          try {return await engine.recognize(image,options)}
          catch(error){await retire();throw error}
        } finally {
          waiting--
          if(!closed && !waiting && engine) {
            timer=setTimeout(()=>{void enqueue(async()=>{if(token===generation) await retire()})},idleSeconds*1000)
            timer.unref()
          }
        }
      })
      // 排队时取消立即返回，队列仍执行 finally；已开始的页由引擎处理取消。
      return Promise.race([job,cancelled.promise])
    },
    release(){if(waiting || !used) return;++generation;clearTimeout(timer);return enqueue(retire)},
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
const costNote=r=>`本次向 ${r.provider==='openai'?'OpenAI':'Gemini'}（${r.destination}）提交 1 页，估算费用 ${r.estimatedYuan} 元。原因：${r.reason}。`
const sentence=text=>/[。！？]$/.test(text)?text:text+'。'

/** readPage 返回上层原图坐标及本次请求回执，命中识别缓存时带 reused；kind 为 layout 时 cloud 为 true 表示只用云端模型（会话传了 assist="cloud"）。
 * 版面解析的「本机」一步按 ocr.layout.engines 的顺序换引擎：前一个未安装或未完成就用下一个，原因写进 notes；都不行时按路由用云端，或退回文字行和页面图。
 * PaddleOCR-VL 截断的结果不写缓存。tmpDir 是本次加载独占的工作目录，logger.warn 收文字行识别和两个本机版面引擎的报错原文、进程输出的末尾（只进插件日志）。
 * close 取消在途工作并等待本机进程退出。 */
export function createOcrRuntime({config,cloud,cache,io,sharp,loadSharp=async()=>sharp,environment,speed,local,gemini,openai,tmpDir,logger,makeLocal=createLocalOcr,makeLightOn=createLayoutCandidate,makePaddleVl=createPaddleVl,resolveBaseURL,platform=process.platform,arch=process.arch}) {
  const ocr=config.ocr,lifetime=new AbortController(),jobs=new Set()
  async function measure(row,signal) {
    try {await speed?.record({...row,units:1},signal)} catch {signal?.throwIfAborted()}
  }
  const paddle=local??makeLocal({config,platform,logger,recordSpeed:row=>measure(row,lifetime.signal)})
  const layoutSettings=ocr.layout,order=layoutSettings.engines
  const supported=hostCapabilities(platform,arch).localLayout
  // 两个引擎共用的前提：平台支持、ocr.layout.enabled 开着。不满足时返回原因。
  const gate=()=>!supported?platformError(platform,'layout',arch).message:!layoutSettings.enabled?'本机版面解析未启用':undefined
  const layouts={
    'paddle-vl':layoutEngine(()=>makePaddleVl({settings:layoutSettings['paddle-vl'],killGraceMs:config.process.killGraceMs,tmpDir,logger}),layoutSettings.idleSeconds),
    lighton:layoutEngine(()=>makeLightOn({...layoutSettings.lighton,logger}),layoutSettings.idleSeconds),
  }
  async function layoutAvailable(id) {
    const blocked=gate()
    return blocked?{ok:false,reason:blocked}:await layouts[id].available()
  }
  // LightOnOCR-3 读出的内容只跟模型和生成参数有关，超时不进缓存键。
  const {timeoutSeconds:_timeoutSeconds,...lightOnSpec}=layoutSettings.lighton
  // PaddleOCR-VL 的结果随两个环境、两个模型、同时解码的块数、图表开关、缩放边长和每块的输出上限变化；超时和重新解析的次数不影响它。
  const {python,serverPython,modelDir,layoutModelDir,maxConcurrentBlocks,chart,maxEdge,maxBlockTokens}=layoutSettings['paddle-vl']
  const paddleVlSpec={python,serverPython,modelDir,layoutModelDir,maxConcurrentBlocks,chart,maxEdge,maxBlockTokens}
  const selected=ocr.cloud.provider,label=selected==='openai'?'OpenAI':'Gemini'
  const remote=(selected==='openai'?openai:gemini)??(cloud?createCloudOcr({config,client:cloud,sharp,loadSharp}):undefined)
  /** 每个识别来源：结果和速度记录里的引擎名与模型名（模型名不带路径）、未完成时说明的前缀；本机版面引擎另有说明里的名字（label）、是否记速度（layout）和是否写缓存（keep）。 */
  const sources={
    lines:{name:ocr.local.engine,model:ocr.local.model,impl:paddle,failed:'本机识别未完成：'},
    [selected]:{name:selected,impl:remote,failed:label+' 未完成：'},
    'paddle-vl':{name:'PaddleOCR-VL',label:'PaddleOCR-VL',impl:layouts['paddle-vl'],layout:true,keep:raw=>!raw.truncated},
    lighton:{name:'LightOnOCR',model:basename(layoutSettings.lighton.modelsDir),label:'LightOnOCR-3',impl:layouts.lighton,layout:true},
  }
  let closing
  async function cloudTarget() {
    const fallback={model:ocr.cloud[selected].model,baseURL:ocr.cloud[selected].baseURL}
    if(typeof remote?.resolveTarget!=='function') return fallback
    try {
      const target=await remote.resolveTarget()
      return target?.model&&target?.baseURL?target:fallback
    } catch {return {model:null,baseURL:null}}
  }
  async function read(image,{kind='lines',cloud:cloudOnly=false,screenshot=false,lang='auto',page=1,pages=1,remainingPages,firstFigure=1,progress,signal,expectedTarget}={}) {
    const active=signal?AbortSignal.any([signal,lifetime.signal]):lifetime.signal
    active.throwIfAborted()
    if(!['lines','layout'].includes(kind)) throw Error('未知页面识别类别')
    lang=(lang||'auto').toLowerCase().split(/[-_]/)[0]
    const sharp=await loadSharp()
    const pipeline=sharp(image,{limitInputPixels:config.look.image.maxInputPixels}).autoOrient().flatten({background:'white'}).removeAlpha()
    const metadata=await pipeline.metadata(),{width,height}=metadata.autoOrient??metadata
    const ratio=Math.min(1,Math.sqrt(ocr.maxInputPixels/(width*height)))
    const outWidth=ratio<1?Math.max(1,Math.floor(width*ratio)):width
    const outHeight=ratio<1?Math.max(1,Math.floor(height*ratio)):height
    if(ratio<1) pipeline.resize(outWidth,outHeight,{fit:'inside'})
    const bytes=await pipeline.png().toBuffer()
    const preparedImage=Buffer.isBuffer(bytes)?{bytes,width:outWidth,height:outHeight}:undefined
    active.throwIfAborted()
    const hash=createHash('sha256').update(bytes).digest('hex')
    const key=cacheKey(hash,'page-recognition-lock',{lang})
    const target=expectedTarget??await cloudTarget()
    const resolvedBaseURL=resolveBaseURL?(provider,fallback)=>provider===selected&&target?.baseURL?target.baseURL:resolveBaseURL(provider,fallback):undefined
    const keys={
      lines:cacheKey(hash,'paddle-lines-v1',{lang,engine:ocr.local.engine,model:ocr.local.model,modelsDir:ocr.local.modelsDir,retry:ocr.local.retryModel,minScore:ocr.minScore,lowScoreRatio:ocr.lowScoreRatio}),
      lighton:cacheKey(hash,'local-layout-v1',{lang,settings:lightOnSpec}),
      'paddle-vl':cacheKey(hash,'paddle-vl-layout-v1',{lang,settings:paddleVlSpec}),
      [selected]:cacheKey(hash,selected+'-layout-v1',{lang,model:target.model,endpoint:target.baseURL}),
    }
    return io.withLock(key,active,async lockSignal=>{
      const scoped=lockSignal??active
      scoped.throwIfAborted()
      const notes=[],receipts=[]
      let attemptedProvider
      function result(record,extra={}){
        const value=record?present(record,width,height,page,firstFigure):{width,height,lines:[],blocks:[]}
        if(value.truncated) notes.push('版面解析达到输出上限，本页可能只解析了一部分。')
        const told=new Set(receipts.map(r=>r.reason))
        return {...value,kind,...(attemptedProvider?{attemptedProvider}:{}),complete:!!record && !record.truncated,notes:[...notes.filter(line=>!told.has(line)),...receipts.map(costNote)],receipts,...extra}
      }
      let route
      if(kind==='layout') route=await routeOcr({config,environment,screenshot,kind,cloud:cloudOnly,resolveBaseURL:resolvedBaseURL,platform,arch})
      // 只查首选的本机引擎和云端的缓存；排在后面的本机引擎轮到它时再查自己的，改了首选引擎后旧引擎的结果不顶替新引擎。
      const slots=kind==='layout'?route.order.map(step=>step==='local'?order[0]:step):['lines',selected,order[0]]
      let saved
      for(const slot of slots){saved=await cache.get(keys[slot]);if(saved) break}
      if(saved) {notes.push('复用本页已识别的内容。');return result(saved,{reused:true})}
      const options={lang,purpose:kind==='layout'?'layout':'ocr',signal:scoped,page,firstFigure,imageHash:hash}
      let availability
      if(kind==='lines') {
        availability=await paddle.available(options)
        const remaining=Math.max(1,remainingPages??(pages-page+1))
        const estimate=await speed?.estimate(ocr.local.engine,ocr.local.model,remaining)
        if(estimate?.notes) notes.push(...estimate.notes)
        route=await routeOcr({config,environment,screenshot,pages:remaining,kind,localAvailable:availability.ok,estimatedSeconds:estimate?.seconds,resolveBaseURL:resolvedBaseURL,platform})
      }
      notes.push(route.reason)
      return io.temp(async dir=>{
        const path=join(dir,'page.png');await writeFile(path,bytes,{mode:0o600})
        /** 用一个来源识别本页：成功时返回记录（按来源写缓存），失败时返回错误；取消时抛出取消原因。 */
        async function run(slot,reason=route.reason) {
          const source=sources[slot],remoteSlot=slot===selected
          progress?.({stage:'ocr',page,total:pages,engine:source.name})
          scoped.throwIfAborted()
          let raw
          if(remoteSlot) attemptedProvider=selected
          try {
            raw=await source.impl.recognize(path,{...options,reason,...(remoteSlot?{expectedTarget:target,preparedImage}:{})})
          } catch(error){
            if(remoteSlot && error.estimatedCost) receipts.push(receipt(selected,error.estimatedCost,error.destination,reason))
            if(scoped.aborted) throw Object.assign(scoped.reason,{receipts})
            return {error}
          }
          if(remoteSlot && raw.cost) receipts.push(receipt(selected,raw.cost,raw.destination,reason))
          if(scoped.aborted) throw Object.assign(scoped.reason,{receipts})
          if(!remoteSlot && raw.notes) notes.push(...raw.notes)
          const record=content(raw,raw.engine??source.name,raw.model??source.model)
          if(source.layout) await measure({engine:record.engine,model:record.model,ms:raw.ms,...(record.truncated?{truncated:true}:{})},scoped)
          if(source.keep?.(raw)??true) {
            try {await cache.put(keys[slot],record)}
            catch {scoped.throwIfAborted();notes.push('本次识别结果未能写入缓存，下次可能需要重新识别。')}
          }
          return {record}
        }
        async function attempt(slot,check,reason) {
          scoped.throwIfAborted()
          if(!check.ok){if(check.reason&&!notes.includes(check.reason)) notes.push(check.reason);return}
          const {record,error}=await run(slot,reason)
          if(error) {
            notes.push(sources[slot].failed+error.message)
            if(cloudOnly && error.code==='upload_declined') return (await chain())?.record
          }
          return record
        }
        /** 「本机」一步的版面引擎链。前一个引擎没有结果的原因先留着，轮到下一个引擎时写成「…。改用 LightOnOCR-3。」；后面没有可用的引擎时单独写一句。 */
        async function chain() {
          const blocked=gate()
          if(blocked){if(!notes.includes(blocked)) notes.push(blocked);return}
          let why
          const settle=next=>{if(why) notes.push(sentence(why)+(next?'改用 '+next.label+'。':''));why=undefined}
          for(const [i,id] of order.entries()) {
            scoped.throwIfAborted()
            if(i) {
              const cached=await cache.get(keys[id])
              if(cached) {settle(sources[id]);notes.push('复用本页已识别的内容。');return {record:cached,reused:true}}
            }
            const check=await layouts[id].available()
            scoped.throwIfAborted()
            if(!check.ok) {settle();why=check.reason;continue}
            settle(sources[id])
            await Promise.all(Object.entries(layouts).filter(([other])=>other!==id).map(([,engine])=>engine.release()))
            const {record,error}=await run(id)
            if(record) return {record}
            why=sources[id].label+' 未完成：'+error.message
          }
          settle()
        }
        for(const [i,step] of route.order.entries()){
          scoped.throwIfAborted()
          if(step==='local' && kind==='layout') {
            const found=await chain()
            if(found) return result(found.record,found.reused?{reused:true}:{})
            continue
          }
          const why=i && step===selected?(kind==='layout'?'本机版面解析未完成，改用云端':'本机识别未完成，改用云端'):route.reason
          const record=step==='local'?await attempt('lines',availability):remote?await attempt(selected,await remote.available(),why):undefined
          if(record) return result(record)
        }
        notes.push(kind==='layout'?'本页未能解析公式和插图。可以查看页面图，或按上述原因处理后重试。':'本页没有可用的识别结果，可以查看页面图。')
        if(kind==='layout'){
          const line=await cache.get(keys.lines)??await attempt('lines',await paddle.available(options))
          if(line) return result(line,{pageImage:image,kind:'lines',complete:false,linesComplete:true})
        }
        return result(undefined,{pageImage:image})
      })
      // 同一页的另一种识别可能要几分钟，等它完成，不按缓存锁的 30 秒报错。
    },{waitMs:config.cache.lockSeconds*1000})
  }
  return {
    /** 文档层识别状态的键用：本机支持并开启版面解析时是 ocr.layout.engines 的顺序，否则是 null。 */
    layoutEngines:supported && layoutSettings.enabled?[...order]:null,
    cloudTarget,
    /** 配置页显示的本机引擎状态：PaddleOCR 文字行识别、PaddleOCR-VL 和 LightOnOCR-3 版面解析各自能不能用，不起进程；PaddleOCR-VL 能用时带模型目录里的模型名。 */
    async status(){
      const [lines,paddleVl,lightOn]=await Promise.all([paddle.available(),layoutAvailable('paddle-vl'),layoutAvailable('lighton')])
      return {paddle:lines,'paddle-vl':paddleVl,lighton:lightOn}
    },
    readPage(image,options){
      const job=read(image,options);jobs.add(job);job.then(()=>jobs.delete(job),()=>jobs.delete(job));return job
    },
    close(){
      if(!closing){lifetime.abort(Error('文字识别已关闭'));closing=(async()=>{await Promise.allSettled([...jobs]);await Promise.all([paddle.close(),...Object.values(layouts).map(engine=>engine.close())])})()}
      return closing
    },
  }
}
