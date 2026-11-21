/** 电源和网络状态：电源供电或电池供电，云端地址通不通。结果按 router.environmentCacheSeconds 缓存。 */

/** 建环境探测器。
 * router.power 不是 auto 时直接用它；auto 时读 pmset，输出里有 'Battery Power' 算用电池，无电池信息时按电源供电处理。
 * @param {{run:(command:string,args:string[])=>Promise<{stdout:string}>,fetch?:Function,now?:()=>number,config:object}} options 子进程、fetch、时钟和完整配置。
 * @returns {{power:()=>Promise<'ac'|'battery'>,online:(url:string)=>Promise<boolean>}} 探测器。
 */
export function createEnvironment({ run, fetch = globalThis.fetch, now = Date.now, config, platform = process.platform }) {
  const ttl = config.router.environmentCacheSeconds * 1000
  let power
  const networks = new Map()
  return {
    async power() {
      if (config.router.power !== 'auto') return config.router.power
      if (platform !== 'darwin') return 'ac'
      if (power && now() - power.at < ttl) return power.value
      let value = 'ac'
      try {
        const { stdout } = await run('/usr/bin/pmset', ['-g', 'batt'])
        if (stdout.includes("'Battery Power'")) value = 'battery'
      } catch {
        // pmset 不可用时，按电源供电选择路由。
      }
      power = { at: now(), value }
      return value
    },
    async online(url) {
      const origin = new URL(url).origin
      const cached = networks.get(origin)
      if (cached && now() - cached.at < ttl) return cached.value
      let value = true
      try {
        await fetch(origin, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(config.router.networkTimeoutMs) })
      } catch {
        // 连不上、DNS 失败或超时都算没网；收到任何 HTTP 状态码都算有网。
        value = false
      }
      networks.set(origin, { at: now(), value })
      return value
    },
  }
}
