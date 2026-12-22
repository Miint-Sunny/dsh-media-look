import { exclusiveFiles } from '../export-files.js'
/** 网页概览、按位置放大、正文查找与导出；所有外部读取经注入的守卫请求器。 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { cacheKey } from '../../cache.js'
import { SOCIAL_SITES } from '../../config.js'
import { formatRegion, parseAnchor } from '../anchor.js'
import { LookError } from '../errors.js'
import { loadImage, overview, region } from '../image.js'
import { checkUrl } from './address.js'
import { cookieFileFor, cookieHeaderFor, readCookieCopy } from './cookies.js'
import { classifyPage, extractPage } from './extract.js'
import { BROWSER_UNAVAILABLE, rungReason } from './ladder.js'
import { RUNG_LABELS, stepsOf } from './sites.js'
import { SOCIAL_NAMES, SOCIAL_PAGE_HOSTS, planSocial, publicNoteUrl, socialSiteOf } from './social-sites.js'
import { hopBarrier, statusBarrier } from './social.js'

const MB = 1024 * 1024
const hashOf = value => createHash('sha256').update(value).digest('hex')
const quoted = value => String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n')
const zoomStep = (target, at) => `look_zoom(target='${quoted(target)}', at='${at}')`
const isImage = type => /^image\//i.test(type)
const ARCHIVE_VISUALS = '历史图片未读取，也没有历史截图。'
const ARCHIVE_LINKS = 'Markdown 中的图片链接只是原文引用，未经读取。'
const SOCIAL_NO_SCREENSHOT = '微博、小红书只读取正文和图片，不截取网页'
/** 读取记录来自微博、小红书读取（rung 是 weibo 或 xiaohongshu）。 */
const isSocial = record => SOCIAL_SITES.includes(record.rung)

/**
 * @param {{config:object,ladder:object,fetcher:object,chrome?:object,social?:object,cache:object,io:object,sharp:Function,run:Function,tmpDir:string,now?:Function,readCookies?:Function}} options 已校验配置及可替换的读取、缓存、图片和时钟服务；social 是微博、小红书读取（createSocial），web.social.enabled 开着时必须给。
 * @returns {{look:Function,zoom:Function,find:Function,fetch:Function}} 返回 LookResult；elapsedMs 由调用服务补上，args.guardWrite 检查保存位置并返回规范绝对路径。
 *   和微博、小红书有关的结果带 socialRisk: true，报错是带 socialRisk: true 的副本；风险声明由服务层在交出结果时按会话加上（见 service.js）。
 */
