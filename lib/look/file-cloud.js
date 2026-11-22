/** 「密钥来源」选「密钥文件」时配置页的云端状态：和 MCP 入口一样，按配置里的凭据名查密钥文件，API 地址和模型来自配置。
 * 只看有没有值；MiMo 已配置时另看值是不是 Token Plan 密钥。值不进返回。
 */
import { OCR_RECOMMENDED, ocrYuanPerPage } from '../config.js'
import { isTokenPlanKey } from '../cloud.js'
import { ASR_ORDER, DEFAULT_MODEL_NAMES, OCR_ORDER, asrModelsOf, hasValidTokenPlanHost } from './dsh-models.js'

/** 按密钥文件和配置算配置页的 `fileCloud`，各行和 DSH「模型」页的 `cloud` 同样排列。
 * 文字识别的模型是推荐的那个和单价表里这家的其他模型（按单价从低到高；配置校验保证选的模型在单价表里），用的就是配置里选的模型，不改用推荐模型。
 * @param {object} config 完整配置。
 * @param {Map<string,string>|undefined} keys 密钥文件里的名字和值；文件无法读取时传 undefined，各家都是 unavailable。
 * @returns {{asr:object[],ocr:object[]}} 每家一行：kind 为 file，credential 是凭据名，state 是 configured、unset 或 unavailable，baseURL 是配置里的 API 地址。
 */
export function readFileCloud(config, keys) {
  const stateOf = name => !keys ? 'unavailable' : keys.get(name)?.trim() ? 'configured' : 'unset'
  const asr = ASR_ORDER.map(engine => {
    const { apiKeyEnv: credential, baseURL } = config.asr[engine]
    const state = stateOf(credential)
    const mismatch = engine === 'mimo' && state === 'configured' && isTokenPlanKey(keys.get(credential).trim()) && !hasValidTokenPlanHost(baseURL)
    return { engine, kind: 'file', credential, state, baseURL, ...(mismatch ? { problem: 'endpoint_mismatch' } : {}), models: asrModelsOf(config, engine) }
  })
  const ocr = OCR_ORDER.map(engine => {
    const settings = config.ocr.cloud[engine], recommended = OCR_RECOMMENDED[engine]
    const priced = Object.entries(settings.prices ?? {}).filter(([id]) => id !== recommended).sort(([, a], [, b]) => a - b).map(([id]) => id)
    const ids = [recommended, ...priced]
    return {
      engine, kind: 'file', credential: settings.keyEnv, state: stateOf(settings.keyEnv), baseURL: settings.baseURL, recommended, effective: settings.model,
      models: ids.map(id => ({ id, name: id === recommended ? DEFAULT_MODEL_NAMES[id] ?? id : id, yuanPerPage: ocrYuanPerPage(settings, id) ?? null })),
    }
  })
  return { asr, ocr }
}
