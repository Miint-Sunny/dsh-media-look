/** media look 在 DSH 宿主上的接口：配置页读写配置和密钥，卡片查运行中的进度。
 * 挂在 DSH 的 /api 下（connection.fetch）：DSH 先做登录、Host/Origin 和账户所有者检查，这里再只收 Host 是本机地址的请求，
 * 经隧道或远程访问来的请求一律拒绝。请求体最多 64 KB；回给页面的报错只有代码和中文说明，不带堆栈和密钥。
 */
import { LookError } from './look/errors.js'
import { RESOLVED_CONFIG } from './look/settings.js'

const MAX_BODY_BYTES = 64 * 1024
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })

/** Host 是不是本机地址：localhost、127.x.x.x 或 [::1]。 */
function loopback(request) {
  let hostname
  try { hostname = new URL(`http://${request.headers.get('host') ?? ''}`).hostname } catch { return false }
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
}

/** 读 JSON 请求体，超过上限或不是 JSON 时给出带状态码的错误。 */
async function bodyOf(request) {
  const tooLarge = () => Object.assign(new LookError('too_large', '请求体超过 64 KB'), { status: 413 })
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) throw tooLarge()
  const text = await request.text()
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw tooLarge()
  try { return JSON.parse(text) } catch { throw Object.assign(new LookError('bad_config', '请求体不是有效的 JSON'), { status: 400 }) }
}

/** 报错转成回给页面的 JSON；不是 LookError 的只说内部错误，原因写进 DSH 日志。 */
function failure(error, logger) {
  if (error instanceof LookError) {
    const status = error.status ?? (error.code === 'conflict' ? 409 : error.code === 'not_found' ? 404 : 400)
    return json({ ok: false, code: error.code, message: error.message, ...(error.errors ? { errors: error.errors } : {}) }, status)
  }
  logger.warn(`media-look：配置页接口出错：${error.message}`)
  return json({ ok: false, code: 'internal', message: '内部错误，详情见 DSH 日志' }, 500)
}

/** 注册配置页和卡片的接口；路由随注册它的 Cordis 作用域一起移除。
 * @param {object} connection DSH 的 ctx.connection。
 * @param {{settings:object,status:()=>Promise<object>,progress:(callId:string)=>object,openFile:(which:'config'|'sources')=>Promise<void>,saved:(request:object)=>object,logger:object}} deps
 *   settings 是 createSettings 的读写器；status 给页面的运行状态；progress 按调用 id 查进度；openFile 用系统默认的文本编辑器打开 config.json 或视频来源清单；
 *   saved 在保存成功后安排 DSH 重新加载插件，并返回给页面的生效说明；logger 写 DSH 日志。
 * @returns {void}
 */
export function registerRoutes(connection, { settings, status, progress, openFile, saved, logger }) {
  const route = (name, methods, handle) => connection.fetch.register({
    path: `/api/media-look.${name}`, methods, requestBody: 'buffered',
    fetch: async request => {
      if (!loopback(request)) return json({ ok: false, code: 'denied', message: '只接受本机的请求' }, 403)
      try { return json({ ok: true, ...(await handle(request)) }) } catch (error) { return failure(error, logger) }
    },
  })
  // 写入成功即作废先前请求的探测权限。通常的 GET 仍只读取一次模型页。
  let revision = 0, writing = 0
  const readStatus = (page, version) => status(page[RESOLVED_CONFIG], () => !writing && version === revision)
  async function appliedPage(write, request) {
    // 写盘与备份切换期间暂停探测。成功即作废旧快照，无须等待模型列表返回。
    let page, version, applied, scheduled = false
    const published = () => {
      if (scheduled) return
      version = ++revision
      applied = saved(request)
      scheduled = true
    }
    writing++
    try {
      page = await write(published)
      published()
    } catch (error) {
      if (!scheduled) throw error
      logger.warn('media-look：配置已写入，未能重新读取配置。')
      return { applied, snapshotWarning: true }
    } finally { writing-- }
    try { return { ...page, applied, status: await readStatus(page, version) } }
    catch {
      logger.warn('media-look：配置已保存，运行状态刷新失败。')
      return { ...page, applied, statusWarning: true }
    }
  }
  route('settings', ['GET'], async () => {
    const version = revision
    const page = await settings.read()
    return { ...page, status: await readStatus(page, version) }
  })
  route('save', ['POST'], async request => {
    const body = await bodyOf(request)
    return appliedPage(published => settings.save({ changes: body?.changes ?? {}, version: body?.version, keys: body?.keys ?? {}, dshKeys: body?.dshKeys ?? {}, force: body?.force === true }, published), body ?? {})
  })
  route('restore', ['POST'], async request => {
    const body = await bodyOf(request)
    return appliedPage(published => settings.restore({ version: body?.version }, published), { changes: { restored: true } })
  })
  route('open', ['POST'], async request => {
    const which = (await bodyOf(request))?.file ?? 'config'
    if (which !== 'config' && which !== 'sources') throw Object.assign(new LookError('bad_config', 'file 只能是 config 或 sources'), { status: 400 })
    await openFile(which)
    return {}
  })
  route('progress', ['GET'], async request => progress(new URL(request.url).searchParams.get('callId') ?? ''))
}
