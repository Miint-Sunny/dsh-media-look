/** 检查卡片用的预设结果：要联网、OCR 或云端密钥才有的状态，在这里直接给出。只在 tools/execute 里拦下面列出的
 * （工具，目标）组合，用真实工具的 render 和 presentationMeta 生成结果；其他调用照常交给真插件。只用于临时 profile。 */
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'

export const name = 'look-stub'
export const inject = ['tools', 'attachments']

function gradientPng(width, height, tint) {
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const at = y * (width * 3 + 1)
    for (let x = 0; x < width; x++) rows.set([(x * 255 / width) | 0, (y * 255 / height) | 0, tint], at + 1 + x * 3)
  }
  const chunk = (tag, data) => {
    const body = Buffer.concat([Buffer.from(tag), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')) }, { once: true })
})

export async function apply(ctx) {
  const { toDshFailure } = await import(pathToFileURL(process.env.MEDIA_LOOK_REPO + '/lib/look/render.js').href)
  const home = homedir()
  const refs = await ctx.attachments.saveImages([160, 60, 220].map((tint, index) => ({ data: new Uint8Array(gradientPng(640, 360, tint)), mediaType: 'image/png', name: `fixture-${index}.png` })))
  const image = (ref, label, anchor) => ({ label, anchor, width: ref.width, height: ref.height, mimeType: ref.mediaType, attachment: ref })
  const WX = 'https://example.com/articles/demo'
  const page = { steps: [{ rung: 'direct', state: 'failed', reason: 'challenge', ms: 300 }, { rung: 'cookie', state: 'skipped', reason: 'no_cookie', ms: 0 }, { rung: 'chrome', state: 'ok', ms: 2100 }], fetchedAt: Date.now() - 60000, notes: [], cache: { minutes: 60, hit: false } }
  const webLines = ['读取方式：无头 Chrome', '直接请求：返回验证页，未获取正文', '使用 Cookie 副本请求：未登记该网站的 Cookie 副本', `抓取时间：${new Date().toISOString()}`]
  const CANNED = {
    [`look ${WX}`]: () => ({ kind: 'web', title: '【网页】示例应用发布说明｜示例网站｜约 600 字', lines: webLines, material: ['目录\nsec1 正文\nsec2 测试版本功能\nsec3 下载和反馈'], images: [], next: [`look_zoom(target='${WX}', at='sec2')`, `look_zoom(target='${WX}', at='img2')`, `look_find(target='${WX}', query='…')`], elapsedMs: 2400,
      ui: { ...page, toc: [{ anchor: 'sec1', label: '正文' }, { anchor: 'sec2', label: '测试版本功能' }, { anchor: 'sec3', label: '下载和反馈' }], figures: [{ anchor: 'img1', where: 'sec1', label: '' }, { anchor: 'img2', where: 'sec2', label: '设置页截图' }, { anchor: 'img3', where: 'sec3', label: '' }], unread: { chars: 1200, from: 'sec3' } } }),
    [`look_find ${WX}`]: () => ({ kind: 'web', title: '【网页】示例应用发布说明｜示例网站｜约 600 字', lines: [...webLines, '找到 2 处「WebDav」，最多返回 8 处。'], material: ['[sec2] ……支持 WebDav 同步……'], images: [], next: [`look_zoom(target='${WX}', at='sec2')`], elapsedMs: 120,
      ui: { ...page, cache: { minutes: 60, hit: true }, hits: { query: 'WebDav', items: [{ anchor: 'sec2', text: '……示例应用支持 WebDav 同步……' }, { anchor: 'sec3', text: '……示例设置包含 WebDav 地址……' }] } } }),
    [`look_fetch ${WX}`]: () => ({ kind: 'web', title: '【网页已保存】示例应用发布说明', lines: [...webLines, 'Markdown 已保存到 …'], material: [], images: [], next: [], elapsedMs: 3200,
      ui: { ...page, files: [{ path: `${home}/Documents/notes/demo-article.md`, role: 'markdown', cached: false, bytes: 3170 }, { path: `${home}/Documents/notes/demo-article.png`, role: 'screenshot', cached: false, bytes: 1153434 }] } }),
    'look https://www.bilibili.com/video/BV1AbCdEf123': () => ({ kind: 'media', title: '【视频】12:00｜1280×720｜有声音｜24 MB', lines: ['电池供电：转写优先使用云端 mimo，本机 moss 作为备用（本机转写耗电较多）', '文字由 mimo（云端）转写', '本次向 MiMo 上传 12.00 分钟音频，转写估算 0.1000 元。', '文字过长，只返回了前面部分，还有 8000 字未返回'], material: ['文件名：BV1AbCdEf123.mp4'],
      images: [image(refs[0], '画面宫格 1，每格印着时间', '0:00-4:00'), image(refs[1], '画面宫格 2，每格印着时间', '4:00-8:00'), image(refs[2], '画面宫格 3，每格印着时间', '8:00-12:00')],
      next: ["看某一段的画面和文字：look_zoom(target='https://www.bilibili.com/video/BV1AbCdEf123', at='4:00-4:30')", "找某句话或某个词在哪：look_find(target='https://www.bilibili.com/video/BV1AbCdEf123', query='…')"], elapsedMs: 38000, partial: true, ui: { cost: { yuan: 0.1000 } } }),
    'look_find ~/Downloads/合同.pdf': () => ({ kind: 'pending', title: '【后台运行中】', lines: ['已处理 50 秒（识别文字 26/38 页），尚未完成，任务在后台继续。', '稍后用相同参数再次调用 look_find 以获取结果。'], images: [], next: ["再次调用 look_find(target='~/Downloads/合同.pdf', …相同参数)"], elapsedMs: 50000, ui: { progress: { stage: 'ocr', done: 26, total: 38 } } }),
    'look https://example.com/restricted/demo': () => ({ kind: 'error', code: 'fetch_failed', title: '【查看失败】', lines: ['直接请求：HTTP 403；使用 Cookie 副本请求：未登记该网站的 Cookie 副本；无头 Chrome：需要登录；Ego 浏览器：该网站未获准使用 Ego，或 Ego 命令不存在；网页存档：网站限制访问，不使用存档绕过。可以请用户将页面另存为 PDF 或截图后提供；需要登录的网站，可在 web.cookies 中登记 Cookie 副本。'], images: [], next: [], elapsedMs: 4100,
      ui: { steps: [{ rung: 'direct', state: 'failed', reason: 'http_403', status: 403, ms: 420 }, { rung: 'cookie', state: 'skipped', reason: 'no_cookie', ms: 0 }, { rung: 'chrome', state: 'failed', reason: 'login', status: 200, ms: 3500 }, { rung: 'ego', state: 'skipped', reason: 'ego_disabled', ms: 0 }, { rung: 'archive', state: 'skipped', reason: 'archive_access_restricted', ms: 0 }] } }),
    'look ~/Documents/季度汇报.key': () => ({ kind: 'error', code: 'needs_permission', title: '【查看失败】', lines: ['.key 文件需由 Keynote 导出，但系统未授权 DeepSeek Harness 控制 Keynote（错误 -1743）。'], images: [], next: [], elapsedMs: 900 }),
    'look_find ~/Downloads/扫描件.pdf': () => ({ kind: 'error', code: 'no_power_no_network', title: '【查看失败】', lines: ['电池供电且离线，已暂停文字识别。'], images: [], next: [], elapsedMs: 30 }),
  }
  ctx.on('tools/execute', async (exec, next) => {
    const key = `${exec.name} ${exec.arguments?.target}`
    if (key === 'look ~/Movies/long-talk.mov') { try { await wait(60000, exec.signal) } catch { /* 停止后照真实工具的路径交回：DSH 把这次调用记成 ABORTED。 */ } return next() }
    const make = CANNED[key]
    if (!make) return next()
    const tool = ctx.tools.get(exec.name)
    const value = make()
    return toDshFailure({ isError: false, value, content: tool.output.render(exec.arguments, value), meta: tool.output.presentationMeta(exec.arguments, value) })
  })
}
