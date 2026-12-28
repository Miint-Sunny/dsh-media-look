/** 按内容和阶段参数缓存；存储和时钟可独立注入。 */
import { createHash } from 'node:crypto'

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value

/** 生成与字段排列无关的阶段缓存键。
 * @param {string} sha256 媒体内容哈希。
 * @param {string} stage 阶段名。
 * @param {object} params 影响结果的引擎和参数。
 * @returns {string} 安全的十六进制文件名。
 */
export function cacheKey(sha256, stage, params) { return createHash('sha256').update(JSON.stringify(canonical({ sha256, stage, params }))).digest('hex') }

/** 选择过期和最旧的文件组，容量包括导出文件。
 * @param {object[]} records 文件组的 key、bytes 和 modifiedAt。
 * @param {object} policy 时钟、容量、过期阈值和本次正在写的组。
 * @returns {string[]} 可删除的组名。
 */
export function pruneRecords(records, { now, ttlMs, maxBytes, protectedKeys = [] }) {
  const protectedSet = new Set(protectedKeys), remove = [], keep = []
  for (const r of records) {
    if (!protectedSet.has(r.key) && now - r.modifiedAt >= ttlMs) remove.push(r.key)
    else keep.push(r)
  }
  let size = keep.reduce((n, r) => n + r.bytes, 0)
  for (const r of keep.sort((a, b) => a.modifiedAt - b.modifiedAt)) {
    if (size <= maxBytes) break
    if (!protectedSet.has(r.key)) { remove.push(r.key); size -= r.bytes }
  }
  if (size > maxBytes) throw Error('当前结果超过缓存容量（配置项 cache.maxGB）；调高上限后重试')
  return remove
}

function validRecord(record) {
  return record?.version === 1 && Number.isFinite(record.createdAt)
}

/** 只缓存完整阶段结果；失败请求可复用已经完成的其他分段。
 * 写入后回收：距上次回收不足 pruneIntervalMs 时不回收，一次调用里的多次写入只回收一次。
 */
export class Cache {
  constructor({ store, now, ttlMs, maxBytes, pruneIntervalMs = 0 }) { Object.assign(this, { store, now, ttlMs, maxBytes, pruneIntervalMs, prunedAt: -Infinity }) }
  async get(key) {
    const text = await this.store.read(key)
    if (text === undefined) return undefined
    let record
    try { record = JSON.parse(text) } catch { await this.store.remove(key); return undefined }
    if (!validRecord(record) || this.now() - record.createdAt >= this.ttlMs) { await this.store.remove(key); return undefined }
    return record.value
  }
  async put(key, value) {
    const text = JSON.stringify({ version: 1, createdAt: this.now(), value })
    if (Buffer.byteLength(text) > this.maxBytes) throw Error('单项结果超过缓存容量（配置项 cache.maxGB）；调高上限后重试')
    await this.store.write(key, text)
    if (this.now() - this.prunedAt >= this.pruneIntervalMs) await this.prune()
  }
  /** 删除已失效的阶段结果。 */
  async remove(key) { await this.store.remove(key) }
  async remember(key, produce, force = false) {
    const existing = force ? undefined : await this.get(key)
    if (existing !== undefined) return existing
    const value = await produce()
    await this.put(key, value)
    return value
  }
  async prune() {
    this.prunedAt = this.now()
    if (this.store.pruneArtifacts) return this.store.pruneArtifacts({ now: this.now(), ttlMs: this.ttlMs, maxBytes: this.maxBytes })
    const rows = []
    for (const row of await this.store.list()) {
      let r; try { r = JSON.parse(row.text) } catch { await this.store.remove(row.key); continue }
      if (!validRecord(r) || this.now() - r.createdAt >= this.ttlMs) { await this.store.remove(row.key); continue }
      rows.push({ ...row, createdAt: r.createdAt, bytes: Buffer.byteLength(row.text) })
    }
    rows.sort((a, b) => a.createdAt - b.createdAt)
    let size = rows.reduce((n, row) => n + row.bytes, 0)
    for (const row of rows) { if (size <= this.maxBytes) break; await this.store.remove(row.key); size -= row.bytes }
  }
}