export function createWeb({ config, ladder, fetcher, chrome, social, cache, io, sharp, loadSharp = async () => sharp, run, tmpDir, now = Date.now, readCookies = readCookieCopy }) {
  if (config.web.social.enabled && !social) throw new LookError('bad_config', '微博、小红书读取已开启但未提供读取器')
  const imageOptions = { sharp, loadSharp, run, image: config.look.image }
  const limit = config.look.budget.textChars
  const ensureOnline = () => { if (config.offlineOnly) throw new LookError('blocked_url', '安全限制：offlineOnly 已开启，不能请求网页资源。') }
  /** 卡片用的读取方式、抓取时间、快照和缓存；notes 是读取方式以外要给用户显示的说明。 */
  const pageUi = (record, keys, { notes = [], ...more } = {}) => ({
    steps: stepsOf(record.attempts ?? []), fetchedAt: record.fetchedAt,
    ...(record.rung === 'archive' ? { archive: { timestamp: record.archive.timestamp } } : {}),
    notes: [...(record.warnings ?? []), ...notes], cache: { minutes: config.web.cacheMinutes, hit: keys.cached }, ...more,
  })

  /** 标出和微博、小红书有关的结果和报错（socialRisk），服务层据此在每个会话第一次交出时加上风险声明。
   * 走微博、小红书读取的网址、读到的是这两个网站的记录，或者报错来自它们（socialSite）时算；调用已经取消时报错不标。
   * @param {string} url 目标网址。
   * @param {object} scope 调用上下文（agent、signal）。
   * @param {(seen:{social:boolean})=>Promise<object>} run 实际的操作；读到这两个网站的记录时把 seen.social 设为 true。
   * @returns {Promise<object>} run 的结果，有关时带 socialRisk: true。
   */
  async function flagSocial(url, scope, run) {
    const seen = { social: false }
    try { seen.social = Boolean(planSocial(config, checkUrl(url, config.web))?.take) }
    catch { /* 网址无效：交给 run 报原来的错。 */ }
    let result
    try { result = await run(seen) }
    catch (error) {
      if (!(seen.social || error?.socialSite) || scope.signal?.aborted) throw error
      const base = error instanceof LookError ? error : new LookError('unsupported', `处理失败：${error?.message}`)
      // 复制一份再标上：同一个报错对象可能被别的调用共用。
      throw Object.assign(new LookError(base.code, base.message), base, { socialRisk: true })
    }
    return seen.social ? { ...result, socialRisk: true } : result
  }

  /** 开关开着、选了这个网站时，截图和下载请求这两个网站之前先查网站一级的停止记录，有记录就报和停下时一样的错误。 */
  async function requestResource(url, request) {
    const route = planSocial(config, new URL(url))
    if (!route?.enabled) return request()
    await social.blocked(route.site)
    let response
    try { response = await request() }
    catch (error) {
      if (statusBarrier(error.httpStatus) === 'social_challenge') await social.challenged(route.site)
      throw error
    }
    if (statusBarrier(response.status, response.html) === 'social_challenge') await social.challenged(route.site)
    return response
  }

  async function withPage(url, scope, work, seen) {
    const route = planSocial(config, checkUrl(url, config.web))
    // 后续调用只带公开位置，仍可沿用已读取的笔记。原始分享链接只交给请求器。
    const location = publicNoteUrl(url)
    // 页面、截图和导出文件均按读取方式隔离，避免开关、选站或副本登记变化后复用专用正文。
    const mode = route?.take ? [route.site, cookieFileFor(config, SOCIAL_PAGE_HOSTS[route.site])] : 'public'
    const hash = hashOf(route ? JSON.stringify([mode, location]) : location), key = cacheKey(hash, 'web-page', { url: location })
    const locked = async signal => {
      const active = { ...scope, signal: signal ?? scope.signal }
      active.signal?.throwIfAborted()
      let record = await cache.get(key), cached = false
      if (record && isSocial(record) && planSocial(config, new URL(url))?.take !== true) record = undefined
      if (!record?.page || !Number.isFinite(record.fetchedAt) || record.fetchedAt > now() || now() - record.fetchedAt >= config.web.cacheMinutes * 60000) {
        ensureOnline()
        record = await ladder.read(url, active)
        active.signal?.throwIfAborted()
      } else { record = { ...record, kind: 'page' }; cached = true }
      if (record.kind === 'page') {
        const source = publicNoteUrl(record.url)
        const changed = source !== record.url
        if (changed) record = { ...record, url: source, page: { ...record.page, markdown: record.page.markdown.replaceAll(record.url, () => source) } }
        if (!cached || changed) await cache.put(key, record)
      }
      if (isSocial(record)) seen.social = true
      return work(record, active, { hash, key, cached })
    }
    return io.withLock ? io.withLock(hash, scope.signal, locked) : locked(scope.signal)
  }

  /** dryRun 时说明这个网址会不会改用微博、小红书读取。 */
  function socialPlanLines(url) {
    const route = planSocial(config, url)
    if (!route) return []
    if (route.take) return [`读取时使用${RUNG_LABELS[route.site]}：同一网站每分钟最多 ${config.web.social.maxPerMinute} 次，打开过程中遇到登录页、访客页、验证页、风控页，跳出这个网站，或者内容已删除时停止。`]
    if (route.post) return [`${RUNG_LABELS[route.site]}：${rungReason(route.reason)}；读取时按其他读取方式依次尝试，不使用 Cookie 副本，遇到登录页、访客页或验证页就停止。`]
    return [`${SOCIAL_NAMES[route.site]}只支持读取单条内容；读取时按其他读取方式依次尝试，不使用 Cookie 副本，遇到登录页、访客页或验证页就停止。`]
  }

  async function cookiesFor(url, record) {
    if (!record.rung?.includes('cookie')) return []
    // 微博、小红书的 Cookie 副本只在微博、小红书读取中使用，不随图片下载和截图发送。
    if (socialSiteOf(new URL(url).hostname)) return []
    const file = cookieFileFor(config, new URL(url).hostname)
    if (!file) return []
    try { return await readCookies(file) }
    catch { throw new LookError('bad_config', 'Cookie 副本无法读取，检查 web.cookies 配置。') }
  }

  function completeFile(response, maxBytes) {
    if (response.status >= 400) throw new LookError('fetch_failed', `资源请求失败：HTTP ${response.status}`)
    if (response.status !== 200 || response.contentRange != null || !Buffer.isBuffer(response.body) || !response.body.length) {
      throw new LookError('fetch_failed', '未收到完整的文件内容，请检查链接后重试。')
    }
    checkBytes(response.body, maxBytes)
    return response
  }

  async function download(url, maxBytes, scope, record) {
    if (record.kind === 'file' && record.body) return completeFile(record, maxBytes)
    ensureOnline()
    checkUrl(url, config.web)
    scope.signal?.throwIfAborted()
    const response = await requestResource(url, () => fetcher.get(url, {
      maxBytes, signal: scope.signal,
      ...(record.rung?.includes('cookie') ? { cookieHeader: async next => cookieHeaderFor(await cookiesFor(next, record), next, now()) } : {}),
    }))
    scope.signal?.throwIfAborted()
    return completeFile(response, maxBytes)
  }

  async function withImage(bytes, work) {
    checkBytes(bytes, config.look.image.maxInputMB * MB)
    await mkdir(tmpDir, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(tmpDir, 'web-image-'))
    try {
      const path = join(dir, 'image')
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
      return await work(await loadImage({ realPath: path }, { ...imageOptions, tmpDir: dir }), dir)
    } finally { await rm(dir, { recursive: true, force: true }) }
  }

  async function screenshot(record, scope, keys) {
    if (record.screenshot) {
      try {
        const stored = await readStoredScreenshot(io.root, keys.hash, config.look.image.maxInputMB * MB)
        record.screenshot = stored.path
        return { bytes: stored.bytes, notes: record.screenshotNotes ?? [] }
      }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    ensureOnline()
    if (!chrome) throw new LookError('not_yet', '无头 Chrome 不可用，暂无网页截图。')
    scope.signal?.throwIfAborted()
    scope.progress?.({ stage: 'web', rung: record.rung?.includes('cookie') ? 'chrome-cookie' : 'chrome' })
    // 微博、小红书照读取时的规矩：登录页、访客页、验证页和删除提示在发出之前就停下，页面脚本不运行。
    const site = socialSiteOf(new URL(record.url).hostname)
    const response = await requestResource(record.url, async () => chrome.render(record.url, { screenshot: true, signal: scope.signal, cookies: await cookiesFor(record.url, record), ...(site ? { stopAt: hop => Boolean(hopBarrier(site, hop)) } : {}) }))
    scope.signal?.throwIfAborted()
    if (response.stoppedAt) throw Object.assign(new LookError('fetch_failed', '未获取网页截图。'), { screenshotBarrier: SHOT_HOPS[hopBarrier(site, response.stoppedAt)] })
    if (response.status >= 400 || !Buffer.isBuffer(response.screenshot)) throw Object.assign(new LookError('fetch_failed', '未获取网页截图。'), response.status >= 400 ? { screenshotBarrier: `http_${response.status}` } : {})
    const page = await extractPage(response.html, response.url ?? record.url)
    const classified = classifyPage({ status: response.status, html: response.html, page, minTextChars: config.web.minTextChars })
    if (!classified.ok) throw Object.assign(new LookError('fetch_failed', `截图页面没有可读正文：${rungReason(classified.reason)}。`), { screenshotBarrier: classified.reason })
    checkBytes(response.screenshot, config.look.image.maxInputMB * MB)
    record.screenshot = await io.saveArtifact(keys.hash, 'page.png', response.screenshot)
    record.screenshotNotes = response.notes ?? []
    await cache.put(keys.key, record)
    return { bytes: response.screenshot, notes: record.screenshotNotes }
  }

  async function imageResult(bytes, target, { images = true } = {}, scope, anchor, maxImages = config.look.budget.lookImages) {
    scope.signal?.throwIfAborted()
    return withImage(bytes, async loaded => {
      const title = `【网络图片】${loaded.meta.width}×${loaded.meta.height}｜${loaded.meta.format}`
      if (!images) return { kind: 'probe', title, lines: ['当前会话模型不支持图片输入，只返回了尺寸和格式。'], material: fit([`链接：${target}`], limit), images: [], next: [] }
      const result = anchor ? { images: [await region(loaded, anchor.region, imageOptions)], notes: [], tiles: [] } : await overview(loaded, { ...imageOptions, budget: { lookImages: maxImages } })
      scope.signal?.throwIfAborted()
      return { kind: 'image', title, lines: result.notes, material: fit([`链接：${target}`], limit), images: result.images, next: (result.tiles.length ? result.tiles : ['@0.5,0,0.5,0.5']).slice(0, 3).map(at => zoomStep(target, at)), ...(anchor ? { detail: 'original' } : {}) }
    })
  }

  async function cropScreenshot(bytes, area, scope) {
    return withImage(bytes, async loaded => {
      const left = Math.min(loaded.meta.width - 1, Math.round(area.x * loaded.meta.width))
      const top = Math.min(loaded.meta.height - 1, Math.round(area.y * loaded.meta.height))
      const width = Math.max(1, Math.min(loaded.meta.width - left, Math.round(area.w * loaded.meta.width)))
      const height = Math.max(1, Math.min(loaded.meta.height - top, Math.round(area.h * loaded.meta.height)))
      if (Math.max(width, height) / Math.min(width, height) <= config.look.image.tallRatio) return { images: [await region(loaded, area, imageOptions)], tiles: [], notes: [] }
      const sharp = await loadSharp()
      const cropped = await sharp(loaded.bytes, { limitInputPixels: config.look.image.maxInputPixels }).rotate().extract({ left, top, width, height }).png().toBuffer()
      const result = await withImage(cropped, crop => overview(crop, { ...imageOptions, budget: { lookImages: config.look.budget.zoomImages } }))
      const actualArea = { x: left / loaded.meta.width, y: top / loaded.meta.height, w: width / loaded.meta.width, h: height / loaded.meta.height }
      const original = anchor => {
        const tile = parseAnchor(anchor).region
        return formatRegion({ x: actualArea.x + tile.x * actualArea.w, y: actualArea.y + tile.y * actualArea.h, w: tile.w * actualArea.w, h: tile.h * actualArea.h })
      }
      scope.signal?.throwIfAborted()
      return { ...result, images: result.images.map(image => ({ ...image, anchor: original(image.anchor) })), tiles: result.tiles.map(original) }
    })
  }

  return {
    async look(url, args = {}, scope = {}) {
      const target = publicNoteUrl(args.target ?? url)
      if (args.dryRun) {
        const checked = checkUrl(url, config.web)
        return { kind: 'probe', title: '【网页】', lines: ['仅探测，未发送网页请求，也未下载图片或打开浏览器。', ...socialPlanLines(checked)], material: fit([`链接：${publicNoteUrl(url)}`], limit), images: [], next: [`look(target='${quoted(target)}') 开始读取`] }
      }
      return flagSocial(url, scope, seen => withPage(url, scope, async (record, active, keys) => {
        if (record.kind === 'file') {
          if (!isImage(record.contentType)) throw unsupportedFile(record.contentType)
          const response = await download(record.url, config.look.image.maxInputMB * MB, active, record)
          if (!isImage(response.contentType)) throw new LookError('unsupported', '网址未返回图片，无法作为图片查看。')
          return imageResult(response.body, target, args, active)
        }
        const summary = pageMaterial(record, record.page.sections, limit)
        const notes = [...pageLines(record), ...summary.notes.map(note => `${note}；${zoomStep(target, summary.omittedAt)} 看后面的正文。`)]
        const about = []
        if (args.about) {
          const matches = findMatches(record.page.sections, args.about)
          about.push(matches.length ? `和「${args.about}」相关的位置：${[...new Set(matches.map(match => match.id))].join('、')}` : `正文中未找到「${args.about}」。`)
        }
        const ui = pageUi(record, keys, {
          notes: about, toc: record.page.sections.map(section => ({ anchor: section.id, label: section.heading })),
          figures: record.page.images.map(image => ({ anchor: image.id, where: image.section, label: image.alt })),
          ...(summary.omitted ? { unread: { chars: summary.omitted, from: summary.omittedAt } } : {}),
        })
        return { kind: 'web', title: header(record, limit), lines: [...notes, ...about], material: summary.material, images: [], next: suggestions(record, target), ui }
      }, seen))
    },

    async zoom(url, anchor, args = {}, scope = {}) {
      const target = publicNoteUrl(args.target ?? url)
      return flagSocial(url, scope, seen => {
        if (!['section', 'image', 'whole'].includes(anchor.kind) || (anchor.kind === 'section' && anchor.region) || (anchor.kind === 'whole' && !anchor.region)) throw new LookError('bad_anchor', '网页位置用 sec2.1、img2 或 @x,y,w,h。')
        if (anchor.kind !== 'section' && args.images === false) throw new LookError('unsupported', '当前会话模型不支持图片输入；切换到支持图片输入的模型后，再放大图片或网页截图。')
        const noScreenshot = () => new LookError('not_yet', `${SOCIAL_NO_SCREENSHOT}；用 sec1 查看正文，用 img1 这类位置查看图片。`)
        // 截图要再打开一次页面；会改用微博、小红书读取的网址不为截图先读一次。
        if (anchor.kind === 'whole' && seen.social) throw noScreenshot()
        return withPage(url, scope, async (record, active, keys) => {
          if (record.kind === 'file' && isImage(record.contentType)) {
            if (anchor.kind !== 'whole') throw new LookError('bad_anchor', '网络图片的位置用 @x,y,w,h。')
            const response = await download(record.url, config.look.image.maxInputMB * MB, active, record)
            if (!isImage(response.contentType)) throw new LookError('unsupported', '网址未返回图片，无法作为图片查看。')
            return imageResult(response.body, target, args, active, anchor)
          }
          requirePage(record)
          if (record.rung === 'archive' && anchor.kind !== 'section') throw new LookError('not_yet', '历史快照只支持正文和小节；历史图片与截图尚未读取，不请求原站当前的图片或画面。')
          if (isSocial(record) && anchor.kind === 'whole') throw noScreenshot()
          const base = { kind: 'web', title: header(record, limit), lines: pageLines(record), material: [], images: [], next: [], ui: pageUi(record, keys) }
          if (anchor.kind === 'section') {
            const id = `sec${anchor.path.join('.')}`
            if (anchor.chunk) throw new LookError('bad_anchor', `网页不支持续段编号。请使用 ${id} 查看小节，或用 look_fetch 保存全文。`)
            const section = record.page.sections.find(section => section.id === id)
            if (!section) throw new LookError('bad_anchor', `没有 ${id}，该页共 ${record.page.sections.length} 节；请先用 look 查看目录。`)
            const summary = pageMaterial(record, [section], limit, false)
            return { ...base, material: summary.material, lines: [...base.lines, ...summary.notes.map(note => `${note}；look_fetch 可保存全文。`)], next: record.rung === 'archive' ? [] : section.images.slice(0, 3).map(id => zoomStep(target, id)),
              ...(summary.omitted ? { ui: { ...base.ui, unread: { chars: summary.omitted } } } : {}) }
          }
          if (anchor.kind === 'image') {
            const id = `img${anchor.index}`
            const image = record.page.images.find(image => image.id === id)
            if (!image) throw new LookError('bad_anchor', `没有 ${id}，该页共 ${record.page.images.length} 张图片。`)
            const response = await download(image.src, config.look.image.maxInputMB * MB, active, record)
            if (!isImage(response.contentType)) throw new LookError('unsupported', `${id} 的网址未返回图片。`)
            const result = await imageResult(response.body, target, args, active, anchor.region ? { region: anchor.region } : undefined, config.look.budget.zoomImages)
            return { ...result, title: `${header(record, limit)}｜${id}`, material: fit([`${id}（在 ${image.section}）：${image.alt}`, `图片网址：${image.src}`], limit), images: result.images.map(image => ({ ...image, anchor: `${id}${image.anchor}` })), detail: 'original', next: [zoomStep(target, `${id}@0.5,0,0.5,0.5`)], ui: base.ui }
          }
          const shot = await screenshot(record, active, keys)
          const cropped = await cropScreenshot(shot.bytes, anchor.region, active)
          return { ...base, detail: 'original', lines: [...base.lines, ...shot.notes, ...cropped.notes], images: cropped.images, next: cropped.tiles.slice(cropped.images.length - 1, cropped.images.length + 2).map(at => zoomStep(target, at)) }
        }, seen)
      })
    },

    async find(url, query, args = {}, scope = {}) {
      return flagSocial(url, scope, seen => {
        if (typeof query !== 'string' || !query.trim()) throw new LookError('bad_anchor', '要找的内容不能为空。')
        return withPage(url, scope, async (record, _active, keys) => {
          requirePage(record)
          const matches = findMatches(record.page.sections, query)
          const ui = pageUi(record, keys, { hits: { query, items: matches.map(match => ({ anchor: match.id, text: match.text })) } })
          return { kind: 'web', title: header(record, limit), lines: [...pageLines(record), matches.length ? `找到 ${matches.length} 处「${query}」，最多返回 8 处。` : `正文中未找到「${query}」。`], material: fit([...archiveSource(record), ...matches.map(match => `[${match.id}] ${match.text}`)], limit), images: [], next: [...new Set(matches.map(match => match.id))].map(id => zoomStep(publicNoteUrl(args.target ?? url), id)), ui }
        }, seen)
      })
    },

    async fetch(url, args = {}, scope = {}) {
      return flagSocial(url, scope, seen => withPage(url, scope, async (record, active, keys) => {
        if (record.kind === 'file') {
          if (!args.saveTo) throw new LookError('not_found', '下载文件需要指定 saveTo（保存位置）。')
          const destination = await args.guardWrite(args.saveTo)
          const response = await download(record.url, config.web.maxDownloadMB * MB, active, record)
          const mime = type => type?.split(';', 1)[0].trim().toLowerCase()
          if (mime(response.contentType) !== mime(record.contentType) || /^(text\/html|application\/xhtml\+xml)$/.test(mime(response.contentType))) {
            throw new LookError('fetch_failed', '下载响应与探测的文件类型不一致或请求失败，未保存文件。请检查链接是否已失效。')
          }
          active.signal?.throwIfAborted()
          await exclusiveFiles([[destination, response.body]], args.guardWrite, active.signal)
          return { kind: 'web', title: '【下载】', lines: [`已保存到 ${destination}，不会自动清理。`], material: fit([`链接：${publicNoteUrl(record.url)}`, `类型：${response.contentType}`], limit), images: [], next: [`look(target='${quoted(destination)}')`],
            ui: { files: [{ path: destination, role: 'download', cached: false, bytes: response.body.length }] } }
        }
        const archived = record.rung === 'archive', social = isSocial(record)
        let destination, shotDestination
        if (args.saveTo) {
          destination = await args.guardWrite(args.saveTo)
          if (!archived && !social) {
            const extension = extname(destination)
            const imagePath = `${extension ? destination.slice(0, -extension.length) : destination}.png`
            if (imagePath === destination) throw new LookError('not_file', 'Markdown 保存位置不能与同名 .png 截图相同，请使用 .md 扩展名。')
            shotDestination = await args.guardWrite(imagePath)
          }
        }
        const extra = []
        let shot
        if (archived) extra.push(ARCHIVE_LINKS)
        else if (social) extra.push(`未截图：${SOCIAL_NO_SCREENSHOT}。`)
        else {
          try { shot = await screenshot(record, active, keys) }
          catch (error) {
            active.signal?.throwIfAborted()
            extra.push(screenshotFailure(error))
          }
        }
        const notes = [...pageLines(record), ...extra]
        active.signal?.throwIfAborted()
        const markdown = exportedMarkdown(record)
        let files
        if (destination) {
          await exclusiveFiles([[destination, markdown], ...(shot ? [[shotDestination, shot.bytes]] : [])], args.guardWrite, active.signal)
          notes.push(`Markdown 已保存到 ${destination}，不会自动清理。`)
          if (shot) notes.push(`截图已保存到 ${shotDestination}。`, ...shot.notes)
          files = [{ path: destination, role: 'markdown', cached: false, bytes: Buffer.byteLength(markdown) }, ...(shot ? [{ path: shotDestination, role: 'screenshot', cached: false, bytes: shot.bytes.length }] : [])]
        } else {
          destination = await io.saveArtifact(keys.hash, 'page.md', Buffer.from(markdown))
          notes.push(`Markdown 保存在缓存中：${destination}；按缓存设置保留 ${config.cache.ttlDays} 天。`)
          if (shot) notes.push(`截图保存在缓存中：${record.screenshot}。`, ...shot.notes)
          files = [{ path: destination, role: 'markdown', cached: true, bytes: Buffer.byteLength(markdown) }, ...(shot ? [{ path: record.screenshot, role: 'screenshot', cached: true, bytes: shot.bytes.length }] : [])]
        }
        const ui = pageUi(record, keys, { notes: [...extra, ...(shot?.notes ?? [])], files })
        return { kind: 'web', title: `【网页已保存】${displayText(record.page.title, limit)}`, lines: notes, material: fit([...archiveSource(record), `标题：${record.page.title}`, `链接：${record.url}`], limit), images: [], next: [], ui }
      }, seen))
    },
  }
}

function checkBytes(bytes, maximum) {
  if (bytes.length > maximum) throw new LookError('too_large', `资源超过大小上限 ${maximum} 字节。`)
}

const SHOT_BARRIERS = { login: '页面需要登录', challenge: '页面是验证页', paywall: '页面有付费墙', too_short: '页面没有正文', deleted: '内容已删除或无法浏览' }
/** 截图时微博、小红书在某一跳停下（hopBarrier 的原因）对应的截图失败原因。 */
const SHOT_HOPS = { social_login: 'login', social_challenge: 'challenge', social_deleted: 'deleted' }

/** look_fetch 截图失败时给模型看的原因：只说类别，不带底层报错，只有网络问题和超时才建议重试。
 * 找不到浏览器、浏览器未能启动和 Cookie 副本无法读取时，原报错已写明原因和办法，原样接在后面。 */
function screenshotFailure(error) {
  const kept = 'Markdown 已保留。', ask = '可以请用户提供网页截图。'
  if (error.code === 'blocked_url') return `截图未获取：浏览器的请求被安全限制拦截，${kept}`
  if (error.code === 'too_large') return `截图未获取：页面或截图超过大小上限，${kept}`
  if (error.code === 'not_yet') return `截图未获取：无头 Chrome 不可用，${kept}`
  // 截图时只有读取 Cookie 副本会报 bad_config；socialSite 是微博、小红书网站一级的停止记录，原报错写明了原因和期限。
  if (BROWSER_UNAVAILABLE.includes(error.webReason) || error.code === 'bad_config' || error.socialSite) return `截图未获取，${kept}${error.message}`
  const barrier = error.screenshotBarrier
  if (barrier) return `截图未获取：${SHOT_BARRIERS[barrier] ?? (/^http_\d+$/.test(barrier) ? `网站返回 HTTP ${barrier.slice(5)}` : '页面没有可读正文')}，${kept}`
  if (['timeout', 'network_error'].includes(error.webReason)) return `截图未获取：网络错误或超时，${kept}可以稍后重试截图。`
  if (error.code === 'fetch_failed') return `截图未获取：${rungReason('browser_error')}，${kept}${ask}`
  // 其余是读取缓存截图、保存截图和缓存记录时的文件错误，以及少见的页面解析错误。
  return `截图未获取：读取或保存截图时出错，${kept}${ask}`
}

function requirePage(record) {
  if (record.kind === 'file') throw unsupportedFile(record.contentType)
}

function unsupportedFile(type) {
  return new LookError('not_yet', type === 'application/pdf' ? '请先用 look_fetch 将该 PDF 保存到本机，再用 look 读取页码和正文。' : '该链接是文件，请先用 look_fetch 保存到本机，再查看本地文件。')
}

function header(record, limit) {
  return `【网页】${displayText(record.page.title, limit)}｜${displayText(record.page.site || new URL(record.url).hostname, limit)}｜约 ${record.page.chars} 字`
}

function displayText(text, limit) { const cap = Math.floor(limit / 3); return text.length > cap ? text.slice(0, cap - 1) + '…' : text }

function pageLines(record) {
  return [...(record.rung === 'archive' ? [snapshotNotice(record), ARCHIVE_VISUALS] : []), `读取方式：${RUNG_LABELS[record.rung]}`, ...(record.attempts ?? []).filter(attempt => !attempt.ok).map(attempt => `${RUNG_LABELS[attempt.rung]}：${rungReason(attempt.reason)}`), `抓取时间：${new Date(record.fetchedAt).toISOString()}`, ...(record.warnings ?? [])]
}

function snapshotNotice(record) {
  const date = record.archive.timestamp.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3 $4:$5:$6 UTC')
  return `这是 Internet Archive 于 ${date} 保存的快照，不是当前页面。`
}

function archiveSource(record) { return record.rung === 'archive' ? [`快照地址：${record.archive.snapshotUrl}`] : [] }

/** 快照导出保留来源和未读取图片的说明；普通网页原样导出提取后的 Markdown。 */
function exportedMarkdown(record) {
  if (record.rung !== 'archive') return record.page.markdown
  const source = [snapshotNotice(record), ...archiveSource(record), `原网页：${record.url}`, ARCHIVE_VISUALS, ARCHIVE_LINKS]
  return source.map(line => `> ${line}`).join('\n') + '\n\n' + record.page.markdown
}

function fit(rows, limit) { return [rows.filter(Boolean).join('\n').slice(0, Math.max(0, limit))].filter(Boolean) }

function pageMaterial(record, sections, limit, includeDirectory = true) {
  const page = record.page
  const source = fit(archiveSource(record), limit)[0] ?? ''
  const contentLimit = Math.max(0, limit - source.length - (source ? 1 : 0))
  const share = Math.floor(contentLimit / 5)
  const metadata = fit([`标题：${page.title}`, page.byline && `作者：${page.byline}`, page.published && `发布时间：${page.published}`, `网址：${record.url}`], share)[0] ?? ''
  const directory = includeDirectory ? fit(['目录', ...sections.map(section => `${section.id} ${section.heading}`)], share)[0] ?? '' : ''
  const ids = new Set(sections.flatMap(section => section.images))
  const imageRows = page.images.filter(image => includeDirectory || ids.has(image.id)).map(image => `${image.id}（在 ${image.section}）：${record.rung === 'archive' ? '历史图片未读取；' : ''}${image.alt}`)
  const pictures = imageRows.length ? fit(['图片', ...imageRows], share)[0] ?? '' : ''
  const fixed = [metadata, directory, pictures].filter(Boolean)
  const available = Math.max(0, contentLimit - fixed.reduce((total, text) => total + text.length, 0) - fixed.length)
  let body = '', shown = 0, omittedAt
  for (const section of sections) {
    const prefix = `${body ? '\n' : ''}[${section.id}] `
    const count = Math.max(0, available - body.length - prefix.length)
    if (count > 0) {
      const text = section.text.slice(0, count)
      body += prefix + text
      shown += text.length
    }
    if (!omittedAt && count < section.text.length) omittedAt = section.id
  }
  const omitted = sections.reduce((total, section) => total + section.text.length, 0) - shown
  return { material: [source, metadata, directory, body, pictures].filter(Boolean), notes: omitted ? [`还有 ${omitted} 字未返回`] : [], omitted, omittedAt }
}

function suggestions(record, target) {
  const page = record.page
  return [...page.sections.slice(0, 3).map(section => zoomStep(target, section.id)), ...(record.rung !== 'archive' && page.images.length ? [zoomStep(target, page.images[0].id)] : []), `look_find(target='${quoted(target)}', query='…')`]
}

function findMatches(sections, query) {
  const needle = query.toLowerCase(), matches = []
  for (const section of sections) {
    if (section.level !== 0 && section.heading?.toLowerCase().includes(needle)) {
      matches.push({ id: section.id, text: section.heading })
      if (matches.length === 8) break
    }
    const text = section.text.toLowerCase()
    let from = 0, at
    while ((at = text.indexOf(needle, from)) !== -1 && matches.length < 8) {
      matches.push({ id: section.id, text: section.text.slice(Math.max(0, at - 60), at + query.length + 60) })
      from = at + needle.length
    }
    if (matches.length === 8) break
  }
  return matches
}

async function readStoredScreenshot(root, hash, maxBytes) {
  const canonicalRoot = await realpath(root)
  const parent = join(root, 'media', hash)
  const canonicalParent = join(canonicalRoot, 'media', hash)
  const path = join(parent, 'page.png')
  const denied = () => new LookError('denied', '缓存截图不是当前网页的普通文件，请重新读取网页。')
  if (await realpath(parent) !== canonicalParent) throw denied()
  const directory = await lstat(parent), before = await lstat(path)
  if (!directory.isDirectory() || directory.isSymbolicLink() || !before.isFile() || before.isSymbolicLink()) throw denied()
  let handle
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW) }
  catch (error) { if (error.code === 'ELOOP') throw denied(); throw error }
  try {
    const opened = await handle.stat()
    if (!sameFile(before, opened) || !opened.isFile()) throw denied()
    if (opened.size > maxBytes) throw new LookError('too_large', '缓存截图超过图片大小上限。')
    const bytes = await handle.readFile()
    const after = await handle.stat(), linked = await lstat(path), parentAfter = await lstat(parent)
    if (!sameFile(opened, linked) || linked.isSymbolicLink() || !sameFile(directory, parentAfter) || parentAfter.isSymbolicLink()
      || opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || await realpath(parent) !== canonicalParent) throw denied()
    return { path, bytes }
  } finally { await handle.close() }
}

function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino }
