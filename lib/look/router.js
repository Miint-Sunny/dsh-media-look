/** 转写、文字识别和版面解析的路由：按配置页的运行位置和电源、网络状态决定先用本机还是云端，另一方作为备用。 */
import { languageKey } from '../config.js'
import { hostCapabilities, platformError } from './capabilities.js'
import { LookError } from './errors.js'

/** 给 MediaLens 的转写参数。运行位置（router.runLocation）为 auto 时：
 * - 电源供电且在线：按已记录的每分钟耗时估算目标窗口。慢任务优先使用云端，没有样本时先在本机采样。
 * - 电池供电且在线：优先使用云端（router.cloudAsr），本机作为 fallback。
 * - 电源供电且离线：只使用本机，云端从 fallback 中移除。
 * - 电池供电且离线：不转写。
 * 为 cloud 时在线就先用云端，离线时同上；为 local 时和「仅本地处理」一样不检查网络、只用本机，显式指定云端引擎时拒绝。
 * 已有转写时沿用原引擎补齐剩余部分。换语言而须重新选择引擎时仍遵守运行位置和网络限制。
 * @param {{config:object,environment:{power:Function,online:Function},language?:string,engine?:string,hasTranscript?:boolean,transcriptEngine?:string,durationSeconds?:number,speed?:object}} options 配置、环境探测器和这次调用的语言、显式引擎、是否已有转写。
 * @returns {Promise<{args:{engine?:string,prefer?:string,fallback:string[]},notes:string[]}>} 交给 MediaLens 的参数，以及写进结果的说明。
 */
