/** 跟随 DSH「设置 → 模型」读取云端提供方状态、凭据名称、接口地址和可用识图模型。
 * MOSS Pro 不在 DSH 模型目录中，DSH 入口将其 API 密钥（默认 MOSS_API_KEY）直接读写到 DSH 凭据服务。
 */
import { OCR_RECOMMENDED, ocrYuanPerPage } from '../config.js'
import { isTokenPlanHost, isTokenPlanKey } from '../cloud.js'
import { LookError } from './errors.js'

const KEY_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
/** 配置页里云端转写和文字识别提供方的顺序；两种密钥来源共用。 */
export const ASR_ORDER = Object.freeze(['gemini', 'openai', 'mimo', 'moss-pro'])
export const OCR_ORDER = Object.freeze(['gemini', 'openai'])

/** media look 云端引擎到 DSH“模型”页路由 id 的映射；OpenAI 只匹配 API Key 路由，不匹配 openai-codex。 */
const PROVIDER_SPECS = Object.freeze({
  mimo: Object.freeze({
    label: 'Xiaomi（MiMo）',
    routes: Object.freeze(['xiaomi', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'xiaomi-token-plan-ams']),
  }),
  openai: Object.freeze({
    label: 'OpenAI',
    routes: Object.freeze(['openai']),
  }),
  gemini: Object.freeze({
    label: 'Google（Gemini）',
    routes: Object.freeze(['google']),
  }),
})

/** 推荐的文字识别模型在页面上的名字；模型页列出的模型用模型页的名字。 */
export const DEFAULT_MODEL_NAMES = Object.freeze({
  'gemini-3.1-flash-lite': 'Gemini 3.1 Flash-Lite',
  'gpt-6.1-terra': 'GPT 6.1 Terra',
})

const STATE_RANK = { configured: 0, unset: 2, unavailable: 3 }

/** DSH“模型”页的默认凭据名派生规则：非字母数字连续字符替换为下划线，全大写加 `_API_KEY`。
 * @param {string} provider DSH 模型页路由 ID，例如 `google`、`xiaomi-token-plan-cn`。
 * @returns {string} 派生的凭据名。
 */
