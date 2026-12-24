/** 转写、文字识别和版面解析的路由：按配置页的运行位置和电源、网络状态决定先用本机还是云端，另一方作为备用。 */
import { languageKey } from '../config.js'
import { hostCapabilities, platformError } from './capabilities.js'
import { LookError } from './errors.js'

/** 给 MediaLens 的转写参数。运行位置（router.runLocation）为 auto 时：
 * - 电源供电且在线：按已记录的每分钟耗时估算剩余音频（含重叠部分）。慢任务优先使用云端，没有样本时先在本机采样。
 * - 电池供电且在线：优先使用云端（router.cloudAsr），本机作为 fallback。
 * - 电源供电且离线：只使用本机，云端从 fallback 中移除。
 * - 电池供电且离线：不转写。
 * 为 cloud 时在线就先用云端，离线时同上；为 local 时和「仅本地处理」一样不检查网络、只用本机，显式指定云端引擎时拒绝。
 * 只复用已有的文字。补齐剩余部分时按当前设置重新选择引擎。
 * @param {{config:object,environment:{power:Function,online:Function},language?:string,engine?:string,durationSeconds?:number,pendingSeconds?:Function,speed?:object}} options 配置、环境探测器和这次调用的语言和显式引擎。
 * @returns {Promise<{args:{engine?:string,prefer?:string,fallback:string[]},notes:string[]}>} 交给 MediaLens 的参数，以及写进结果的说明。
 */
export async function routeAsr({ config, environment, language, engine, durationSeconds, pendingSeconds, speed, resolveBaseURL, platform = process.platform }) {
  const isCloud = id => Boolean(config.asr[id]?.baseURL)
  const supportsLanguage = id => languageKey(language) !== 'ja' || id !== 'mimo'
  const cloud = [config.router.cloudAsr, ...config.fallback].find(id => isCloud(id) && supportsLanguage(id))
  const localOnly = config.offlineOnly || config.router.runLocation === 'local'
  const localSupported = platform === 'darwin'
  if (engine && !supportsLanguage(engine)) throw new LookError('unsupported', `MiMo 不支持日语，请指定 ${localSupported ? 'moss、openai 或 gemini' : 'openai 或 gemini'}。`)
  if (!localSupported && engine && !isCloud(engine)) throw platformError(platform, 'asr')
  const preferred = config.languageDefaults[languageKey(language)] ?? config.defaultAsr
  const local = isCloud(preferred) ? 'moss' : preferred
  const power = engine ? undefined : await environment.power()
  const options = {purpose:'asr', config, localSupported, localId:local, power, cloud:isCloud(engine) ? engine : cloud, explicit:isCloud(engine)}
  const route = decideUpload({...options,online:true})
  const unavailable = () => ({ args:{}, notes:[platformError(platform,'asr').message], transcribe:false })
  if (!localSupported && !engine && !route.order.length) {
    if (!cloud) return { args: {}, notes: ['配置的云端语音引擎不支持日语，请在 router.cloudAsr 或 fallback 中选择 openai 或 gemini。'], transcribe: false }
    return unavailable()
  }
  const endpoint = options.cloud ?? config.router.cloudAsr
  const baseURL = config.asr[endpoint].baseURL
  const online = !localOnly && await environment.online(resolveBaseURL ? await resolveBaseURL(endpoint, baseURL) : baseURL)
  const fallback = (first, list, allowCloud) => [...new Set(list)].filter(id =>
    id !== first && supportsLanguage(id) && (isCloud(id) ? allowCloud : localSupported))
  if (engine) {
    if (isCloud(engine) && config.offlineOnly) throw new LookError('offline', `已开启 offlineOnly，禁止上传，不能使用云端引擎 ${engine}`)
    if (!localSupported && localOnly) throw platformError(platform, 'asr')
    if (isCloud(engine) && localOnly) throw new LookError('unsupported', `语音转写的运行位置设置为「只用本机」，不能使用云端引擎 ${engine}。不指定 engine 时使用本机。`)
    if (isCloud(engine) && !online) throw new LookError('offline', `指定了云端引擎 ${engine}，但当前离线`)
    return { args: { engine, fallback: fallback(engine, config.fallback, online && isCloud(engine)) }, notes: [] }
  }
  if (!localSupported && !online) return unavailable()
  if (power === 'battery' && !online && !localOnly) throw new LookError('no_power_no_network', '电池供电且离线，暂停转写等高耗电任务。接通电源或连接网络后重试。')
  const notes = []
  const backups = (prefer, order) => fallback(prefer,
    prefer === cloud && localSupported ? [local,...config.fallback] : [...config.fallback,...order.slice(1)], order.includes(cloud))
  let estimate
  if (online && power === 'ac' && route.order[0] === 'local' && route.order.includes(cloud) && speed && Number.isFinite(durationSeconds) && durationSeconds > 0) {
    const seconds = pendingSeconds ? await pendingSeconds(local, backups(local, route.order)) : durationSeconds
    if (seconds > 0) {
      estimate = await speed.estimate(local, config.asr[local].model, seconds / 60)
      notes.push(...estimate.notes)
      if (estimate.seconds === undefined) notes.push('本机尚无速度记录，先转写一个有声段，再估算剩余耗时。')
    }
  }
  const {order,reason} = decideUpload({...options,online,estimatedSeconds:estimate?.seconds})
  if (reason) notes.push(reason)
  const prefer = order[0] === 'local' ? local : order[0]
  const args = { prefer, fallback: backups(prefer, order) }
  if (estimate && (estimate.seconds === undefined || prefer === cloud)) args.adaptiveCloud = cloud
  return { args, notes }
}

