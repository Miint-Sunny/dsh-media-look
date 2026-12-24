/** 配置页读写的配置和密钥。两个入口共用 config.json 和 keysFile：MCP 入口一直用 keysFile；DSH 入口按 dsh.keySource 跟随 DSH「模型」页（不在模型页的 MOSS Pro 密钥在本页读写进 DSH 凭据服务），或者和 MCP 入口一样用 keysFile：
 * - 只改页面上有的字段，写入时另把旧写法换成现在的写法，生效的值不变；DSH 配置里覆盖了的字段只读；
 * - 写入前按同一份配置定义逐项校验，原子替换，旧文件留成 config.json.prev；
 * - 保存与恢复使用数据目录下的同一进程间锁；锁内核对文件版本，别处改过文件就拒绝覆盖，除非页面明确要求覆盖保存；
 * - 密钥只收不回：返回的只有状态，值不进返回、日志和报错。
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { groupLayoutFields, upgradeLegacyConfig } from '../config.js'
import { atomicWrite, createIo } from '../io.js'
import { overlayConfig, parseConfig, readSharedConfig, resolveLookConfig, sharedConfigLocation } from './config.js'
import { hostCapabilities } from './capabilities.js'
import { unavailableCloud } from './dsh-models.js'
import { readFileCloud } from './file-cloud.js'
import { LookError } from './errors.js'
import { loadKeys } from './keys.js'

/** 配置页能改的字段（点分路径）。别的字段照旧在 config.json 里手改。 */
export const EDITABLE = Object.freeze([
  'offlineOnly', 'look.screen.enabled', 'dsh.keySource',
  'router.runLocation', 'ocr.runLocation', 'ocr.layout.runLocation', 'ocr.layout.engines',
  'router.pluggedCloudWhenSlow', 'router.batteryCloudFirst', 'router.cloudAsr', 'router.slowSeconds',
  'ocr.pluggedCloudWhenSlow', 'ocr.batteryCloudFirst', 'ocr.cloud.provider',
  'asr.mimo.model', 'asr.openai.model', 'asr.gemini.model', 'asr.moss-pro.model',
  'ocr.cloud.gemini.model', 'ocr.cloud.openai.model',
  'cloud.maxCostPerDay', 'cloud.maxMinutesPerDay', 'cloud.timeZone',
  'web.archive.enabled', 'web.archive.maxPerDay', 'web.chrome.path', 'web.chrome.maxBrowsers',
  'web.chrome.pageTimeoutSeconds', 'web.cacheMinutes', 'web.allowedPorts', 'web.allowFakeIpRange',
  'web.social.enabled', 'web.social.sites', 'web.social.maxPerMinute',
])
const CLOUD_ASR = { mimo: 'MiMo', openai: 'OpenAI', gemini: 'Gemini', 'moss-pro': 'MOSS Pro' }
const OCR_CLOUD = { gemini: 'Gemini', openai: 'OpenAI' }
/** 非枚举地挂在 read/save/restore 返回的页面对象上，供路由传给 status() 复用同一次 snapshot() 解析出的配置。 */
export const RESOLVED_CONFIG = Symbol('settings-resolved-config')

/** 已安装的 MCP 入口不支持 web.social 时，配置页拒绝写这几项的原因。 */
const MCP_OUTDATED = '先更新 MCP 安装包：已安装的 media look MCP 入口（数据目录下的 app/current）不支持 web.social，写进 config.json 后 Claude Code、Codex 中的 media look 将无法启动。'

/** 保存和恢复都要确认数据目录中的旧安装包能读取 web.social。 */
async function outdatedMcp(dataDir) {
  const current = join(dataDir, 'app', 'current')
  const exists = path => stat(path).then(() => true, () => false)
  return await exists(join(current, 'mcp', 'server.js')) && !await exists(join(current, 'lib', 'look', 'web', 'social.js'))
}

/** 按点分路径取值。 */
function get(object, path) {
  return path.split('.').reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), object)
}
/** 按点分路径写值，中间缺的对象补上。 */
function set(object, path, value) {
  const keys = path.split('.'), last = keys.pop()
  let target = object
  for (const key of keys) {
    if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {}
    target = target[key]
  }
  target[last] = value
}
const versionOf = (content, previous) => createHash('sha256').update(JSON.stringify([content, previous])).digest('hex').slice(0, 16)

