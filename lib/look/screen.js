/** 屏幕和窗口的截图：look(target="screen") 截主屏，screen:2 截第二块显示器，window 列出窗口，window:3 截第 3 个窗口。
 * 截图用系统的 screencapture，窗口和显示器清单用 osascript 的 JavaScript 调 CoreGraphics；不安装依赖。
 * 截图保存到缓存并返回会话模型。后续文字识别与版面解析默认只用本机。
 */
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { platformError } from './capabilities.js'
import { outputRootCheck } from './paths.js'
import { LookError } from './errors.js'
import { pruneExpiredGroups } from '../owned-directory.js'
import { loadImage, overview } from './image.js'

const SCRIPT = fileURLToPath(new URL('./screen.jxa.js', import.meta.url))
const NAME = /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MB = 1024 * 1024

/** 两个入口可能使用不同的缓存目录。旧目录中的截图仍按截图处理。 */
export function isScreenCapture(path, cacheDir) {
  if (path.startsWith(join(cacheDir, 'screens') + sep)) return true
  const group = dirname(path)
  return basename(path).toLowerCase() === 'screenshot.png' && NAME.test(basename(group).toLowerCase()) &&
    basename(dirname(group)).toLowerCase() === 'screens'
}

/** 识别屏幕和窗口的目标写法；不是这几种写法时返回 undefined，按本机路径继续解析。
 * @param {string} target 调用方给的 target。
 * @returns {{kind:'screen'|'windows'|'window',display?:number,index?:number}|undefined} 目标说明。
 */
export function parseScreenTarget(target) {
  const text = String(target ?? '').trim()
  let match
  if (text === 'screen') return { kind: 'screen', display: 1 }
  if ((match = /^screen:([1-9]\d*)$/.exec(text))) return { kind: 'screen', display: Number(match[1]) }
  if (text === 'window') return { kind: 'windows' }
  if ((match = /^window:([1-9]\d*)$/.exec(text))) return { kind: 'window', index: Number(match[1]) }
  return undefined
}

/** 截图的缓存目录：每次截图一个子目录，超过保留期由 cleanup 删除；只清理本模块命名的目录，不跟随符号链接。
 * @param {{dir:string,ttlMs:number,now?:()=>number}} options 目录、保留时长和可注入的时钟。
 * @returns {{dir:string,path:()=>Promise<string>,cleanup:()=>Promise<void>,verifyRoot:Function}} 存储器；入口用 paths.js 的 prepareOutputRoots 建好 dir，path 给出下一次截图要写入的文件路径。
 */
export function createScreenStore({ dir, ttlMs, now = Date.now }) {
  const verifyRoot = outputRootCheck(dir)
  async function path() {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await verifyRoot()
    const group = join(dir, `${now()}-${randomUUID()}`)
    await mkdir(group, { recursive: true, mode: 0o700 })
    return join(group, 'screenshot.png')
  }
  async function cleanup() {
    try { await verifyRoot() }
    catch (error) {
      if (['ENOENT', 'ENOTDIR', 'outside_roots'].includes(error.code)) return
      throw error
    }
    return pruneExpiredGroups(dir, { name: NAME, ttlMs, now })
  }

  return { dir, path, cleanup, verifyRoot }
}

/** 建屏幕和窗口的读取服务。
 * @param {{config:object,run:Function,store:object,sharp:Function}} options 配置、注入的子进程、截图存储器和 sharp。
 * @returns {{look:(spec:object,args:{images:boolean,signal?:object})=>Promise<object>}} look 的实现；屏幕和窗口目标只有 look。
 */