/** 返回允许尝试的引擎及原因。只有调用明确要求云端时才跳过自动模式的电源开关。 */
export function decideUpload({purpose, config, power, online, localId, localSupported = true, localAvailable = true, cloud, explicit, estimatedSeconds, pages, archiveReason, screenshot, consent}) {
  if (purpose === 'archive') {
    const reason = config.web.archive?.enabled !== true ? 'disabled' : config.offlineOnly ? 'offline' : archiveReason
    return {order:reason ? [] : ['archive.org'],reason}
  }
  const asr = purpose === 'asr', layout = purpose === 'layout'
  const name = asr ? '语音转写' : layout ? '版面解析' : '文字识别'
  const settings = asr ? config.router : config.ocr
  const location = layout ? settings.layout.runLocation : settings.runLocation
  const local = reason => ({ order: localSupported ? ['local'] : [], reason })
  const remote = reason => ({ order: localSupported && !explicit ? [cloud, 'local'] : [cloud], reason })
  if (asr && (config.offlineOnly || location === 'local')) {
    const why = config.offlineOnly ? '已开启「仅本地处理」' : '语音转写的运行位置设置为「只用本机」'
    return local(power === 'battery' ? `电池供电：${why}，在本机转写，耗电较多` : `${why}：使用本机 ${localId}`)
  }
  if (config.offlineOnly) return local('已开启「仅本地处理」，使用本机')
  if (location === 'local') return local(`${name}的运行位置设置为「只用本机」`)
  if (screenshot && !explicit) return local('截图默认只在本机识别。')
  if (consent === false) return local(`未允许向 ${cloud} 上传，本次只用本机。`)
  if (!online) return local(`离线，${name}使用本机`)
  if (asr && !cloud) return local(`MiMo 不支持日语，使用本机 ${localId} 转写。`)
  if (explicit) return remote(asr ? `按调用要求使用云端 ${cloud} 转写` : '按调用要求使用云端模型进行版面解析')
  if (location === 'cloud') return remote(`${name}的运行位置设置为「云端优先」`)
  if (power === 'battery') {
    if (settings.batteryCloudFirst) return remote(asr && localSupported ? `电池供电：转写优先使用云端 ${cloud}，本机 ${localId} 作为备用（本机转写耗电较多）` : `电池供电，${name}优先使用云端`)
    if (asr) return local('电池供电：按设置优先使用本机转写，耗电较多')
    if (!layout || !localSupported) return local(`电池供电，${name}使用本机`)
  } else {
    if (!settings.pluggedCloudWhenSlow) return local(`电源供电，已关闭${name}自动改用云端`)
    if (!localSupported) return remote(`使用云端${name}。`)
    if (!localAvailable) return remote('本机引擎不可用')
    if (estimatedSeconds > config.router.slowSeconds) return remote(asr ? `本机转写预计 ${Math.ceil(estimatedSeconds)} 秒，超过 ${config.router.slowSeconds} 秒，优先使用云端 ${cloud}。` : `本机处理剩余 ${pages} 页预计 ${Math.ceil(estimatedSeconds)} 秒，超过本机慢任务阈值`)
  }
  return { order: ['local', cloud], reason: asr ? '' : `${name}优先使用本机` }
}

/** 版面解析和文字行识别分别读取运行位置，共用自动模式的两个开关。 */
export async function routeOcr({config,environment,pages,kind,cloud:cloudOnly=false,screenshot=false,localAvailable,estimatedSeconds,resolveBaseURL,platform=process.platform,arch=process.arch}) {
  const layout = kind === 'layout', feature = layout ? 'layout' : 'ocr'
  // Intel Mac 的截图可在版面引擎不可用时退回本机文字行识别。
  const localSupported = layout && !(screenshot && !cloudOnly) ? hostCapabilities(platform,arch).localLayout : platform === 'darwin'
  const location = layout ? config.ocr.layout.runLocation : config.ocr.runLocation
  const cloud = config.ocr.cloud.provider
  const explicit = layout && cloudOnly
  const localOnly = config.offlineOnly || location === 'local' || (screenshot && !explicit)
  const power = localOnly || explicit ? undefined : await environment.power()
  const options = {purpose:feature,screenshot,config,power,cloud,localSupported,localAvailable,estimatedSeconds,pages,explicit}
  const route = decideUpload({...options,online:true})
  if (!route.order.length) throw platformError(platform,feature,arch)
  if (localOnly && explicit) throw new LookError('unsupported',route.reason+'，不能使用云端模型。请改用 assist="layout"。')
  if (localOnly || (power !== 'battery' && !route.order.includes(cloud))) return route
  const baseURL = config.ocr.cloud[cloud].baseURL
  if (await environment.online(resolveBaseURL ? await resolveBaseURL(cloud,baseURL) : baseURL)) return route
  if (!localSupported) throw platformError(platform,feature,arch)
  if (explicit) throw new LookError('offline','当前离线，不能使用云端模型进行版面解析。请改用 assist="layout"。')
  if (power === 'battery') throw new LookError('no_power_no_network',layout ? '电池供电且离线，已暂停版面解析。可以先查看页面图。' : '电池供电且离线，已暂停文字识别。')
  return decideUpload({...options,online:false})
}
