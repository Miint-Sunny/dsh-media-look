/** 网页请求地址守卫；DNS 的全部答案通过检查后，只交出一个固定的连接地址。 */
import { lookup as dnsLookup } from 'node:dns'
import { isIP } from 'node:net'
import { LookError } from '../errors.js'

/** 存档仅保留常见的公开分页、语言和主题参数，其他参数无法判断用途。 */
export function publicArchiveQuery(url) {
  return [...url.searchParams].every(([name,value]) => {
    if (/^(?:page|p|id)$/i.test(name)) return /^\d{1,10}$/.test(value)
    if (/^(?:lang|locale)$/i.test(name)) return /^[a-z]{2,3}(?:[-_][a-z]{2})?$/i.test(value)
    return name === 'topic' && /^[a-z]{1,24}$/.test(value)
  })
}

/** 名字像凭据的查询参数：视频来源清单把这种参数去掉。 */
export const SENSITIVE_PARAM = /token|key|sig|session|code|auth|password/i

const privateV4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([address, bits]) => [ipv4Number(address), bits])

/** 判断地址是否可以直接从公网访问；IPv4-mapped 和标准 NAT64 使用内嵌 IPv4 的规则。
 * @param {string} ip IPv4 或 IPv6 字面量，不接受作用域标识符。
 * @returns {boolean} 公网地址为 true，私有、保留及无效地址为 false。
 */
export function isPublicAddress(ip) {
  const family = isIP(ip)
  if (family === 4) {
    const number = ipv4Number(ip)
    return !privateV4.some(([base, bits]) => number >>> (32 - bits) === base >>> (32 - bits))
  }
  if (family !== 6 || ip.includes('%')) return false
  const number = ipv6Number(ip)
  if (number >> 32n === 0xffffn || number >> 32n === (0x64ff9bn << 64n)) {
    const tail = Number(number & 0xffffffffn)
    return isPublicAddress([tail >>> 24, tail >>> 16 & 255, tail >>> 8 & 255, tail & 255].join('.'))
  }
  // 只放行 global-unicast；特殊用途、文档和 6to4 范围不能作为直接请求的目的地。
  return number >> 125n === 1n
    && number >> 105n !== 0x100080n
    && number >> 96n !== 0x20010db8n
    && number >> 112n !== 0x2002n
    && number >> 108n !== 0x3fff0n
}

/** 检查 URL 的协议、凭据、端口和 localhost；IP/DNS 检查由 createLookup 完成。
 * @param {string} text 请求网址。
 * @param {{allowedPorts:number[]}} options 可连接的端口。
 * @returns {URL} 规范化的 HTTP(S) 网址；不合格时抛 blocked_url。
 */
export function checkUrl(text, { allowedPorts }) {
  let url
  try { url = new URL(text) } catch { throw blocked('网址无效') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw blocked('只允许 HTTP 和 HTTPS 网页')
  if (url.username || url.password) throw blocked('网址不能包含用户名或密码')
  if (isLocalhost(url.hostname)) throw blocked('不能访问 localhost')
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (!allowedPorts.includes(port)) throw blocked('目标端口未在 web.allowedPorts 中允许')
  return url
}

/** 创建 Node lookup；它也接受 IP 字面量，调用方必须在连接前显式调用以免 Node 跳过守卫。
 * Fake IP（Clash、sing-box、Xray 等代理的 TUN 模式）的答案里有 198.18.0.0/15 的地址时，只连其中第一个：同时返回的 IPv6 答案是各家网段不同的假地址（2001:2::/48、fc00::/18、fdfe:dcba:9876::/64 等），既不检查也不连接。其余情况下任一答案是私有或保留地址就整个拒绝。
 * @param {{lookup?:Function,allowFakeIpRange?:boolean,isAllowed?:(ip:string)=>boolean}} options DNS 查询、Fake IP 开关和地址策略；测试可只放行回环。
 * @returns {Function} Node callback lookup，all 为 true 时也只返回第一个检查过的地址。
 */
export function createLookup({ lookup = dnsLookup, allowFakeIpRange = true, isAllowed = isPublicAddress } = {}) {
  return (hostname, options, callback) => {
    const host = hostname.replace(/^\[|\]$/g, '')
    const family = isIP(host)
    // 假地址只认 DNS 答案、不认字面量。IPv4 是 198.18.0.0/15；只有 IPv6 答案时认测试网段 2001:2::/48。
    const fakeV4 = ip => !family && isIP(ip) === 4 && /^198\.(18|19)\./.test(ip)
    const fakeV6 = ip => !family && isIP(ip) === 6 && !ip.includes('%') && ipv6Number(ip) >> 80n === 0x200100020000n
    const done = (error, answers) => {
      if (error) return callback(Object.assign(new LookError('fetch_failed', '网页主机名解析失败'), { webReason: 'network_error' }))
      if (!answers.length) return callback(Object.assign(new LookError('fetch_failed', '网页主机名没有可连接的地址'), { webReason: 'network_error' }))
      if (!allowFakeIpRange && answers.some(({ address }) => fakeV4(address) || fakeV6(address))) {
        return callback(blocked('域名解析到 Fake IP 网段 198.18.0.0/15 或 2001:2::/48。使用 Clash、sing-box 等代理的 Fake IP 模式时可开启 web.allowFakeIpRange。'))
      }
      const fakeAnswer = answers.find(({ address }) => fakeV4(address))
      const checked = fakeAnswer ? answers.filter(({ address }) => isIP(address) !== 6) : answers
      if (checked.some(({ address }) => !isIP(address) || !isAllowed(address) && !fakeV4(address) && !fakeV6(address))) {
        return callback(blocked('目标包含私有或保留地址'))
      }
      const first = fakeAnswer ?? checked[0]
      if (options?.all) callback(null, [first])
      else callback(null, first.address, first.family)
    }
    if (isLocalhost(host)) return callback(blocked('不能访问 localhost'))
    if (family) return done(null, [{ address: host, family }])
    lookup(host, { all: true, verbatim: true }, done)
  }
}

function blocked(reason) { return new LookError('blocked_url', `安全限制：${reason}`) }
function isLocalhost(host) {
  const normalized = host.toLowerCase().replace(/\.$/, '')
  return normalized === 'localhost' || normalized.endsWith('.localhost')
}
function ipv4Number(ip) { return ip.split('.').reduce((number, part) => (number * 256 + Number(part)), 0) >>> 0 }
function ipv6Number(ip) {
  let text = ip
  if (text.includes('.')) {
    const colon = text.lastIndexOf(':')
    const tail = ipv4Number(text.slice(colon + 1))
    text = `${text.slice(0, colon)}:${(tail >>> 16).toString(16)}:${(tail & 65535).toString(16)}`
  }
  const [left, right] = text.split('::')
  const head = left ? left.split(':') : []
  const end = right ? right.split(':') : []
  const words = right === undefined ? head : [...head, ...Array(8 - head.length - end.length).fill('0'), ...end]
  return words.reduce((number, word) => number * 65536n + BigInt(`0x${word}`), 0n)
}
