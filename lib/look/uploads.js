/** DSH 模型页的上传许可。一次工具调用内共用取消或拒绝的结果，许可按提供方和实际 API 地址的来源保存。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { createCloudClient } from '../cloud.js'
import { CLOUD_BASE_URLS } from '../config.js'
import { FileStore } from '../io.js'
import { ASR_ORDER } from './dsh-models.js'
import { LookError } from './errors.js'
import { decideUpload } from './router.js'

const names = { gemini:'Google (Gemini)', openai:'OpenAI', mimo:'Xiaomi (MiMo)', 'moss-pro':'MOSS Pro' }
const file = 'upload-consent'
const allow = '允许', local = '只用本机'
const keyOf = (provider, origin) => provider + ' ' + origin

function recipient(provider, baseURL) {
  const url = new URL(baseURL)
  if (!Object.hasOwn(names,provider) || !['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new LookError('bad_config','无法确认上传地址，请检查 API 地址。')
  return { provider, origin:url.origin, key:keyOf(provider,url.origin) }
}

function question({provider,origin}, {minutes,yuan}, limits) {
  const id = 'media-look-upload-' + provider
  // 使用官方地址时只写名称，自定义地址一并写明。
  const target = names[provider] + (origin === new URL(CLOUD_BASE_URLS[provider]).origin ? '' : ' · ' + origin)
  const amount = Number(yuan.toPrecision(4))
  const item = minutes ? '音频' : '页面图'
  const display = {
    question: {zh:`允许 media look 向 ${target} 上传${item}？`, en:`Allow media look to send this ${minutes?'audio segment':'page image'} to ${target}?`},
    detail: {
      zh:`本次提交 ${minutes ? Number(minutes.toPrecision(4))+' 分钟音频' : '1 张页面图'}，估算费用为 ${amount} 元。每日上限为 ${limits.maxCostPerDay} 元，音频每日最多 ${limits.maxMinutesPerDay} 分钟。此选择也适用于今后发往该接收方的音频和页面图，可在 media look 配置页更改。`,
      en:`This ${minutes?'audio segment':'page image'} costs an estimated ¥${amount}. Daily limits are ¥${limits.maxCostPerDay} and ${limits.maxMinutesPerDay} minutes of audio. Your choice applies to future audio and page images sent to this recipient. Change it in media look settings.`,
    },
    approve: {zh:allow,en:'Allow'},
  }
  return {id,question:display.question.zh,detail:display.detail.zh,options:[{label:allow},{label:local}],
    intent:{kind:'approval',approve:allow,reject:local,display}}
}

async function askUser(service, agent, target, cost, limits, signal) {
  const unavailable = '无法显示上传确认，本次只用本机。'
  if (!service?.ask) return {reason:unavailable}
  const item = question(target,cost,limits)
  try {
    const result=await service.ask({agent,signal,timeoutMs:120000,questions:[item]})
    signal?.throwIfAborted()
    const answer=result?.answers?.[0]
    if (result?.answers?.length===1 && answer?.id===item.id && !answer.custom &&
        Array.isArray(answer.selected) && answer.selected.length===1) {
      if (answer.selected[0]===allow) return {choice:'allow'}
      if (answer.selected[0]===local) return {choice:'local'}
    }
    return {reason:'未收到有效的上传确认，本次只用本机。'}
  } catch (error) {
    signal?.throwIfAborted()
    if (error?.code==='ASK_TIMED_OUT') return {reason:'等待上传确认超时，本次只用本机。'}
    if (error?.code==='ASK_CANCELLED' || error?.code==='ASK_ABORTED') return {reason:'已取消上传确认，本次只用本机。'}
    return {reason:unavailable}
  }
}

export function createUploads({config,io,questions,resolveBaseURL}) {
  const store = new FileStore(join(config.dataDir,'private'))
  const pending = new Map()
  const calls = new AsyncLocalStorage()
  async function read() {
    const text = await store.read(file)
    if (text === undefined) return {}
    const record = JSON.parse(text)
    if (record?.version!==1 || !record.choices || Array.isArray(record.choices) || typeof record.choices!=='object' ||
      !Object.values(record.choices).every(value=>value==='allow'||value==='local')) throw Error('上传许可记录无效')
    return record.choices
  }
  const choice = (target,choices) => choices[target.key] ?? 'ask'
  // 提问和配置页共用数据目录中的锁，不受缓存目录影响。两项都通过校验后再写入。
  // 与配置一起保存时分两次写：commit('local') 先收紧许可，同时确认许可文件可写；commit('allow') 等配置保存成功后再放宽。
  const save = (updates,signal,write) => io.withLock(file,signal,async lease=>{
    const choices = await read()
    for (const {target,expected} of updates) {
      if (choice(target,choices)!==expected) throw new LookError('conflict','上传许可已更改，请重新载入。')
    }
    const commit = async only => {
      const rows = only ? updates.filter(row=>row.value===only) : updates
      if (only==='allow' && !rows.length) return
      for (const {target,value} of rows) choices[target.key]=value
      lease?.throwIfAborted()
      signal?.throwIfAborted()
      await store.write(file,JSON.stringify({version:1,choices})+'\n')
    }
    return write ? write(commit) : commit()
  },{dir:config.dataDir})

  function decide(target,cost,signal) {
    let asking=pending.get(target.key)
    if (!asking) {
      asking=(async()=>{
        const saved=choice(target,await read())
        if (saved!=='ask') return {choice:saved}
        signal?.throwIfAborted()
        const answer=await askUser(questions(),calls.getStore()?.agent,target,cost,config.cloud,signal)
        if (answer.choice) await save([{target,value:answer.choice,expected:'ask'}],signal)
        return answer
      })().finally(()=>pending.delete(target.key))
      pending.set(target.key,asking)
    }
    return asking
  }

  async function check(target,purpose,cost,signal,recheck=false) {
    signal?.throwIfAborted()
    const call=calls.getStore()
    let answer
    try {
      if (call?.blocked) answer={reason:call.blocked}
      else if (recheck) answer={choice:choice(target,await read())}
      else answer=await decide(target,cost,signal)
    } catch {
      signal?.throwIfAborted()
      answer={reason:'无法核对或保存上传许可，本次只用本机。请检查数据目录。'}
    }
    signal?.throwIfAborted()
    const route=decideUpload({config,purpose,cloud:target.provider,explicit:true,online:true,consent:answer.choice==='allow'})
    if (!route.order.includes(target.provider)) {
      const message=answer.reason ?? route.reason
      if (call) call.blocked=message
      throw new LookError('upload_declined',message)
    }
  }

  /** 问答不占用费用账本的锁。扣费前再次核对实际接收方和许可。 */
  function guard(budget, purpose, getTarget) {
    return {async run(cost,send,signal,authorize,unused) {
      const target=getTarget()
      await check(target,purpose,cost,signal)
      // 扣费前和被限流后重发前都用它核对。
      const permit = async()=>{
        await authorize()
        await check(target,purpose,cost,signal,true)
      }
      return budget.run(cost,()=>send(permit),signal,permit,unused)
    }}
  }

  async function recipients() {
    const choices=await read()
    return Promise.all(ASR_ORDER.map(async provider=>{
      const target=recipient(provider,await resolveBaseURL(provider,config.asr[provider].baseURL))
      return {...target,value:choice(target,choices)}
    }))
  }
  return {
    run:(agent,work)=>calls.getStore() ? work() : calls.run({agent},work),
    blocked:()=>calls.getStore()?.blocked,
    recipients,
    /** 仅配置页保存时接受这些修改，传给共用配置读写器之前移除。 */
    settings(settings) {
      return {...settings,async save(request,published) {
        if (!Object.hasOwn(request.changes,'uploadConsent')) return settings.save(request,published)
        const {uploadConsent, ...changes}=request.changes
        return settings.save({...request,changes},published,async write=>{
          const rows=await recipients()
          const updates=Object.entries(uploadConsent??{}).map(([key,edit])=>{
            const target=rows.find(row=>row.key===key)
            if (!target || edit?.expected!==target.value) throw new LookError('conflict','接收方或上传许可已更改，请重新载入。')
            if (!['allow','local'].includes(edit.value)) throw new LookError('bad_config','请选择“允许”或“只用本机”。')
            return {target,value:edit.value,expected:edit.expected}
          })
          await save(updates,undefined,write)
        })
      }}
    },
    client(options) {
      const client=createCloudClient(options)
      if (config.dsh.keySource!=='models') return client
      return {...client,
        pageBudget:(provider,baseURL,purpose)=>guard(options.budget,purpose,()=>recipient(provider,baseURL)),
        audio(provider,req,...args) {
          // 每次上传单独保存解析出的地址，并发分段不能共用可变的目标。
          let baseURL
          return createCloudClient({...options,
            resolveKey:async(...params)=>{
              const found=await options.resolveKey(...params)
              baseURL=found.baseURL?.trim() || req.config.baseURL
              return found
            },
            budget:guard(options.budget,'asr',()=>recipient(provider,baseURL)),
          }).audio(provider,req,...args)
        },
      }
    },
  }
}