export function createScreen({ config, run, store, sharp, loadSharp, platform = process.platform }) {
  const disabled = () => new LookError('bad_config', '已关闭「允许查看屏幕和窗口」。在 DSH「插件」页的 media look 配置中开启，或在 config.json 中将 look.screen.enabled 设为 true。')

  /** 缺少屏幕录制权限时，截图只有桌面背景，也读取不到其他应用的窗口标题。 */
  const denied = () => Object.assign(new LookError('needs_permission',
    '缺少屏幕录制权限，无法截取屏幕或读取窗口标题。在「系统设置 → 隐私与安全性 → 屏幕与系统录音」中为运行 media look 的应用开启权限（DSH 入口为 DeepSeek Harness；MCP 入口为启动 MCP 客户端的应用，例如终端），然后重新打开该应用并重试。'), { screen: true })

  /** 有没有屏幕录制权限：先看系统的授权查询（screen.jxa.js 的 screenCapture）；查询答否或不可用时，能读到其他应用的窗口标题也算有（没有权限时系统不给其他进程的窗口标题）。 */
  const screenAllowed = value => value.screenCapture === true || value.windows.some(window => window.pid !== value.self && typeof window.name === 'string')

  async function state(signal) {
    signal?.throwIfAborted()
    const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', SCRIPT, 'state'], {signal})
    signal?.throwIfAborted()
    const value = JSON.parse(stdout)
    if (!value || !Array.isArray(value.displays) || !Array.isArray(value.windows)) throw new LookError('unsupported', '无法读取屏幕状态，osascript 返回了无法解析的结果。')
    return { ...value, allowed: screenAllowed(value) }
  }

  /** 截图并保存进缓存；失败时删除留下的目录。 */
  async function capture(args, signal) {
    const file = await store.path()
    try {
      await run('/usr/sbin/screencapture', ['-x', '-t', 'png', ...args, file], { signal })
      const info = await lstat(file).catch(() => undefined)
      if (!info?.isFile() || info.size === 0) throw new LookError('unsupported', '截图失败：screencapture 没有生成文件。')
      if (info.size > config.look.image.maxInputMB * MB) throw new LookError('too_large', '截图超过图片大小上限（配置项 look.image.maxInputMB）。')
    } catch (error) {
      await rm(join(file, '..'), { recursive: true, force: true }).catch(() => {})
      throw error
    }
    const loaded = await loadImage({ realPath: file }, { sharp, loadSharp, run, tmpDir: store.dir, image: config.look.image })
    return { file, loaded }
  }

  /** 概览走现有图片流程：缩放、长图分段都由 overview 处理；标题按目标和尺寸写，route 决定卡片「读取方式」显示屏幕截图（screen）还是窗口截图（window）。 */
  async function shotResult(kind, route, headline, describe, { file, loaded }, images, signal) {
    const next = [
      `look_zoom(target=${JSON.stringify(file)}, at='@0.5,0,0.5,0.5') 放大右上四分之一，坐标为 0 到 1 的 x、y、宽、高`,
      `look_find(target=${JSON.stringify(file)}, query="关键词") 在本机搜索截图中的文字`,
    ]
    const base = {
      kind: 'image', title: `【${kind}】${headline}｜${loaded.meta.width}×${loaded.meta.height}`,
      material: [...describe, `路径：${file}`],
      images: [], next,
      ui: { files: [{ path: file, role: 'screenshot', cached: true }], read: [{ stage: 'source', route }] },
    }
    if (!images) return { ...base, lines: [`当前会话模型不支持图片输入，未附上截图。`, `截图已保存到 ${file}，${Math.round(config.cache.mediaFileTtlHours)} 小时后随缓存清理。`] }
    const shown = await overview(loaded, { sharp, loadSharp, image: config.look.image, budget: config.look.budget })
    return { ...base, images: shown.images, lines: [...shown.notes, `截图已保存到 ${file}，${Math.round(config.cache.mediaFileTtlHours)} 小时后随缓存清理。`] }
  }

  /** 窗口清单：按前后顺序编号，window:1 最前。 */
  function windowList(current) {
    const rows = current.windows.map((window, index) => ({
      anchor: `window:${index + 1}`,
      label: [window.app, window.name ?? '（无标题）', `${window.width}×${window.height}`].join('｜'),
    }))
    return {
      kind: 'doc', title: `【窗口列表】${rows.length} 个窗口`,
      lines: ['窗口按前后顺序编号，window:1 为最前面的窗口；编号对应本次列出时的状态。'],
      material: rows.map(row => `${row.anchor}｜${row.label}`),
      images: [],
      next: rows.slice(0, 4).map(row => `look(target=${JSON.stringify(row.anchor)}) 截取：${row.label.split('｜').slice(0, 2).join('｜')}`),
      ui: { toc: rows, read: [{ stage: 'source', route: 'windows' }] },
    }
  }

  return {
    async look(spec, { images, dryRun, signal } = {}) {
      if (platform !== 'darwin') throw platformError(platform, 'screen')
      if (!config.look.screen.enabled) throw disabled()
      if (dryRun) return { kind: 'probe', title: '【屏幕和窗口】', lines: ['已启用。仅探测，未读取窗口列表或截取画面。'], images: [], next: [] }
      const current = await state(signal)
      if (!current.allowed) throw denied()
      if (spec.kind === 'windows') return windowList(current)
      if (spec.kind === 'screen') {
        if (spec.display > current.displays.length) throw new LookError('not_found', `当前连接了 ${current.displays.length} 块显示器，没有第 ${spec.display} 块。`)
        const args = spec.display === 1 ? [] : ['-D', String(spec.display)]
        const captured = await capture(args, signal)
        const name = `显示器 ${spec.display}${current.displays[spec.display - 1].main ? '（主屏）' : ''}`
        return await shotResult('屏幕', 'screen', name, [`显示器：${name}`], captured, images, signal)
      }
      const window = current.windows[spec.index - 1]
      if (!window) throw new LookError('not_found', `当前屏幕上有 ${current.windows.length} 个可见窗口，没有第 ${spec.index} 个。`)
      const captured = await capture(['-o', '-l', String(window.id)], signal)
      const name = `${window.app}${window.name ? `｜${window.name}` : ''}`
      return await shotResult('窗口', 'window', name, [`窗口：${name}`, `大小：${window.width}×${window.height} 像素`], captured, images, signal)
    },
  }
}