export async function routeAsr({ config, environment, language, engine, hasTranscript = false, transcriptEngine, durationSeconds, speed, resolveBaseURL, platform = process.platform }) {
  const isCloud = id => Boolean(config.asr[id]?.baseURL)
  const supportsLanguage = id => languageKey(language) !== 'ja' || id !== 'mimo'
  const cloud = [config.router.cloudAsr, ...config.fallback].find(id => isCloud(id) && supportsLanguage(id))
  const localOnly = config.offlineOnly || config.router.runLocation === 'local'
  const localSupported = platform === 'darwin'
  if (engine && !supportsLanguage(engine)) throw new LookError('unsupported', `MiMo 不支持日语，请指定 ${localSupported ? 'moss、openai 或 gemini' : 'openai 或 gemini'}。`)
  if (!localSupported && engine && !isCloud(engine)) throw platformError(platform, 'asr')
  const endpoint = isCloud(engine) ? engine : cloud ?? config.router.cloudAsr
  if (!localSupported && !engine && config.router.runLocation === 'auto' && !localOnly) {
    const power = await environment.power()
    const useCloud = power === 'battery' ? config.router.batteryCloudFirst : config.router.pluggedCloudWhenSlow
    if (!useCloud) return { args: {}, notes: [platformError(platform, 'asr').message], transcribe: false }
  }
  const checkURL = !localOnly && resolveBaseURL ? await resolveBaseURL(endpoint, config.asr[endpoint].baseURL) : config.asr[endpoint].baseURL
  const online = !localOnly && await environment.online(checkURL)
  const usable = list => [...new Set(list)].filter(id => supportsLanguage(id) && (isCloud(id) ? online : localSupported))
  const preferred = config.languageDefaults[languageKey(language)] ?? config.defaultAsr
  const local = isCloud(preferred) ? 'moss' : preferred
  if (engine) {
    if (isCloud(engine) && config.offlineOnly) throw new LookError('offline', `已开启 offlineOnly，禁止上传，不能使用云端引擎 ${engine}`)
    if (!localSupported && localOnly) throw platformError(platform, 'asr')
    if (isCloud(engine) && localOnly) throw new LookError('unsupported', `语音转写的运行位置设置为「只用本机」，不能使用云端引擎 ${engine}；不指定 engine 时使用本机`)
    if (isCloud(engine) && !online) throw new LookError('offline', `指定了云端引擎 ${engine}，但当前离线`)
    return { args: { engine, fallback: usable(config.fallback).filter(id => id !== engine) }, notes: [] }
  }
  if (!localSupported) {
    if (!cloud) return { args: {}, notes: ['配置的云端语音引擎不支持日语，请在 router.cloudAsr 或 fallback 中选择 openai 或 gemini。'], transcribe: false }
    if (!online) return { args: {}, notes: [platformError(platform, 'asr').message], transcribe: false }
    return { args: { prefer: cloud, fallback: usable(config.fallback).filter(id => id !== cloud) }, notes: ['使用云端语音转写。'] }
  }
  const power = await environment.power()
  // 「仅本地处理」和「只用本机」不检查网络，不是离线：电池供电时照常在本机转写。
  if (power === 'battery' && !online && !localOnly) throw new LookError('no_power_no_network', '电池供电且离线，暂停转写等高耗电任务；接通电源或连接网络后重试')
  const notes = localOnly ? [] : online ? [] : ['离线：只使用本机转写']
  if (!cloud && !localOnly) notes.push(`MiMo 不支持日语，使用本机 ${local} 转写。`)
  if (localOnly) notes.push(power === 'battery'
    ? (config.offlineOnly ? '电池供电：已开启「仅本地处理」，只能在本机转写，耗电较多' : '电池供电：语音转写的运行位置设置为「只用本机」，在本机转写，耗电较多')
    : (config.offlineOnly ? `已开启「仅本地处理」：使用本机 ${local}` : `语音转写的运行位置设置为「只用本机」：使用本机 ${local}`))
  if (hasTranscript) {
    if (power === 'battery') notes.push('电池供电：已有部分转写，沿用原引擎补齐剩余部分')
    return { args: { ...(!online && isCloud(preferred) ? { prefer: local } : {}), fallback: usable(config.fallback), ...(!online && isCloud(transcriptEngine) ? { offlineLocal:local } : {}) }, notes }
  }
  if (cloud && online && config.router.runLocation === 'cloud') {
    notes.push(`语音转写的运行位置设置为「云端优先」：使用云端 ${cloud}，本机 ${local} 作为备用`)
    return { args: { prefer: cloud, fallback: usable([local, ...config.fallback]).filter(id => id !== cloud) }, notes }
  }
  if (cloud && power === 'battery' && online && config.router.batteryCloudFirst) {
    notes.push(`电池供电：转写优先使用云端 ${cloud}，本机 ${local} 作为备用（本机转写耗电较多）`)
    return { args: { prefer: cloud, fallback: usable([local, ...config.fallback]).filter(id => id !== cloud) }, notes }
  }
  if (cloud && power === 'ac' && online && config.router.pluggedCloudWhenSlow && speed && Number.isFinite(durationSeconds) && durationSeconds > 0) {
    const estimate = await speed.estimate(local, config.asr[local].model, durationSeconds / 60)
    notes.push(...estimate.notes)
    if (estimate.seconds > config.router.slowSeconds) {
      notes.push(`本机转写预计 ${Math.ceil(estimate.seconds)} 秒，超过 ${config.router.slowSeconds} 秒，优先使用云端 ${cloud}。`)
      return {args:{prefer:cloud, fallback:usable([local,...config.fallback]).filter(id=>id!==cloud), adaptiveCloud:cloud}, notes}
    }
    if (estimate.seconds === undefined) {
      notes.push('本机尚无速度记录，先转写一个有声段，再估算剩余耗时。')
      return {args:{prefer:local, fallback:usable([...config.fallback,cloud]).filter(id=>id!==local), adaptiveCloud:cloud}, notes}
    }
  }
  if (power === 'battery' && online) notes.push('电池供电：按设置优先使用本机转写，耗电较多')
  return { args: { prefer: local, fallback: usable(config.fallback).filter(id => id !== local) }, notes }
}

/** 版面解析的顺序。顺序里的 local 是本机版面引擎链（ocr.layout.engines，运行时依次尝试）。运行位置（ocr.layout.runLocation）为 auto 时优先使用本机，本机解析失败时使用云端，电池供电且在线时按 ocr.batteryCloudFirst 优先使用云端；
 * 为 cloud 时在线就先用云端。为 local 或开启 offlineOnly 时只使用本机，不检测网络。cloudOnly（调用传了 assist="cloud"）时只使用云端，云端不可用时报错。 */
