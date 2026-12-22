/** 两个入口共用网页依赖组装；网络在调用时才启动，关闭时取消全部在途工作。 */
import { join } from 'node:path'
import { createIo, FileStore } from '../../io.js'
import { LookError } from '../errors.js'
import { createLookup } from './address.js'
import { createFetcher } from './fetch.js'
import { createChrome } from './chrome.js'
import { startGuardProxy } from './proxy.js'
import { createEgo } from './ego.js'
import { createLadder } from './ladder.js'
import { createSiteMemory } from './sites.js'
import { createWeb } from './index.js'
import { createArchive } from './archive.js'
import { createSocial } from './social.js'
/** @param {{config:object,cache:object,io:object,sharp:Function,run:Function,tmpDir:string,now?:Function,lookup?:Function,launch?:Function}} options 两入口已有的配置和存储；lookup、launch 可在离线集成测试注入。微博、小红书读取的停止记录、限速计数和锁放在数据目录（config.dataDir）下，不随缓存目录变，清缓存也不清它们；配置里没有 dataDir（测试直接用 createConfig 的结果）时放在缓存目录下。
 * @returns {object} 四个网页操作及可重复调用的 close。
 */
export function createWebRuntime({ config, cache, io, sharp, loadSharp, run, tmpDir, now = Date.now, lookup = createLookup({ allowFakeIpRange: config.web.allowFakeIpRange }), launch }) {
  const controller = new AbortController(), inFlight = new Set()
  const fetcher = createFetcher({ config, lookup })
  const chrome = createChrome({ config, launch, tmpRoot: tmpDir, proxy: options => startGuardProxy({ ...options, lookup }) })
  const siteMemory = createSiteMemory({ store: new FileStore(join(io.root, 'web-sites')), now, days: config.web.siteMemoryDays })
  const ego = createEgo()
  const archive = createArchive({ config, fetcher, store: new FileStore(join(io.root, 'web-archive')), now, withLock: io.withLock })
  // 和配置页的锁一样放在数据目录：两个入口各自改了 cache.dir 也共用同一份记录和同一把锁。
  const dataDir = config.dataDir ?? io.root
  const dataLock = createIo({ ...config, cache: { ...config.cache, dir: dataDir } }).withLock
  const social = createSocial({ config, fetcher, chrome, store: new FileStore(join(dataDir, 'web-social')), withLock: dataLock, now })
  const ladder = createLadder({ config, fetcher, chrome, ego, siteMemory, archive, social, now })
  const web = createWeb({ config, ladder, fetcher, chrome, social, cache, io, sharp, loadSharp, run, tmpDir, now })
  let closing
  function invoke(method, args, scope = {}) {
    if (controller.signal.aborted) return Promise.reject(new LookError('fetch_failed', '网页服务已关闭'))
    const signal = scope.signal ? AbortSignal.any([scope.signal, controller.signal]) : controller.signal
    const job = Promise.resolve().then(() => web[method](...args, { ...scope, signal }))
    inFlight.add(job)
    job.then(() => inFlight.delete(job), () => inFlight.delete(job))
    return job
  }
  return {
    look: (url, args, scope) => invoke('look', [url, args], scope),
    zoom: (url, anchor, args, scope) => invoke('zoom', [url, anchor, args], scope),
    find: (url, query, args, scope) => invoke('find', [url, query, args], scope),
    fetch: (url, args, scope) => invoke('fetch', [url, args], scope),
    close() {
      if (!closing) {
        controller.abort(new LookError('fetch_failed', '网页服务已关闭'))
        closing = Promise.allSettled([chrome.close(), ...inFlight]).then(() => {})
      }
      return closing
    },
  }
}
