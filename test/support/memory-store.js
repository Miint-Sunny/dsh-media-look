/** 测试专用存储；无磁盘、网络、真实时钟依赖。 */
export class MemoryStore {
  rows = new Map()
  async read(key) { return this.rows.get(key) }
  async write(key, value) { this.rows.set(key, value) }
  async remove(key) { this.rows.delete(key) }
  async list() { return [...this.rows].map(([key, text]) => ({ key, text })) }
}