export function deriveKeyRef(provider) {
  return `${String(provider).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

function yuanPerHour(yuanPerMinute) {
  return Math.round(yuanPerMinute * 60 * 10000) / 10000
}

/** 配置里这一家可选的转写模型和每小时估价。
 * @param {object} config 完整配置。
 * @param {string} engine 云端转写提供方。
 * @returns {{id:string,yuanPerHour:number,retires?:string}[]} 按配置里的顺序。
 */
export function asrModelsOf(config, engine) {
  return Object.entries(config.asr[engine].models ?? {}).map(([id, spec]) => ({
    id,
    yuanPerHour: yuanPerHour(spec.yuanPerMinute),
    ...(spec.retires ? { retires: spec.retires } : {}),
  }))
}

function walkPath(root, segments) {
  let current = root
  for (const seg of segments ?? []) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, seg)) return undefined
    current = current[seg]
  }
  return current
}

function profileAt(entry, settingsMap) {
  if (!settingsMap.has(entry.settingsNs)) return undefined
  const value = walkPath(settingsMap.get(entry.settingsNs), entry.settingsPath)
  if ((entry.settingsPath?.length ?? 0) > 0) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  }
  return value
}

function validKeyRef(ref) {
  return typeof ref === 'string' && KEY_REF_RE.test(ref) && !/oauth/i.test(ref)
}

/** 与 DSH“模型”页插件相同的凭据查找顺序：显式 apiKeyEnv 优先且不回退；否则 派生名 → nativeAuth.env。 */
function credentialRefsFor(entry, profile) {
  const explicit = typeof profile?.apiKeyEnv === 'string' ? profile.apiKeyEnv.trim() : ''
  if (explicit) return KEY_REF_RE.test(explicit) ? [explicit] : []
  const candidates = [deriveKeyRef(entry.provider), ...(entry.nativeAuth?.env ?? [])]
  return [...new Set(candidates)].filter(validKeyRef)
}

function baseURLFor(entry, profile) {
  const custom = typeof profile?.baseURL === 'string' ? profile.baseURL.trim() : ''
  return custom || entry.defaultBaseURL || ''
}

/** 地址是 Token Plan 的地址；地址无效时算不是。
 * @param {string} baseURL API 地址。
 * @returns {boolean} 是不是能用的 Token Plan 地址。
 */
export function hasValidTokenPlanHost(baseURL) {
  try { return Boolean(baseURL) && isTokenPlanHost(baseURL) }
  catch { return false }
}

/** 构造所有云端提供方状态为 unavailable 的保底 cloud 对象，用于模型服务或设置服务不可用时。
 * @param {object} config 完整配置。
 * @param {string} [error] 读取失败的原因说明。
 * @returns {object} 设置接口的 cloud 字段。
 */
export function unavailableCloud(config, error) {
  return {
    ...(error ? { error } : {}),
    asr: ASR_ORDER.map(engine => ({
      engine,
      ...(engine === 'moss-pro'
        ? { kind: 'own', credential: config.asr['moss-pro'].apiKeyEnv }
        : { kind: 'model' }),
      state: 'unavailable',
      models: asrModelsOf(config, engine),
    })),
    ocr: OCR_ORDER.map(engine => {
      const recommended = OCR_RECOMMENDED[engine]
      const settings = config.ocr.cloud[engine]
      return {
        engine,
        kind: 'model',
        state: 'unavailable',
        recommended,
        effective: recommended,
        models: [{
          id: recommended,
          name: DEFAULT_MODEL_NAMES[recommended] ?? recommended,
          yuanPerPage: ocrYuanPerPage(settings, recommended) ?? null,
          onModelPage: false,
        }],
      }
    }),
  }
}

/** 建 DSH“模型”页读取与运行时凭据、地址和模型解析器。
 * @param {{llm:()=>object|undefined,settings:()=>object|undefined,credentials:()=>object|undefined,credentialRef:(name:string)=>unknown}} deps 获取 DSH 宿主服务的函数。
 * @returns {{readCloud:Function,resolveKey:Function,resolveOcr:Function,resolveBaseURL:Function,writeDshKeys:Function}} 查询与写入方法。
 */
export function createDshModels({ llm, settings, credentials, credentialRef }) {
  async function loadSnapshot() {
    const llmService = llm?.()
    if (!llmService) return { error: 'DSH 模型服务不可用' }
    let entries
    try { entries = await llmService.listConfigurableProviders() }
    catch { return { error: '无法获取 DSH 模型列表' } }
    const settingsService = settings?.()
    if (!settingsService) return { error: 'DSH 设置服务不可用' }
    let descriptors
    try { descriptors = await settingsService.describe() }
    catch { return { error: '无法读取 DSH 设置' } }
    const catalogMap = new Map((entries ?? []).map(entry => [entry.provider, entry]))
    const settingsMap = new Map((descriptors ?? []).map(d => [d.ns, d.value]))
    return { llmService, catalogMap, settingsMap }
  }

  async function inspectRoute(entry, profile, { checkTokenPlan = false } = {}) {
    const baseURL = baseURLFor(entry, profile)
    const refs = credentialRefsFor(entry, profile)
    const creds = credentials?.()
    if (!creds) return { route: entry.provider, state: 'unavailable', baseURL, ref: refs[0], tokenPlan: false }
    let configuredRef
    try {
      for (const ref of refs) {
        const desc = await creds.describe(credentialRef(ref))
        if (desc?.configured) { configuredRef = ref; break }
      }
    } catch {
      return { route: entry.provider, state: 'unavailable', baseURL, ref: refs[0], tokenPlan: false }
    }
    if (!configuredRef) return { route: entry.provider, state: 'unset', baseURL, ref: refs[0], tokenPlan: false }
    if (!checkTokenPlan) return { route: entry.provider, state: 'configured', baseURL, ref: configuredRef, tokenPlan: false }
    let value
    try { value = (await creds.resolve(credentialRef(configuredRef)))?.value?.trim() }
    catch { return { route: entry.provider, state: 'unavailable', baseURL, ref: configuredRef, tokenPlan: false } }
    const tokenPlan = Boolean(value && isTokenPlanKey(value))
    const problem = tokenPlan && !hasValidTokenPlanHost(baseURL) ? 'endpoint_mismatch' : undefined
    return { route: entry.provider, state: 'configured', baseURL, ref: configuredRef, tokenPlan, ...(problem ? { problem } : {}) }
  }

  async function inspectProvider(snap, engine, { checkTokenPlan = false } = {}) {
    const spec = PROVIDER_SPECS[engine]
    const inspected = []
    for (const route of spec.routes) {
      const entry = snap.catalogMap.get(route)
      if (!entry) continue
      const profile = profileAt(entry, snap.settingsMap)
      if (profile === undefined) continue
      inspected.push(await inspectRoute(entry, profile, { checkTokenPlan }))
    }
    if (!inspected.length) return { state: 'not_added', tokenPlan: false }
    let best = inspected[0]
    let bestScore = best.state === 'configured' && best.problem ? 1 : STATE_RANK[best.state]
    for (const candidate of inspected.slice(1)) {
      const score = candidate.state === 'configured' && candidate.problem ? 1 : STATE_RANK[candidate.state]
      if (score < bestScore) { best = candidate; bestScore = score }
    }
    return best
  }

  async function inspectOwn(config) {
    const credential = config.asr['moss-pro'].apiKeyEnv
    const creds = credentials?.()
    if (!creds) return { credential, state: 'unavailable' }
    try {
      const desc = await creds.describe(credentialRef(credential))
      return { credential, state: desc?.configured ? 'configured' : 'unset' }
    } catch {
      return { credential, state: 'unavailable' }
    }
  }

  async function imageModelsOf(llmService, route) {
    try {
      if (typeof llmService.listProviders === 'function') {
        const active = await llmService.listProviders()
        if (!active.some(provider => provider.id === route)) return undefined
      }
      const listed = await llmService.listModels(route)
      if (!Array.isArray(listed)) return undefined
      const seen = new Set(), out = []
      for (const model of listed) {
        if (!model?.id || seen.has(model.id)) continue
        if (!Array.isArray(model.inputModalities) || !model.inputModalities.includes('image')) continue
        seen.add(model.id)
        out.push({ id: model.id, name: model.name || model.id })
      }
      return out
    } catch {
      return undefined
    }
  }

  function buildOcrRow(config, engine, state, imageModels) {
    const settings = config.ocr.cloud[engine]
    const recommended = OCR_RECOMMENDED[engine]
    const prices = settings.prices ?? {}
    const configuredModel = settings.model
    const recOnPage = imageModels.find(m => m.id === recommended)
    const models = [
      {
        id: recommended,
        name: recOnPage?.name ?? DEFAULT_MODEL_NAMES[recommended] ?? recommended,
        yuanPerPage: ocrYuanPerPage(settings, recommended) ?? null,
        onModelPage: Boolean(recOnPage),
      },
      ...imageModels
        .filter(m => m.id !== recommended)
        .map(m => ({
          id: m.id,
          name: m.name,
          yuanPerPage: Object.hasOwn(prices, m.id) ? prices[m.id] : null,
          onModelPage: true,
        })),
    ]
    const canUseConfigured = configuredModel === recommended
      || (state === 'configured' && imageModels.some(m => m.id === configuredModel) && Object.hasOwn(prices, configuredModel))
    const effective = canUseConfigured ? configuredModel : recommended
    return { engine, kind: 'model', state, recommended, effective, models }
  }

  return {
    /** 读取配置页需要的 `cloud` 状态。只检查凭据存在性，仅在 MiMo 已配置时读取值检测 Token Plan。
     * @param {object} config 完整配置。
     * @returns {Promise<object>} `api/media-look.settings` 的 `cloud` 对象。
     */
    async readCloud(config) {
      const snap = await loadSnapshot()
      const moss = await inspectOwn(config)
      if (snap.error) {
        const fallback = unavailableCloud(config, snap.error)
        const mossRow = fallback.asr.find(row => row.engine === 'moss-pro')
        if (mossRow) mossRow.state = moss.state
        return fallback
      }
      const geminiState = await inspectProvider(snap, 'gemini')
      const openaiState = await inspectProvider(snap, 'openai')
      const mimoState = await inspectProvider(snap, 'mimo', { checkTokenPlan: true })
      const states = { mimo: mimoState, openai: openaiState, gemini: geminiState }
      const asr = ASR_ORDER.map(engine => {
        if (engine === 'moss-pro') {
          return { engine, kind: 'own', credential: moss.credential, state: moss.state, models: asrModelsOf(config, engine) }
        }
        const st = states[engine]
        return {
          engine,
          kind: 'model',
          state: st.state,
          ...(engine === 'mimo' && st.state === 'configured' ? { tokenPlan: st.tokenPlan } : {}),
          ...(st.problem ? { problem: st.problem } : {}),
          models: asrModelsOf(config, engine),
        }
      })
      const ocr = await Promise.all(OCR_ORDER.map(async engine => {
        const st = states[engine]
        const imageModels = st.state === 'configured' ? await imageModelsOf(snap.llmService, st.route) : []
        return buildOcrRow(config, engine, imageModels ? st.state : 'unavailable', imageModels ?? [])
      }))
      return { asr, ocr }
    },

    /** 运行时按每次请求实时查询指定云端引擎的凭据名、密钥值和接口地址。
     * @param {string} provider `mimo` | `openai` | `gemini` | `moss-pro`。
     * @param {object} config 完整配置。
     * @returns {Promise<{name:string,value?:string,baseURL:string,missing:string,where?:string}>} 凭据与地址解析结果；where 是密钥所在的位置。
     */
    async resolveKey(provider, config) {
      if (provider === 'moss-pro') {
        const name = config.asr['moss-pro'].apiKeyEnv
        const baseURL = config.asr['moss-pro'].baseURL
        const creds = credentials?.()
        if (!creds) return { name, baseURL, missing: 'DSH 凭据服务不可用' }
        let resolved
        try { resolved = await creds.resolve(credentialRef(name)) }
        catch { return { name, baseURL, missing: 'DSH 凭据服务不可用' } }
        return { name, value: resolved?.value, baseURL, missing: `未配置凭据：${name}`, where: 'media look 配置页中 MOSS Pro 的 API 密钥' }
      }
      const fallbackBaseURL = config.asr[provider]?.baseURL ?? config.ocr.cloud[provider]?.baseURL
      const snap = await loadSnapshot()
      if (snap.error) return { name: '', baseURL: fallbackBaseURL, missing: snap.error }
      const label = PROVIDER_SPECS[provider]?.label ?? provider
      const picked = await inspectProvider(snap, provider, { checkTokenPlan: provider === 'mimo' })
      if (picked.state === 'not_added') return { name: '', baseURL: fallbackBaseURL, missing: `DSH“模型”页未添加 ${label}` }
      if (picked.state === 'unavailable') return { name: picked.ref ?? '', baseURL: picked.baseURL || fallbackBaseURL, missing: 'DSH 凭据服务不可用' }
      if (picked.state === 'unset') return { name: picked.ref ?? '', baseURL: picked.baseURL || fallbackBaseURL, missing: `DSH“模型”页的 ${label} 未配置 API 密钥` }
      const creds = credentials?.()
      if (!creds) return { name: picked.ref, baseURL: picked.baseURL || fallbackBaseURL, missing: 'DSH 凭据服务不可用' }
      let resolved
      try { resolved = await creds.resolve(credentialRef(picked.ref)) }
      catch { return { name: picked.ref, baseURL: picked.baseURL || fallbackBaseURL, missing: 'DSH 凭据服务不可用' } }
      return {
        name: picked.ref,
        value: resolved?.value,
        baseURL: picked.baseURL || fallbackBaseURL,
        missing: `DSH“模型”页的 ${label} 未配置 API 密钥`,
        where: `DSH“模型”页中 ${label}${label.endsWith('）') ? '' : ' '}的 API 密钥`,
      }
    },

    /** 运行时查询 OCR 实际应使用的模型、单价表价格和接口地址（不支持图片或已移出模型页时回退推荐模型）。
     * @param {'gemini'|'openai'} engine OCR 提供方。
     * @param {object} config 完整配置。
     * @returns {Promise<{model:string,yuanPerPage:number,baseURL:string,fallback:boolean}>} 实际模型、单价与接口地址。
     */
    async resolveOcr(engine, config) {
      const settings = config.ocr.cloud[engine]
      const snap = await loadSnapshot()
      if (snap.error) throw new LookError('unavailable', snap.error)
      const picked = await inspectProvider(snap, engine)
      const label = PROVIDER_SPECS[engine].label
      if (picked.state === 'not_added') throw new LookError('unavailable', `DSH“模型”页未添加 ${label}`)
      if (picked.state === 'unset') throw new LookError('unavailable', `DSH“模型”页的 ${label} 未配置 API 密钥`)
      if (picked.state === 'unavailable') throw new LookError('unavailable', 'DSH 凭据服务不可用')
      const baseURL = picked.baseURL || settings.baseURL
      const imageModels = await imageModelsOf(snap.llmService, picked.route)
      if (!imageModels) throw new LookError('unavailable', `无法读取 DSH“模型”页中 ${label} 的模型列表`)
      const row = buildOcrRow(config, engine, picked.state, imageModels)
      return {
        model: row.effective,
        yuanPerPage: ocrYuanPerPage(settings, row.effective),
        baseURL,
        fallback: row.effective !== settings.model,
      }
    },

    /** 查询指定提供方在模型页的接口地址（用于在线连通性探测，失败或未添加时退回配置默认值）。
     * @param {string} provider `mimo` | `openai` | `gemini` | `moss-pro`。
     * @param {string} fallbackBaseURL 配置中的默认地址。
     * @returns {Promise<string>} 可用于探测的接口地址。
     */
    async resolveBaseURL(provider, fallbackBaseURL) {
      if (!Object.hasOwn(PROVIDER_SPECS, provider)) return fallbackBaseURL
      try {
        const snap = await loadSnapshot()
        if (snap.error) return fallbackBaseURL
        const picked = await inspectProvider(snap, provider, { checkTokenPlan: provider === 'mimo' })
        return picked.baseURL || fallbackBaseURL
      } catch {
        return fallbackBaseURL
      }
    },

    /** 将页面管理的自有云端凭据写入或移除 DSH 凭据库；任何失败都不泄露密钥值。
     * @param {{set?:Object<string,string>,unset?:string[]}} ops 待写入与移除的凭据名。
     * @returns {Promise<void>}
     */
    async writeDshKeys({ set = {}, unset = [] } = {}) {
      const entries = Object.entries(set), removals = [...unset]
      if (!entries.length && !removals.length) return
      const creds = credentials?.()
      if (!creds) throw new LookError('bad_config', 'DSH 凭据服务不可用，无法保存密钥')
      try {
        for (const [name, value] of entries) await creds.set(credentialRef(name), value)
        for (const name of removals) await creds.unset(credentialRef(name))
      } catch {
        throw new LookError('bad_config', '写入 DSH 凭据服务失败，请检查凭据服务状态')
      }
    },
  }
}
