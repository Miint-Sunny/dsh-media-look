/** 两个入口共用的模型速度记录。OCR 按页、转写按分钟保存毫秒数。 */
import {readFile} from 'node:fs/promises'
import {atomicWrite} from '../io.js'

export function createSpeed({file, samples, withLock}) {
  let serial = Promise.resolve()
  async function load() {
    let raw
    try { raw = await readFile(file, 'utf8') }
    catch (error) { if (error.code === 'ENOENT') return { rows:{}, notes:[] }; throw error }
    try {
      const data = JSON.parse(raw)
      if (data.version !== 1 || !data.rows || Array.isArray(data.rows) || typeof data.rows !== 'object') throw Error()
      for (const row of Object.values(data.rows)) if (!Array.isArray(row) || row.some(n=>!Number.isFinite(n)||n<0)) throw Error()
      return { rows:data.rows, notes:[] }
    } catch { return {rows:{}, notes:['本机速度记录已损坏，按首次运行重新估计。']} }
  }
  const key = (engine,model) => JSON.stringify([engine,model])
  return {
    async estimate(engine,model,units) {
      const {rows,notes} = await load()
      const values = (rows[key(engine,model)] ?? []).slice(-samples).sort((a,b)=>a-b)
      if (!values.length) return {seconds:undefined,notes}
      const middle = Math.floor(values.length/2)
      const median = values.length%2 ? values[middle] : (values[middle-1]+values[middle])/2
      return {seconds:median*units/1000,notes}
    },
    async record({engine,model,ms,units=1},signal) {
      if (!Number.isFinite(ms)||ms<0||!Number.isFinite(units)||units<=0) return
      const write = async () => {
        const {rows} = await load(), name = key(engine,model)
        rows[name] = [...(rows[name] ?? []), ms/units].slice(-samples)
        await atomicWrite(file, JSON.stringify({version:1,rows}))
      }
      if (withLock) return withLock('speed-records',signal,write)
      const job = serial.then(write); serial = job.catch(()=>{}); return job
    },
  }
}