/** 配置页用到的密钥：哪些名字、各给哪家、做什么用。名字来自配置，用户改过 apiKeyEnv 也照样对得上。
 * @param {object} config 完整配置。
 * @returns {{name:string,providers:string[],uses:('asr'|'ocr')[]}[]} 每把密钥一项，按第一次出现的顺序。
 */
export function keyUsage(config) {
  const rows = new Map()
  const add = (name, provider, use) => {
    if (!name) return
    const row = rows.get(name) ?? { name, providers: [], uses: [] }
    if (!row.providers.includes(provider)) row.providers.push(provider)
    if (!row.uses.includes(use)) row.uses.push(use)
    rows.set(name, row)
  }
  for (const [id, label] of Object.entries(CLOUD_ASR)) add(config.asr[id]?.apiKeyEnv, label, 'asr')
  for (const [id, label] of Object.entries(OCR_CLOUD)) add(config.ocr.cloud[id]?.keyEnv, label, 'ocr')
  return [...rows.values()]
}

/** 检查一把要保存的密钥，返回给用户的原因和代码；没问题返回 undefined。原因里不带值。 */
function keyProblem(value) {
  if (!/^[\x21-\x7e]+$/.test(value)) return { code: 'key_ascii', message: '密钥只能包含可见的 ASCII 字符，请删除空格和中文' }
  return undefined
}

/** 校验一组待保存/移除的密钥（MCP 密钥文件与 DSH 自有凭据共用）：空值表示不改，未列入允许集合或含非法字符时按名记入 errors。 */
function checkSecretEntries(allowedNames, values, unset, errors) {
  const map = values && typeof values === 'object' && !Array.isArray(values) ? values : {}
  for (const name of [...Object.keys(map), ...unset]) if (!allowedNames.has(name)) errors[name] = { code: 'unknown_key', message: '配置页不管理该字段' }
  const cleaned = {}
  for (const [name, value] of Object.entries(map)) {
    if (errors[name]) continue
    if (typeof value !== 'string') {
      errors[name] = { code: 'key_ascii', message: '密钥必须是可见的 ASCII 字符组成的文本' }
      continue
    }
    const trimmed = value.trim()
    if (trimmed === '') continue
    const problem = keyProblem(trimmed)
    if (problem) errors[name] = problem
    else cleaned[name] = trimmed
  }
  return cleaned
}

/** 建配置页的读写器。
 * @param {{home:string,env:object,Schema:object,cordis?:object,readCloud?:(config:object)=>Promise<object>,writeDshKeys?:(ops:{set:Object<string,string>,unset:string[]})=>Promise<void>,platform?:string,arch?:string}} options 主目录、环境变量、schemastery、DSH 配置里这个插件的覆盖，DSH 入口读取模型页与写入自有凭据的函数，以及页面上 capabilities 按哪个系统和处理器算（默认本进程的）。
 * @returns {{read:Function,save:Function,restore:Function,resolved:Function}} 读写器；resolved 给宿主自己用，返回按文件现状解析的完整配置，不经接口回给页面。
 */
