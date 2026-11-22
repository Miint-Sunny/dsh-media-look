/** 两个入口共用的模型速度记录。OCR 按页、转写按分钟保存毫秒数；rows 之外的 runs 记每个引擎和模型的累计记录次数，truncated 记其中结果被截断的次数（出现过才有），两者都不参与估时；截断率是 truncated 除以 runs。 */
import {readFile} from 'node:fs/promises'
import {atomicWrite} from '../io.js'

export function createSpeed({file, samples, withLock}) {
  let serial = Promise.resolve()
  async function load() {
    let raw
    try { raw = await readFile(file, 'utf8') }
    catch (error) { if (error.code === 'ENOENT') return { rows:{}, runs:{}, truncated:{}, notes:[] }; throw error }
    try {
      const data = JSON.parse(raw)
      if (data.version !== 1 || !data.rows || Array.isArray(data.rows) || typeof data.rows !== 'object') throw Error()
      for (const row of Object.values(data.rows)) if (!Array.isArray(row) || row.some(n=>!Number.isFinite(n)||n<0)) throw Error()
      const counts = name => {
        const value = data[name] ?? {}
        if (Array.isArray(value) || typeof value !== 'object' || Object.values(value).some(n=>!Number.isInteger(n)||n<1)) throw Error()
        return value
      }
      return { rows:data.rows, runs:counts('runs'), truncated:counts('truncated'), notes:[] }
    } catch { return {rows:{}, runs:{}, truncated:{}, notes:['本机速度记录已损坏，按首次运行重新估计。']} }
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
    async record({engine,model,ms,units=1,truncated=false},signal) {
      if (!Number.isFinite(ms)||ms<0||!Number.isFinite(units)||units<=0) return
      const write = async () => {
        const {rows,runs,truncated:cuts} = await load(), name = key(engine,model)
        rows[name] = [...(rows[name] ?? []), ms/units].slice(-samples)
        runs[name] = (runs[name] ?? 0) + 1
        if (truncated === true) cuts[name] = (cuts[name] ?? 0) + 1
        await atomicWrite(file, JSON.stringify({version:1,rows,runs,...(Object.keys(cuts).length?{truncated:cuts}:{})}))
      }
      if (withLock) return withLock('speed-records',signal,write)
      const job = serial.then(write); serial = job.catch(()=>{}); return job
    },
  }
}
