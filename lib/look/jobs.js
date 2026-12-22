/** 任务表：同一个键只跑一份；等不到结果就先回「进行中」，任务在后台继续，下次调用接上。 */

/** 建任务表。结果默认在完成后保留 keepMs，随后自动释放；retainResult=false 时完成结果只交付给本次等待者，时效由调用方缓存管理。保留期内的失败只报告一次就清掉，下次调用重跑。
 * 任务拿到 report(progress)，「进行中」的结果带上最近一次报告的进度。
 * @param {{keepMs:number,now?:()=>number}} options 结果保留时长和可注入的时钟。
 * @returns {{run:(key:string,task:(report:(progress:object)=>void)=>Promise<any>,options:{waitMs:number,signal?:AbortSignal,retainResult?:boolean,validateResult?:Function})=>Promise<{state:'done',value:any}|{state:'pending',elapsedMs:number,progress?:object}|{state:'failed',error:Error}>,peek:(key:string)=>{elapsedMs:number,progress?:object}|undefined,busy:()=>boolean}} 任务表；peek 读还没做完的任务的进度，做完或没有这个任务时是 undefined；busy 说有没有还在后台跑的任务。
 */
export function createJobs({ keepMs, now = Date.now }) {
  const entries = new Map()
  let running = 0

  function remove(key, entry) {
    clearTimeout(entry.expiryTimer)
    if (entries.get(key) === entry) entries.delete(key)
  }

  function expireLater(key, entry) {
    const remainingMs = keepMs - (now() - entry.finishedAt)
    entry.expiryTimer = setTimeout(() => {
      if (now() - entry.finishedAt > keepMs) remove(key, entry)
      else expireLater(key, entry)
    }, Math.min(remainingMs + 1, 2 ** 31 - 1))
    entry.expiryTimer.unref?.()
  }

  function start(key, task) {
    const entry = { startedAt: now(), settled: false, controller: new AbortController(), waiters: 0, background: false }
    running++
    const report = progress => { entry.progress = progress }
    const finish = outcome => {
      Object.assign(entry, { settled: true, finishedAt: now(), outcome })
      running--
      if (entries.get(key) === entry) expireLater(key, entry)
    }
    entry.promise = Promise.resolve().then(() => task(report, entry.controller.signal)).then(
      value => finish({ state: 'done', value }),
      error => finish({ state: 'failed', error }),
    )
    entries.set(key, entry)
    return entry
  }

  function take(key, entry, retainResult) {
    if (!retainResult || entry.outcome.state === 'failed') remove(key, entry)
    return entry.outcome
  }

  return {
    busy() {
      return running > 0
    },
    peek(key) {
      const entry = entries.get(key)
      if (!entry || entry.settled) return undefined
      return { elapsedMs: now() - entry.startedAt, ...(entry.progress ? { progress: entry.progress } : {}) }
    },
    async run(key, task, { waitMs, retainResult = true, validateResult, signal }) {
      signal?.throwIfAborted()
      let entry = entries.get(key)
      if (entry?.settled && now() - entry.finishedAt > keepMs) {
        remove(key, entry)
        entry = undefined
      }
      if (entry?.settled && entry.outcome.state === 'done' && validateResult) {
        const valid = await validateResult(entry.outcome.value)
        // 校验期间另一调用可能已开始新任务，不能移除它或重复启动。
        if (!valid) remove(key, entry)
        entry = entries.get(key)
      }
      signal?.throwIfAborted()
      entry ??= start(key, task)
      if (entry.settled) return take(key, entry, retainResult)
      let timer, abort, cancelled = false, last = false
      entry.waiters++
      const waited = new Promise((resolve, reject) => {
        timer = setTimeout(resolve, waitMs)
        timer.unref?.()
        abort = () => {
          cancelled = true
          entry.waiters--
          if (!entry.waiters && !entry.settled && !entry.background) {
            last = true
            remove(key, entry)
            entry.controller.abort(signal.reason)
          }
          reject(signal.reason)
        }
        signal?.addEventListener('abort', abort, { once: true })
      })
      try {
        await Promise.race([entry.promise, waited])
        signal?.throwIfAborted()
        if (entry.settled) return take(key, entry, retainResult)
        entry.background = true
        return { state: 'pending', elapsedMs: now() - entry.startedAt, ...(entry.progress ? { progress: entry.progress } : {}) }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (!cancelled) entry.waiters--
        // 最后一位等待者负责等本次写入回滚完，其他等待者取消时直接返回。
        if (last) await entry.promise
      }
    },
  }
}
