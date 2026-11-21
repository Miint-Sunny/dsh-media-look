/** 到期清理的调度：入口加载后在后台跑第一轮，之后按间隔重复；同一时间只跑一轮，工具调用不等清理。
 * 第一轮推迟 STARTUP_DELAY_MS：DSH 的插件共用一个进程，清理遍历目录的文件操作会和其他插件的启动争用同一个线程池。
 */
const STARTUP_DELAY_MS = 30_000

/** 开始到期清理。
 * @param {{label:string,work:()=>Promise<unknown>,startupOnly?:boolean}[]} steps 按顺序执行的清理；startupOnly 的只在实际执行的第一轮执行。单步失败只写警告，不影响后面的步骤。
 * @param {object} options intervalMs 两轮之间的毫秒数；warn 接收警告文字。
 * @returns {{stop:()=>Promise<void>}} stop 停止调度并等待正在执行的一轮结束。
 */
export function startMaintenance(steps, { intervalMs, warn }) {
  let running, stopped = false, first = true
  const round = () => {
    if (running || stopped) return
    const startup = first
    first = false
    running = (async () => {
      for (const { label, work, startupOnly } of steps) {
        if (stopped) return
        if (startupOnly && !startup) continue
        try { await work() } catch (error) { if (!stopped) warn(`${label}失败：${error.message}`) }
      }
    })().finally(() => { running = undefined })
  }
  const initial = setTimeout(round, STARTUP_DELAY_MS)
  const timer = setInterval(round, intervalMs)
  initial.unref(); timer.unref()
  return {
    async stop() {
      stopped = true
      clearTimeout(initial); clearInterval(timer)
      await running
    },
  }
}
