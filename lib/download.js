/** yt-dlp 下载登记与观看后保留策略，只拥有自己下载的文件。 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, relative, sep } from 'node:path'
import { cacheKey } from './cache.js'
import { formatAnchor } from './look/anchor.js'
import { LookError } from './look/errors.js'

/** 只接受配置主机上的 HTTPS 链接，保留哔哩哔哩分 P 参数。
 * @param {string} input 原始链接。
 * @param {string[]} hosts 允许的主机名。
 * @returns {string} 无追踪参数的链接。
 */
export function normalizeDownloadUrl(input, hosts) {
  let url; try { url = new URL(input) } catch { throw Error('下载链接无效') }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.includes(url.hostname)) throw Error('下载链接必须是 HTTPS 地址，且主机在 download.allowedHosts 中')
  if (url.hostname.endsWith('bilibili.com')) {
    if (!/^\/video\/(?:BV[A-Za-z0-9]+|av\d+)\/?$/.test(url.pathname)) throw Error('只接受哔哩哔哩视频页面链接')
    const part = url.searchParams.get('p'); url.search = ''
    if (part) { if (!/^\d+$/.test(part) || Number(part) < 1) throw Error('分 P 参数无效'); url.searchParams.set('p', part) }
  }
  url.hash = ''
  return url.href
}

// 续读片段只在宿主内匹配，同一链接的其他下载不能替代指定的文件。联网前会去掉片段。
const downloadId = input => /^#media-look-download=([a-zA-Z0-9-]+)$/.exec(new URL(input).hash)?.[1]

/** 按调用意图或标题提示选择清晰度，不调用分类模型；audio 只下载音频，不选清晰度。
 * @param {string} focus auto、speech、visual 或 audio。
 * @param {object} metadata 视频元信息。
 * @param {object} config 下载配置。
 * @returns {{height:number|null,audio?:true,reason:string}} 目标高度（只下载音频时为 null）和依据。
 */
export function chooseDownloadHeight(focus, metadata, config) {
  if (!['auto', 'speech', 'visual', 'audio'].includes(focus)) throw Error('focus 必须为 auto、speech、visual 或 audio')
  if (focus === 'audio') return { height: null, audio: true, reason: '调用者明确选择只下载音频' }
  const speech = focus === 'speech' || focus === 'auto' && /访谈|采访|播客|讲座|interview|podcast/i.test(metadata.title)
  return { height: speech ? config.speechHeight : config.visualHeight, reason: focus === 'auto' ? speech ? '标题表明以语音为主' : '未判定为访谈，保留更多画面细节' : '调用者明确选择' }
}

function validRecord(item) {
  if (typeof item?.id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(item.id) || !['downloading', 'ready'].includes(item.status) ||
      typeof item.url !== 'string' || !Number.isFinite(item.createdAt) || item.expiresAt !== null && !Number.isFinite(item.expiresAt) ||
      !Number.isFinite(item.reservedBytes) || item.reservedBytes < 0) return false
  if (item.sourceUrl !== undefined && typeof item.sourceUrl !== 'string') return false
  if (item.aliases !== undefined && (!Array.isArray(item.aliases) || item.aliases.some(url => typeof url !== 'string'))) return false
  return item.status !== 'ready' || typeof item.path === 'string' && Number.isFinite(item.sizeBytes) && item.sizeBytes > 0 &&
    ['dev', 'ino', 'size', 'mtimeMs'].every(key => Number.isFinite(item.identity?.[key]))
}

const outside = rel => rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)