async function routeLayout({config,environment,cloudOnly,resolveBaseURL}) {
  const cloud=config.ocr.cloud.provider
  if (config.offlineOnly) {
    if (cloudOnly) throw new LookError('unsupported','已开启「仅本地处理」，不能使用云端模型进行版面解析；不传 assist="cloud" 时使用本机')
    return {order:['local'],reason:'已开启「仅本地处理」，使用本机'}
  }
  const location=config.ocr.layout.runLocation
  if (location==='local') {
    if (cloudOnly) throw new LookError('unsupported','版面解析的运行位置设置为「只用本机」，不能使用云端模型；不传 assist="cloud" 时使用本机')
    return {order:['local'],reason:'版面解析的运行位置设置为「只用本机」'}
  }
  const checkURL=resolveBaseURL?await resolveBaseURL(cloud,config.ocr.cloud[cloud].baseURL):config.ocr.cloud[cloud].baseURL
  const online=await environment.online(checkURL)
  if (cloudOnly) {
    if (!online) throw new LookError('offline','当前离线，不能使用云端模型进行版面解析；不传 assist="cloud" 时使用本机')
    return {order:[cloud],reason:'按调用要求使用云端模型进行版面解析'}
  }
  const power=await environment.power()
  if (!online) {
    if (power==='battery') throw new LookError('no_power_no_network','电池供电且离线，已暂停版面解析；可以先查看页面图。')
    return {order:['local'],reason:'离线，版面解析使用本机'}
  }
  if (location==='cloud') return {order:[cloud,'local'],reason:'版面解析的运行位置设置为「云端优先」'}
  if (power==='battery' && config.ocr.batteryCloudFirst) return {order:[cloud,'local'],reason:'电池供电，版面解析优先使用云端'}
  return {order:['local',cloud],reason:'版面解析优先使用本机'}
}

/** 决定当前页或剩余页的识别顺序。云端缺少凭据或预算不足时由执行器回退。电池供电且离线时，不进行文字识别和版面解析。
 * kind 为 layout 时按 routeLayout；cloud 为 true 表示会话要求用云端模型做版面解析。文字识别的运行位置（ocr.runLocation）为 local 时只用本机、不检测网络，为 cloud 时在线就先用云端。
 * 没有本机实现时只用云端：Windows 的文字识别和版面解析，以及 Intel Mac 的版面解析（hostCapabilities 的 localLayout）；按运行位置不能用云端时报 platformError。 */
export async function routeOcr({config,environment,pages,kind,cloud:cloudOnly=false,localAvailable,estimatedSeconds,resolveBaseURL,platform=process.platform,arch=process.arch}) {
  if (!(kind==='layout'?hostCapabilities(platform,arch).localLayout:platform==='darwin')) {
    const feature=kind==='layout'?'layout':'ocr'
    const location=kind==='layout'?config.ocr.layout.runLocation:config.ocr.runLocation
    const cloud=config.ocr.cloud.provider
    if (config.offlineOnly || location==='local') throw platformError(platform,feature,arch)
    if (location==='auto' && !cloudOnly) {
      const power=await environment.power()
      if (!(power==='battery'?config.ocr.batteryCloudFirst:config.ocr.pluggedCloudWhenSlow)) throw platformError(platform,feature,arch)
    }
    const checkURL=resolveBaseURL?await resolveBaseURL(cloud,config.ocr.cloud[cloud].baseURL):config.ocr.cloud[cloud].baseURL
    if (!await environment.online(checkURL)) throw platformError(platform,feature,arch)
    return {order:[cloud],reason:kind==='layout'?'使用云端版面解析。':'使用云端文字识别。'}
  }
  if (kind==='layout') return routeLayout({config,environment,cloudOnly,resolveBaseURL})
  if (config.offlineOnly) return {order:['local'],reason:'已开启「仅本地处理」，使用本机'}
  if (config.ocr.runLocation==='local') return {order:['local'],reason:'文字识别的运行位置设置为「只用本机」'}
  const cloud=config.ocr.cloud.provider
  const checkURL=resolveBaseURL?await resolveBaseURL(cloud,config.ocr.cloud[cloud].baseURL):config.ocr.cloud[cloud].baseURL
  const online=await environment.online(checkURL)
  const power = await environment.power()
  if (!online) {
    if (power === 'battery') throw new LookError('no_power_no_network','电池供电且离线，已暂停文字识别。')
    return {order:['local'],reason:'离线，使用本机'}
  }
  if (config.ocr.runLocation==='cloud') return {order:[cloud,'local'],reason:'文字识别的运行位置设置为「云端优先」'}
  if (power === 'battery' && config.ocr.batteryCloudFirst) return {order:[cloud,'local'],reason:'电池供电，优先使用云端'}
  if (power !== 'battery' && config.ocr.pluggedCloudWhenSlow) {
    if (!localAvailable) return {order:[cloud,'local'],reason:'本机引擎不可用'}
    if (estimatedSeconds > config.router.slowSeconds) return {order:[cloud,'local'],reason:`本机处理剩余 ${pages} 页预计 ${Math.ceil(estimatedSeconds)} 秒，超过本机慢任务阈值`}
  }
  return {order:config.ocr.pluggedCloudWhenSlow && power!=='battery' ? ['local',cloud] : ['local'],reason:'优先使用本机文字识别'}
}