export function createSettings({ home, env, Schema, cordis = {}, readCloud, writeDshKeys, platform = process.platform, arch = process.arch }) {
  const resolve = (raw, shared) => resolveLookConfig(overlayConfig(raw, cordis, shared.file), { Schema, home, env, dataDir: shared.dataDir, file: shared.file })
  function validateWrite(raw, shared) {
    const config = resolve(raw, shared)
    // 共享文件还必须能被不加载 Cordis 配置的 MCP 入口独立读取。
    return Object.keys(cordis).length ? resolveLookConfig(raw, { Schema, home, env, dataDir: shared.dataDir, file: shared.file }) : config
  }
  // overlayConfig 先把 cordis 的旧写法换成现在的字段再合并，覆盖了哪些字段也按换过的看：旧的 ocr.layout.preference 覆盖 ocr.layout.runLocation。
  const cordisLayer = upgradeLegacyConfig(cordis)
  const overridden = EDITABLE.filter(path => get(cordisLayer, path) !== undefined)

  /** 读文件原文；没有文件当作空。 */
  async function text(file) {
    try { return await readFile(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return ''; throw error }
  }

  const readCurrent = file => readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })

  async function configuration() {
    const shared = sharedConfigLocation({ home, env })
    // 只有取得原文后才能备份和恢复。无法读取时保留磁盘上的两个文件。
    const content = await readCurrent(shared.file)
    try {
      shared.raw = content === undefined ? {} : parseConfig(content, shared.file)
      return { shared, config: resolve(shared.raw, shared), content }
    } catch (error) {
      if (error.code !== 'bad_config') throw error
      return { shared, invalid: error.message, issue: error.issue, content }
    }
  }

  async function snapshot() {
    const { shared, config, invalid, issue, content } = await configuration()
    const previous = await text(shared.file + '.prev')
    const page = { file: shared.file, version: versionOf(content, previous), hasPrevious: previous !== '',
      invalid, readOnly: invalid !== undefined, config, shared, content }
    if (page.readOnly) return { ...page, issue }
    // 密钥文件读不了（比如权限不对）时页面照常打开：各家写成无法读取，keysError 是文件系统的错误码。
    let stored, keysError
    try { stored = await loadKeys(config.keysFile) }
    catch (error) { if (error.code !== 'bad_config') throw error; keysError = error.cause?.code ?? 'UNKNOWN' }
    const cloud = readCloud && await readCloud(config).catch(() => unavailableCloud(config, '无法读取 DSH 模型页'))
    return {
      ...page, ignoredFields: config.ignoredFields,
      capabilities: hostCapabilities(platform, arch),
      values: Object.fromEntries(EDITABLE.map(path => [path, get(config, path)])), overridden,
      keysFile: config.keysFile,
      keys: keyUsage(config).map(row => ({ ...row, configured: Boolean(stored?.get(row.name)?.trim()) })),
      ...(keysError ? { keysError } : {}),
      ...(cloud ? { cloud } : {}),
      fileCloud: readFileCloud(config, stored),
    }
  }
  const visible = ({ config, shared, content, ...rest }) => Object.defineProperty(rest, RESOLVED_CONFIG, { value: config })

  /** 配置文件共用一个锁，锁目录不随两个入口各自的 cache.dir 覆盖改变。 */
  async function mutate(work) {
    const { shared, config } = await configuration()
    // 文件损坏时仅用默认的锁等待时间，不创建媒体服务或读取凭据。
    const cache = (config ?? resolve({}, shared)).cache
    const io = createIo({ cache: { ...cache, dir: shared.dataDir } })
    return io.withLock('settings', undefined, work)
  }

  /** 逐项检查要改的字段，原因按字段放进 errors；每项单独套在当前文件上校验，报错不会张冠李戴。 */
  function checkChanges(current, changes, errors) {
    for (const [path, value] of Object.entries(changes)) {
      if (!EDITABLE.includes(path)) { errors[path] = { code: 'not_editable', message: `配置页不能修改 ${path}` }; continue }
      if (overridden.includes(path)) { errors[path] = { code: 'overridden', message: `${path} 由 DSH 配置覆盖，请在 DSH 的配置中修改` }; continue }
      const raw = structuredClone(current.shared.raw)
      set(raw, path, value)
      try { validateWrite(raw, current.shared) }
      catch (error) { if (error.code !== 'bad_config') throw error; errors[path] = { code: 'invalid', message: error.message } }
    }
  }

  // 发布失败时保留原文件和上一版。发布成功后才替换备份。
  async function publish(current, content) {
    const file = current.shared.file
    if (current.content === undefined) return atomicWrite(file, content)
    const staged = file + '.' + randomUUID() + '.prev'
    await atomicWrite(staged, current.content)
    try { await atomicWrite(file, content) }
    catch (error) { await rm(staged, { force: true }); throw error }
    try { await rename(staged, file + '.prev') }
    catch (error) { await rename(staged, file); throw error }
  }

  /** 改写密钥文件里指定的名字，其他行和注释原样保留；文件权限 600。 */
  async function writeKeys(file, cleaned, unset) {
    const touched = new Set([...Object.keys(cleaned), ...unset])
    if (!touched.size) return
    const kept = (await text(file)).split('\n').filter(line => {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
      return !(match && touched.has(match[1]))
    })
    while (kept.length && kept.at(-1) === '') kept.pop()
    const lines = [...kept, ...Object.entries(cleaned).map(([name, value]) => `${name}=${value}`)]
    await atomicWrite(file, lines.length ? lines.join('\n') + '\n' : '')
  }

  return {
    /** @returns {Promise<object>} 页面要的值、版本、覆盖、密钥状态（不含值）、两种密钥来源下的云端状态（cloud 只在 DSH 入口有，fileCloud 总有）和配置文件有没有错。 */
    async read() { return visible(await snapshot()) },

    /** 工具只接受通过校验的配置。 */
    async resolved() {
      const shared = await readSharedConfig({ home, env })
      return resolve(shared.raw, shared)
    },

    /** 一次保存页面上的修改和密钥。有一项不合格就什么都不写，原因按字段或密钥名放在报错的 errors 里。
     * @param {{changes?:object,version:string,keys?:{set?:Object<string,string>,unset?:string[]},dshKeys?:{set?:Object<string,string>,unset?:string[]},force?:boolean}} request 点分路径到新值、读到的版本、MCP 与 DSH 自有凭据的修改；force 为 true 时不核对版本（覆盖保存）。
     * @returns {Promise<object>} 保存后的状态。
     */
    async save({ changes = {}, version, keys = {}, dshKeys = {}, force = false }, published, withConsent = write => write()) {
      return mutate(async () => {
        const current = await snapshot()
        if (current.readOnly) throw new LookError('bad_config', '配置文件无效，修复或恢复上一版后才能保存')
        if (!force && version !== current.version) throw new LookError('conflict', '配置文件已在其他位置修改')
        if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new LookError('bad_config', '修改内容必须是对象')
        const unset = Array.isArray(keys.unset) ? keys.unset : []
        if (!dshKeys || typeof dshKeys !== 'object' || Array.isArray(dshKeys)
          || (dshKeys.set !== undefined && (!dshKeys.set || typeof dshKeys.set !== 'object' || Array.isArray(dshKeys.set)))
          || (dshKeys.unset !== undefined && (!Array.isArray(dshKeys.unset) || dshKeys.unset.some(name => typeof name !== 'string')))) {
          throw new LookError('bad_config', 'DSH 密钥修改格式无效')
        }
        const dshUnset = dshKeys.unset ?? []
        const errors = {}
        checkChanges(current, changes, errors)
        const social = Object.keys(changes).filter(path => path.startsWith('web.social.') && !errors[path])
        if (social.length && await outdatedMcp(current.shared.dataDir)) {
          for (const path of social) errors[path] = { code: 'mcp_outdated', message: MCP_OUTDATED }
        }
        const cleaned = checkSecretEntries(new Set(current.keys.map(row => row.name)), keys.set ?? {}, unset, errors)
        const ownNames = new Set((current.cloud?.asr ?? []).filter(row => row.kind === 'own' && row.credential).map(row => row.credential))
        const cleanedDshKeys = checkSecretEntries(ownNames, dshKeys.set ?? {}, dshUnset, errors)
        if (Object.keys(errors).length) throw Object.assign(new LookError('bad_config', `有 ${Object.keys(errors).length} 处需要修改`), { errors })
        if (current.keysError && (Object.keys(cleaned).length || unset.length)) throw new LookError('bad_config', `密钥文件 ${current.keysFile} 无法读取（${current.keysError}），不能保存密钥`)
        const touchedDsh = new Set([...Object.keys(cleanedDshKeys), ...dshUnset])
        if (touchedDsh.size) {
          const ownUnavailable = (current.cloud?.asr ?? []).some(row => row.kind === 'own' && touchedDsh.has(row.credential) && row.state === 'unavailable')
          if (typeof writeDshKeys !== 'function' || ownUnavailable) throw new LookError('bad_config', 'DSH 凭据服务不可用，无法保存密钥')
        }
        const raw = structuredClone(current.shared.raw)
        for (const [path, value] of Object.entries(changes)) {
          if (path.endsWith('.model') && current.values[path] !== value) {
            const group = path.slice(0, -'.model'.length)
            const entry = get(raw, group)
            const asr = group.startsWith('asr.')
            const rate = asr ? 'yuanPerMinute' : 'yuanPerPage'
            if (entry && Object.hasOwn(entry, rate)) {
              const old = current.values[path]
              if (asr) {
                entry.models ??= {}
                entry.models[old] = { yuanPerMinute: entry[rate], ...entry.models[old] }
              } else {
                entry.prices ??= {}
                entry.prices[old] ??= entry[rate]
              }
              delete entry[rate]
            }
          }
          set(raw, path, value)
        }
        // ocr.layout.preference、dsh.keys 和直接写在 ocr.layout 下的 LightOnOCR-3 字段是旧写法，保存配置时去掉；LightOnOCR-3 的字段挪进 ocr.layout.lighton，生效的值不变。
        if (Object.hasOwn(changes, 'ocr.layout.runLocation') && raw.ocr?.layout) delete raw.ocr.layout.preference
        let strippedLegacy = false
        if (raw.dsh && typeof raw.dsh === 'object' && !Array.isArray(raw.dsh) && Object.hasOwn(raw.dsh, 'keys')) {
          delete raw.dsh.keys
          if (!Object.keys(raw.dsh).length) delete raw.dsh
          strippedLegacy = true
        }
        const configChanged = Object.keys(changes).length > 0 || strippedLegacy
        if (configChanged && raw.ocr?.layout) raw.ocr.layout = groupLayoutFields(raw.ocr.layout)
        if (configChanged) {
          try { validateWrite(raw, current.shared) }
          catch (error) {
            if (error.code !== 'bad_config') throw error
            const first = Object.keys(changes)[0]
            throw first ? Object.assign(error, { errors: { [first]: { code: 'invalid', message: error.message } } }) : error
          }
        }
        // 查询模型状态期间，其他会话可能已回答上传询问，或有人手动修改了配置文件。
        let wrote = false
        const write = async saveConsent => {
          const file = current.shared.file
          const latest = versionOf(await readCurrent(file), await text(file + '.prev'))
          if (latest !== current.version) throw new LookError('conflict', '配置文件或上一版已更改。请重新载入后再试。')
          if (touchedDsh.size) await writeDshKeys({ set: cleanedDshKeys, unset: dshUnset })
          try {
            await writeKeys(current.keysFile, cleaned, unset)
            // 配置保存成功后才放宽上传许可。中途失败时，许可只会比原来更严。
            await saveConsent?.('local')
            if (configChanged) {
              await publish(current, JSON.stringify(raw, null, 2) + '\n')
              wrote = true
            }
            await saveConsent?.('allow')
          } catch (error) {
            if (!touchedDsh.size) throw error
            throw new LookError('bad_config', 'DSH 凭据已更新，设置文件保存失败，请重试')
          }
        }
        try {
          await withConsent(write)
        } catch (error) {
          // 配置已经写入时仍要重新加载，否则运行中的设置与文件不一致。
          if (wrote) published?.()
          throw error
        }
        published?.()
        return visible(await snapshot())
      })
    },

    /** 用 config.json.prev 换回上一版，上一版本身也要能通过校验。 @returns {Promise<object>} 换回后的状态。 */
    async restore({ version } = {}, published) {
      return mutate(async () => {
        const current = await snapshot()
        const previous = await text(current.shared.file + '.prev')
        const conflict = () => new LookError('conflict', '配置文件或上一版已更改。请重新载入后再试。')
        if (version !== current.version || version !== versionOf(current.content, previous)) throw conflict()
        if (previous === '') throw new LookError('not_found', '没有上一版可以恢复')
        const raw = parseConfig(previous, current.shared.file + '.prev')
        const candidate = validateWrite(raw, current.shared)
        // 0.4.0 遇到未知字段会拒绝启动。配置页不从备份中自动写入新版专用字段。
        if (candidate.ignoredFields.length || Object.hasOwn(raw, 'defaultDeniedPathExceptions')) {
          throw new LookError('manual_config', '上一版包含旧版不支持的配置项。请先更新 DSH 插件和 MCP 入口，再手动恢复配置文件。')
        }
        if (raw.web && Object.hasOwn(raw.web, 'social') && await outdatedMcp(current.shared.dataDir)) {
          throw new LookError('mcp_outdated', MCP_OUTDATED)
        }
        // 模型页的状态查询可能耗时较长。发布前再次核对文件，避免覆盖编辑器在此期间保存的修改。
        const latest = await readCurrent(current.shared.file)
        if (latest !== current.content) throw conflict()
        await publish(current, previous)
        published?.()
        return visible(await snapshot())
      })
    },
  }
}