/** 下载记录用于所有权、占用和到期清理，不作为长期收藏库。 */
export class DownloadManager {
  /** 本进程正在下载或使用的记录和各自的占用数，到期清理跳过它们。 */
  active = new Map()
  constructor({ config, io, store, now, makeId = randomUUID }) { Object.assign(this, { config, io, store, now, makeId }) }
  async holding(id, work) {
    this.active.set(id, (this.active.get(id) ?? 0) + 1)
    try { return await work() }
    finally {
      const left = this.active.get(id) - 1
      if (left) this.active.set(id, left); else this.active.delete(id)
    }
  }
  get needsInit() { return Boolean(this.io.verifyRoot?.realPath && !this.io.verifyRoot.realPath()) }
  rootError() { return new LookError('unavailable', `无法使用下载目录 ${this.io.root}。请检查 download.dir 和目录权限。`) }
  async read() {
    if (this.needsInit) throw this.rootError()
    await this.io.verifyRoot?.()
    const text = await this.store.read('downloads')
    if (text === undefined) return { version: 1, records: [] }
    let value
    try { value = JSON.parse(text) } catch { /* 与格式错误使用同一条修复提示。 */ }
    if (value?.version !== 1 || !Array.isArray(value.records) || !value.records.every(validRecord)) {
      const path = this.store.path?.('downloads') ?? 'downloads.json'
      throw new LookError('unavailable', `下载记录文件已损坏，无法下载或清理。请修复 ${path} 后重试。`)
    }
    return value
  }
  async change(fn) {
    return this.io.withLock('downloads-index', undefined, async () => { const data = await this.read(); const result = await fn(data.records); await this.io.verifyRoot?.(); await this.store.write('downloads', JSON.stringify(data)); return result })
  }
  async lookup(path) {
    // 工具传入真实路径，下载登记保留配置路径。两者都不包含此文件时，不读取下载登记。
    const root = this.io.root
    if (root) {
      const real = this.io.verifyRoot?.realPath?.() ?? root
      const rel = relative(real, path)
      if (!outside(rel)) path = join(root, rel)
      else if (outside(relative(root, path))) return
    }
    return (await this.read()).records.find(record => record.status === 'ready' && record.path === path)
  }
  /** 按链接复用已完成且仍有效的下载，不探测网址或重新下载。
   * 当前模型不能看图时自动下载的音频，只在 textOnly 为真或链接指定了该次下载时返回：能看图的调用需要画面。 */
  async lookupUrl(input, { textOnly = false } = {}) {
    const url = normalizeDownloadUrl(input, this.config.download.allowedHosts)
    const id = downloadId(input)
    if (this.needsInit) return
    for (const record of (await this.read()).records.toReversed()) {
      if (id ? record.id !== id : record.textOnly && !textOnly) continue
      if (record.status !== 'ready' || record.url !== url && record.sourceUrl !== url && !record.aliases?.includes(url)) continue
      if (record.expiresAt != null && record.expiresAt <= this.now()) continue
      if (await this.io.sameFile(record) && (record.expiresAt == null || record.expiresAt > this.now())) return record
    }
  }
  async plan(args, signal) {
    if (this.config.offlineOnly) throw Error('已开启“仅本地处理”，不联网下载')
    const c = this.config.download, url = normalizeDownloadUrl(args.url, c.allowedHosts)
    let focus = args.textOnly ? 'audio' : args.focus ?? 'auto', metadata
    try { metadata = await this.io.metadata(url, signal, { audio: focus === 'audio' }) }
    catch (error) {
      // 有些视频没有单独的音频流，改为下载低清晰度视频。
      if (!args.textOnly || !/Requested format is not available/i.test(error.message)) throw error
      focus = 'speech'
      metadata = await this.io.metadata(url, signal)
    }
    const choice = chooseDownloadHeight(focus, metadata, c)
    if (!Number.isFinite(metadata.durationSec) || metadata.durationSec <= 0 || metadata.isLive) throw Error('不支持直播或未知时长的视频下载')
    const clock = formatAnchor({ kind: 'time', start: Math.round(metadata.durationSec) })
    if (choice.audio && metadata.durationSec > c.maxAudioMinutes * 60)
      throw Error(`视频时长 ${clock}，超过音频下载时长上限 ${c.maxAudioMinutes} 分钟（配置项 download.maxAudioMinutes）；调高上限后重试`)
    if (!choice.audio && metadata.durationSec > c.maxDurationMinutes * 60)
      throw Error(`视频时长 ${clock}，超过下载时长上限 ${c.maxDurationMinutes} 分钟（配置项 download.maxDurationMinutes）；调高上限后重试${metadata.durationSec <= c.maxAudioMinutes * 60 ? `；仅需语音内容时，调用 look_fetch 并设置 focus='audio'，只下载音频（上限 ${c.maxAudioMinutes} 分钟）` : ''}`)
    // 只下载音频时没有估算就按 128 kbps 算。
    const estimatedBytes = choice.audio ? metadata.estimates?.audio ?? metadata.durationSec * 16000 : metadata.estimates?.[choice.height] ?? metadata.estimatedBytes ?? c.maxFileMB * 1e6
    if (!Number.isFinite(estimatedBytes) || estimatedBytes <= 0) throw Error('无法估计视频大小，未下载')
    if (estimatedBytes > c.maxFileMB * 1e6)
      throw Error(`${choice.audio ? '音频' : '视频'}预计 ${Math.ceil(estimatedBytes / 1e6)} MB，超过下载大小上限 ${c.maxFileMB} MB（配置项 download.maxFileMB）；调高上限后重试${choice.height > c.speechHeight ? `；或调用 look_fetch 并设置 focus='speech'，下载 ${c.speechHeight}p 版本` : ''}`)
    return { url: normalizeDownloadUrl(metadata.url ?? url, c.allowedHosts), title: metadata.title, durationSec: metadata.durationSec, estimatedBytes, ...choice }
  }
  async download(args, scope = {}) {
    if (!args.dryRun && !this.config.offlineOnly && this.needsInit) {
      try { await this.io.initialize() }
      catch { throw this.rootError() }
    }
    if (args.reuse && !args.dryRun) return this.forLook(args, scope)
    const run = async () => {
      const plan = await this.plan(args, scope.signal)
      if (args.dryRun) return { plan, cookie: await this.io.cookieSource(plan.url) }
      return this.saveDownload(args, plan, scope)
    }
    return this.io.withCookieSession ? this.io.withCookieSession(run) : run()
  }
  // The input lock coalesces metadata requests. Short links can resolve to the same video,
  // so the second lock owns the ready-record check and download for the resolved URL.
  async forLook(args, scope) {
    const source = normalizeDownloadUrl(args.url, this.config.download.allowedHosts)
    const locked = (stage, url, signal, work) => this.io.withLock(cacheKey('', stage, { url }), signal, work,
      { waitMs: Math.max(this.config.cache.lockWaitSeconds, 2 * this.config.download.timeoutSeconds) * 1000 })
    const hit = record => ({ reused: true, path: record.path, sizeBytes: record.sizeBytes, url: record.url, title: record.title })
    return locked('look-source', source, scope.signal, async sourceSignal => {
      const existing = await this.lookupUrl(args.url, args)
      if (existing) return hit(existing)
      if (downloadId(args.url)) throw Error('指定的下载文件已失效，请用原链接重新下载。')
      const run = async () => {
        scope.progress?.({ stage: 'download' })
        const plan = await this.plan(args, sourceSignal)
        return locked('look-video', plan.url, sourceSignal, async signal => {
          const record = await this.lookupUrl(plan.url, args)
          if (!record) return this.saveDownload(args, plan, { ...scope, signal })
          if (source !== record.url && source !== record.sourceUrl) {
            await this.change(records => {
              const current = records.find(item => item.id === record.id)
              if (current && !current.aliases?.includes(source)) (current.aliases ??= []).push(source)
            })
          }
          return hit(record)
        })
      }
      return this.io.withCookieSession ? this.io.withCookieSession(run) : run()
    })
  }
  async saveDownload(args, plan, scope) {
    const record = { id: this.makeId(), url: plan.url, sourceUrl: normalizeDownloadUrl(args.url, this.config.download.allowedHosts), status: 'downloading', createdAt: this.now(), expiresAt: this.now() + this.config.download.timeoutSeconds * 1000, reservedBytes: this.config.download.maxFileMB * 1e6, ...(args.textOnly && plan.audio ? { textOnly: true } : {}) }
    await this.change(records => {
      const total = records.reduce((n,r)=>n+(r.sizeBytes??r.reservedBytes??0),0)
      if (total + record.reservedBytes > this.config.download.maxTotalGB * 1e9) throw Error('下载目录剩余容量不足。每个新下载按 download.maxFileMB 预留空间，总上限为 download.maxTotalGB；请调高总上限或等待到期清理')
      records.push(record)
    })
    return this.holding(record.id, () => this.fetchInto(record, plan, scope))
  }
  /** 下载到登记的目录并改为可用；失败时删除不完整的文件和登记。 */
  async fetchInto(record, plan, scope) {
    try {
      return await this.io.withLock('download-' + record.id, scope.signal, async () => {
        const file = await this.io.download(record, plan.height, scope.signal, { audio: plan.audio === true })
        if (file.sizeBytes > this.config.download.maxFileMB * 1e6) { await this.io.remove({ ...record, ...file }); throw Error('下载的文件超过大小上限（配置项 download.maxFileMB），已删除；调高上限后重试') }
        const ready = { ...record, ...file, title: plan.title, status: 'ready', viewedAt: null, expiresAt: this.now() + this.retentionMs(), ...(plan.audio ? { audio: true } : {}) }
        await this.change(records => {
          const total = records.filter(r => r.id !== record.id).reduce((n, r) => n + (r.sizeBytes ?? r.reservedBytes ?? 0), 0)
          if (total + ready.sizeBytes > this.config.download.maxTotalGB * 1e9) throw Error('下载目录超过总容量上限（配置项 download.maxTotalGB），本次下载已删除；调高上限后重试')
          records[records.findIndex(r => r.id === record.id)] = ready
        })
        return { path: ready.path, url: ready.url, title: plan.title, durationSec: plan.durationSec, height: plan.height, ...(plan.audio ? { audio: true, reference: `${record.sourceUrl}#media-look-download=${record.id}` } : {}), sizeBytes: ready.sizeBytes, retention: `下载的${plan.audio ? '音频' : '视频'}保留 ${this.config.download.retentionHours} 小时，从下载完成或最近一次完整处理起算。`, linkRecordDestination: '待用户决定' }
      })
    } catch (error) {
      await this.io.removeIncomplete?.(record)
      await this.change(records => { const i=records.findIndex(r=>r.id===record.id); if(i>=0) records.splice(i,1) })
      throw error
    }
  }
  retentionMs() { return this.config.download.retentionHours * 3600000 }
  /** 完整处理后把到期时间顺延到此刻起的保留时长，不会提前。 @param {string} path 插件下载文件的路径。 @returns {Promise<void>} */
  async markViewed(path) {
    await this.change(records => {
      const item = records.find(r => r.status === 'ready' && r.path === path)
      if (!item) return
      item.viewedAt = this.now()
      item.expiresAt = Math.max(item.expiresAt ?? 0, item.viewedAt + this.retentionMs())
    })
  }
  /** 使用期间不会被到期清理；几次调用可以同时使用同一个下载。 */
  async use(record, signal, work) {
    return this.io.withLock('download-' + record.id, signal, async () => {
      const current = await this.lookup(record.path)
      if (!current || current.id !== record.id) throw Error('下载的文件已到期，请重新下载')
      if (!await this.io.sameFile(current)) throw Error('下载的文件已发生变化，未读取。请重新下载')
      return this.holding(record.id, work)
    }, { mode: 'shared' })
  }
  /** 删除到期的下载，并去掉文件已经不在的登记；正在使用的跳过。
   * @returns {Promise<{removedUrls:string[],warnings:string[]}>} 去掉的登记和没能处理的原因。
   */
  async cleanup() {
    const removedUrls = [], warnings = []
    if (this.needsInit) return { removedUrls, warnings }
    const expired = record => record.expiresAt != null && record.expiresAt <= this.now()
    for (const record of (await this.read()).records) {
      if (this.active.has(record.id)) continue
      try {
        if (!expired(record) && !(record.status === 'ready' && await this.io.missing(record))) continue
        await this.io.withLock('download-' + record.id, undefined, async () => this.change(async records => {
          const index = records.findIndex(r => r.id === record.id), current = records[index]
          if (!current) return
          if (current.status === 'ready' && await this.io.missing(current)) { records.splice(index, 1); removedUrls.push(current.url); return }
          if (!expired(current)) return
          if (current.status === 'ready') {
            if (!await this.io.sameFile(current)) { warnings.push('下载文件已发生变化，未自动删除：' + current.url); return }
            await this.io.remove(current)
          } else await this.io.removeIncomplete(current)
          records.splice(index, 1); removedUrls.push(current.url)
        }), { waitMs: 0, mode: 'exclusive' })
      } catch (error) { if (!/等待超时/.test(error.message)) warnings.push('视频到期清理失败：' + record.url) }
    }
    return { removedUrls, warnings }
  }
}
