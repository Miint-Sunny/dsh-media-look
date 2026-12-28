/** media look 的配置定义；DSH 和 MCP 两个入口共用这一份，schemastery 由入口注入。 */
import { posix, win32 } from 'node:path'
import { existingFile, windowsPrograms } from './windows.js'
import { cookieSources } from './browser-cookies.js'

export const DEFAULT_TOOL_TIMEOUT_SECONDS = 1800

/** 两个入口共用的默认禁止路径。各平台的其他默认项在展开路径时合并。 */
export const PRIVATE_PATHS = Object.freeze([
  '~/.ssh',
  '~/.gnupg',
  '~/.aws',
  '~/.dsh/.credentials.yaml',
  '~/.dsh/.env',
  '~/.codex/auth.json',
  '~/.pi/agent/auth.json',
  '~/.pi/agent/provider-profiles.json',
  '~/.config/muse/auth.json',
  '~/.media-look/private',
])

const MAC_BROWSERS = ['Google Chrome.app/Contents/MacOS/Google Chrome', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
/** macOS 和 Windows 一样先找 Chrome 再找 Edge，先看用户自己的 Applications 目录，再看 /Applications；都没有时为空串，网页读取报未找到浏览器。 */
function macBrowser(env, exists) {
  const dirs = [...(posix.isAbsolute(env.HOME ?? '') ? [posix.join(env.HOME, 'Applications')] : []), '/Applications']
  return MAC_BROWSERS.flatMap(bin => dirs.map(dir => posix.join(dir, bin))).find(exists) ?? ''
}

/** 云端转写引擎默认可选模型与每分钟人民币估算报价。 */
export const DEFAULT_ASR_MODELS = Object.freeze({
  mimo: Object.freeze({
    'mimo-v2.5-asr': Object.freeze({ yuanPerMinute: 0.5 / 60 }),
  }),
  openai: Object.freeze({
    'gpt-transcribe': Object.freeze({ yuanPerMinute: 0.036 }),
    'gpt-4o-transcribe-diarize': Object.freeze({ yuanPerMinute: 0.048, retires: '2027-02-26' }),
  }),
  gemini: Object.freeze({
    'gemini-3.5-transcribe': Object.freeze({ yuanPerMinute: 0.024 }),
  }),
  'moss-pro': Object.freeze({
    'moss-transcribe-diarize-pro': Object.freeze({ yuanPerMinute: 2 / 60 }),
  }),
})

/** 云端文字识别的推荐模型（选中模型不可用或不支持图片时回退到此模型）。 */
export const OCR_RECOMMENDED = Object.freeze({
  gemini: 'gemini-3.1-flash-lite',
  openai: 'gpt-6.1-terra',
})

/** 云端文字识别默认单价表（模型 ID → 每页人民币保守估值）。 */
export const DEFAULT_OCR_PRICES = Object.freeze({
  gemini: Object.freeze({
    'gemini-3.1-flash-lite': 0.02,
    'gemini-flash-lite-latest': 0.07,
    'gemini-3.5-flash-lite': 0.07,
    'gemini-3.8-flash': 0.21,
    'gemini-3.5-flash': 0.24,
    'gemini-flash-latest': 0.24,
    'gemini-4-argon': 0.55,
  }),
  openai: Object.freeze({
    'gpt-6.1-terra': 0.15,
    'gpt-6-luna': 0.02,
    'gpt-5.4-mini': 0.13,
    'gpt-6.1-sol': 0.36,
  }),
})

/** 选中云端转写模型对应的每分钟人民币估算价格。
 * @param {object} settings asr.<引擎> 配置对象。
 * @returns {number} 每分钟人民币价格。
 */
export function asrYuanPerMinute(settings) {
  return Object.hasOwn(settings?.models ?? {}, settings?.model) ? settings.models[settings.model].yuanPerMinute : settings?.yuanPerMinute
}

/** 云端文字识别指定模型对应的每页人民币估算价格。
 * @param {object} settings ocr.cloud.<提供方> 配置对象。
 * @param {string} [model] 目标模型 ID，默认取配置中的 model。
 * @returns {number} 每页人民币价格。
 */
export function ocrYuanPerPage(settings, model = settings?.model) {
  return Object.hasOwn(settings?.prices ?? {}, model) ? settings.prices[model] : settings?.yuanPerPage
}

/** 各家云端引擎的官方 API 地址，也是配置中的默认值。 */
export const CLOUD_BASE_URLS = Object.freeze({
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  openai: 'https://api.openai.com/v1',
  mimo: 'https://api.xiaomimimo.com/v1',
  'moss-pro': 'https://api.mosi.cn/v1',
})

/** web.social.sites 的可选值：微博、小红书。 */
export const SOCIAL_SITES = Object.freeze(['weibo', 'xiaohongshu'])

/** 读取微博、小红书的风险声明，照方案原文；写进 web.social 各项的说明，每个会话第一次读取这两个网站时随结果给一次。 */
export const SOCIAL_RISK = '读取微博、小红书时使用用户本人账号的 Cookie，属于两个平台条款禁止的程序访问。账号被限制、封禁或产生其他后果，由用户自行承担。media look 不绕过平台的验证和风控。'

/** 微博、小红书读取的停止记录至少保留的天数：web.siteMemoryDays 更小（包括 0）时按这个天数算。 */
export const SOCIAL_STOP_MIN_DAYS = 1

/** web.social.maxPerMinute 的上限：同一网站每分钟最多读取 30 次。 */
const SOCIAL_MAX_PER_MINUTE = 30

/** 11-05 之前 ocr.layout.preference 的取值对应的运行位置。 */
const LAYOUT_PREFERENCE = { 'local-first': 'auto', local: 'local', 'cloud-first': 'cloud' }

/** 本机版面引擎在配置里的 id，也是 ocr.layout 下各引擎的组名；顺序是 ocr.layout.engines 的默认值。 */
const LAYOUT_ENGINES = Object.freeze(['paddle-vl', 'lighton'])

/** 按引擎分组之前直接写在 ocr.layout 下的 LightOnOCR-3 字段，现在在 ocr.layout.lighton 里。 */
const LIGHTON_LEGACY_FIELDS = ['python', 'modelsDir', 'maxTokens', 'temperature', 'topP', 'timeoutSeconds']

const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** 把 ocr.layout 下 LightOnOCR-3 的旧字段挪进 ocr.layout.lighton，两处都写了的以 lighton 为准；lighton 为 null（YAML 里只写了「lighton:」）时当作没写；原对象不改。
 * @param {object} layout 原始配置里的 ocr.layout。
 * @returns {object} 挪过的 ocr.layout；没有旧字段时原样返回。
 * @throws {Error} 有旧字段而 lighton 不是对象时，报 ocr.layout.lighton 的类型错误。
 */
export function groupLayoutFields(layout) {
  if (!plainObject(layout) || !LIGHTON_LEGACY_FIELDS.some(name => Object.hasOwn(layout, name))) return layout
  if (layout.lighton != null && !plainObject(layout.lighton)) throw Error('ocr.layout.lighton 必须是对象')
  const rest = {}, moved = {}
  for (const [name, value] of Object.entries(layout)) (LIGHTON_LEGACY_FIELDS.includes(name) ? moved : rest)[name] = value
  return { ...rest, lighton: { ...moved, ...(layout.lighton ?? {}) } }
}

/** 把旧写法换成现在的字段，原对象不改：11-05 之前版面解析用 ocr.layout.preference，读到时换成 ocr.layout.runLocation，同时写了两项时以 runLocation 为准；按引擎分组之前 LightOnOCR-3 的字段直接写在 ocr.layout 下，读到时挪进 ocr.layout.lighton（见 groupLayoutFields）；frames.font 和 dsh.keys 已删除，读到时直接丢弃。
 * @param {object} raw 原始配置。
 * @returns {object} 换过的原始配置；没有旧写法时原样返回。
 * @throws {Error} ocr.layout.preference 取值无效，或者有 LightOnOCR-3 的旧字段而 ocr.layout.lighton 不是对象时。
 */
export function upgradeLegacyConfig(raw) {
  let next = raw
  if (next?.frames && Object.hasOwn(next.frames, 'font')) {
    const { font: _font, ...frames } = next.frames
    next = { ...next, frames }
  }
  if (next?.dsh && typeof next.dsh === 'object' && !Array.isArray(next.dsh) && Object.hasOwn(next.dsh, 'keys')) {
    const { keys: _keys, ...dsh } = next.dsh
    if (Object.keys(dsh).length) next = { ...next, dsh }
    else {
      const { dsh: _dsh, ...rest } = next
      next = rest
    }
  }
  const grouped = groupLayoutFields(next?.ocr?.layout)
  if (grouped !== next?.ocr?.layout) next = { ...next, ocr: { ...next.ocr, layout: grouped } }
  const legacy = next?.ocr?.layout?.preference
  if (legacy === undefined) return next
  if (!Object.hasOwn(LAYOUT_PREFERENCE, legacy)) throw Error('ocr.layout.preference 已改为 ocr.layout.runLocation，取值 auto、local、cloud')
  const { preference: _preference, ...layout } = next.ocr.layout
  return { ...next, ocr: { ...next.ocr, layout: { runLocation: LAYOUT_PREFERENCE[legacy], ...layout } } }
}

/** 用注入的 schemastery 建配置定义和校验函数。
 * @param {object} Schema schemastery 的默认导出：DSH 入口用宿主的，MCP 入口用 mcp/ 里装的。
 * @param {object} [runtime] 运行环境，测试可替换：平台、环境变量、程序路径、查文件是否存在的函数，以及系统时区 timeZone（IANA 时区名，作 cloud.timeZone 的默认值）。
 * @returns {{Config:object,resolveConfig:(raw?:object)=>object}} 配置定义，以及补全默认值并检查互相约束的函数。
 */
export function createConfig(Schema, { platform = process.platform, env = process.env, execPath = process.execPath, resourcesPath = process.resourcesPath, exists = existingFile, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
  const windows = platform === 'win32'
  const { isAbsolute } = windows ? win32 : posix
  const programs = windows ? windowsPrograms({ env, execPath, resourcesPath, exists }) : {
    kit: '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js',
    browser: macBrowser(env, exists),
  }
  const mediaCommand = name => windows ? name : '/opt/homebrew/bin/' + name
  const fromHome = value => value.startsWith('~/') || windows && value.startsWith('~\\')
  const num = (value, min, description) => Schema.number().min(min).default(value).description(description)
  const str = (value, description) => Schema.string().default(value).description(description)
  const group = fields => Schema.object(fields).default({})
  /** 配置页「运行位置」三选一：auto 自动、local 只用本机、cloud 云端优先。 */
  const runLocation = description => Schema.union(['auto', 'local', 'cloud'].map(x => Schema.const(x))).default('auto').description(description)
  const cloudAsr = (engine, baseURL, model, apiKeyEnv, chunkSeconds) => group({
    baseURL: str(baseURL, 'API 地址'), model: str(model, '模型 ID'),
    models: Schema.dict(Schema.object({
      yuanPerMinute: Schema.number().min(0).required().description('该模型每分钟的估算单价（元）'),
      retires: Schema.string().description('官方预计停用日期 YYYY-MM-DD'),
    })).default(structuredClone(DEFAULT_ASR_MODELS[engine])).description('可选模型及各模型每分钟的估算单价（元）'),
    apiKeyEnv: str(apiKeyEnv, '凭据名，不填写密钥内容。使用密钥文件时是其中的名称；DSH 入口从“模型”页取密钥时，只有 MOSS Pro 使用此名称，密钥按该名称存入 DSH 凭据库'), chunkSeconds: num(chunkSeconds, 1, '每段秒数'),
    concurrency: num(3, 1, '长音频分段转写时，同时提交的最大段数'), timeoutSeconds: num(180, 1, '单次请求超时秒数'),
    yuanPerMinute: num(DEFAULT_ASR_MODELS[engine][model].yuanPerMinute, 0, '所选模型每分钟的估算单价（元）。同时配置模型单价表时，以表中该模型的单价为准。实际采用的单价为 0 时拒绝请求'),
    wordGapSeconds: num(1, 0, '词级时间戳合并为同一说话人发言的最大间隔（秒）；只对 Gemini 生效'),
  })
  const vision = (baseURL, model, apiKeyEnv) => group({
    baseURL: str(baseURL, 'API 地址'), model: str(model, '视觉模型 ID'), apiKeyEnv: str(apiKeyEnv, 'MCP 入口密钥文件中的凭据名'),
    timeoutSeconds: num(180, 1, '请求超时秒数'), maxTokens: num(2048, 1, '最大输出 token 数'),
    yuanPerMillionInputTokens: Schema.union([Schema.const(null), Schema.number().min(0)]).default(null).description('每百万输入 token 的单价（元），只用于估算费用；未配置时没有估算值，不影响请求'),
    yuanPerMillionOutputTokens: Schema.union([Schema.const(null), Schema.number().min(0)]).default(null).description('每百万输出 token 的单价（元），只用于估算费用；未配置时没有估算值，不影响请求'),
    videoFps: num(1, 0.01, '当前版本不读取此项，修改后没有效果'),
    videoTokensPerFrame: num(300, 1, '当前版本不读取此项，修改后没有效果'),
    tokensPerImage: num(2048, 1, '单张宫格的保守 token 预算'),
  })

  const Config = Schema.object({
    defaultAsr: str('moss', '没有语言提示时的语音引擎'),
    languageDefaults: Schema.dict(Schema.string()).default({ en: 'moss', de: 'parakeet', fr: 'parakeet', es: 'parakeet', it: 'parakeet', pt: 'parakeet', ru: 'parakeet', uk: 'parakeet', pl: 'parakeet', nl: 'parakeet', sv: 'parakeet', da: 'parakeet', no: 'parakeet', fi: 'parakeet', cs: 'parakeet', sk: 'parakeet', sl: 'parakeet', hr: 'parakeet', ro: 'parakeet', hu: 'parakeet', bg: 'parakeet', el: 'parakeet', et: 'parakeet', lv: 'parakeet', lt: 'parakeet' }).description('语言到默认语音引擎的映射'),
    fallback: Schema.array(Schema.string()).default([]).description('主引擎失败时依次尝试的备用语音引擎'),
    offlineOnly: Schema.boolean().default(false).description('停用云端处理、联网读取网页、网页存档和视频下载。已缓存的网页正文仍可查看，直至缓存过期。文字和图片仍会提供给当前会话的模型'),
    allowedRoots: Schema.array(Schema.string()).default([]).description('会话工作区以外允许读取的绝对目录'),
    maxTextChars: num(12000, 1, '工具正文最多保留的字符数'),
    maxInputGB: num(4, 0.001, '单个媒体文件的大小上限（GB）'),
    ffmpegPath: str(mediaCommand('ffmpeg'), 'ffmpeg 命令或可执行文件路径；Windows 默认通过 PATH 查找'),
    ffprobePath: str(mediaCommand('ffprobe'), 'ffprobe 命令或可执行文件路径；Windows 默认通过 PATH 查找'),
    timeoutSeconds: num(DEFAULT_TOOL_TIMEOUT_SECONDS, 1, 'DSH 入口一次工具调用的超时时间（秒）；MCP 入口使用 mcp.waitSeconds'),
    process: group({ timeoutSeconds: num(120, 1, '媒体子进程超时秒数'), killGraceMs: num(1000, 1, '终止进程的宽限毫秒数'), maxOutputMB: num(16, 1, '子进程输出上限（MB）'), batteryQos: Schema.union([Schema.const('utility'), Schema.const('default')]).default('utility').description('电池供电时 ffmpeg 解码的 QoS（仅 macOS）：utility 让系统多使用能效核，耗电约少一半、耗时约多一倍；default 与电源供电时相同') }),
    audio: group({ sampleRate: num(16000, 8000, '送交语音识别的音频采样率（Hz）'), silenceDb: num(-40, -120, '静音判定阈值（dB）'), silenceSeconds: num(0.5, 0.01, '静音最短秒数'), cutSearchSeconds: num(5, 0, '从切点向前查找静音的范围（秒）'), coverageToleranceSeconds: num(15, 0, '转写尾部允许未覆盖的秒数'), musicMinSeconds: num(8, 0, '检测疑似音乐时的最短段长（秒）'), musicCharsPerSecond: num(0.8, 0, '疑似音乐阈值（字/秒）：超过最短段长且文字密度低于此值时给出提示'), timestampToleranceSeconds: num(1, 0, '引擎时间戳超出分段末尾的容差秒数：超出的都截到分段末尾，超出容差的写进警告；开始于分段末尾之后的句子丢弃'), speakerOverlapSeconds: num(60, 0, '相邻转写分段重叠的秒数，用于统一说话人编号；只对标注说话人的引擎生效，每段因此多转写相同时长的音频。0 表示不重叠；两倍重叠秒数不小于分段秒数时也不重叠') }),
    asr: group({
      moss: group({ command: str(mediaCommand('speech'), 'macOS 本机 speech 的可执行文件路径'), model: str('int5', 'MOSS 模型或本机模型目录'), chunkSeconds: num(600, 1, '每段秒数'), maxTokensPerMinute: num(700, 1, '首次转写时，每分钟音频分配的生成 token 数。达到上限时，以两倍上限重新转写一次'), minTokens: num(256, 1, '单次调用 token 上限的最小值，保证短片段也能输出一句话的时间戳、说话人和正文'), estimatedRealtimeFactor: num(0.2, 0, '耗时估计：处理秒数/音频秒数，默认依据 M5 16GB 基准；0 表示未知'), timeoutSeconds: num(900, 1, '每段超时秒数') }),
      parakeet: group({ command: str(mediaCommand('speech'), 'macOS 本机 speech 的可执行文件路径'), model: str('aufklarer/Parakeet-TDT-v3-CoreML-INT8-30s', 'speech 0.0.29 固定的 Parakeet 模型'), cacheRoot: str(windows ? '~/AppData/Local' : '~/Library/Caches', 'speech 的缓存根目录，模型位于其下的 qwen3-speech/models'), chunkSeconds: num(30, 1, '每段秒数，最大 30'), estimatedRealtimeFactor: num(0.016, 0, '耗时估计：处理秒数/音频秒数，默认依据 M5 16GB 基准；0 表示未知'), timeoutSeconds: num(180, 1, '每段超时秒数') }),
      mimo: cloudAsr('mimo', CLOUD_BASE_URLS.mimo, 'mimo-v2.5-asr', 'MIMO_API_KEY', 40),
      openai: cloudAsr('openai', CLOUD_BASE_URLS.openai, 'gpt-transcribe', 'OPENAI_API_KEY', 45),
      'moss-pro': cloudAsr('moss-pro', CLOUD_BASE_URLS['moss-pro'], 'moss-transcribe-diarize-pro', 'MOSS_API_KEY', 600),
      gemini: cloudAsr('gemini', CLOUD_BASE_URLS.gemini, 'gemini-3.5-transcribe', 'GEMINI_API_KEY', 1200),
    }),
    vision: group({ default: str('dsh', '默认视觉引擎'), dsh: group({ model: str('deepseek-flash', 'DSH 中已注册且支持图片的模型'), provider: str('', '当前版本不读取此项，修改后没有效果'), yuanPerMillionInputTokens: num(2.4, 0, '每百万输入 token 的人民币保守估值'), yuanPerMillionOutputTokens: num(9.6, 0, '每百万输出 token 的人民币保守估值'), timeoutSeconds: num(180, 1, '请求超时秒数'), maxTokens: num(2048, 1, '最大输出 token 数'), tokensPerImage: num(2048, 1, '单张宫格 token 预算') }), openai: vision('https://api.openai.com/v1', '', 'OPENAI_API_KEY'), gemini: vision('https://generativelanguage.googleapis.com/v1beta', '', 'GEMINI_API_KEY') }),
    frames: group({ sceneThreshold: num(10, 0, '场景切换阈值（0～100）'), sceneFrames: Schema.union([Schema.const('keyframes'), Schema.const('all')]).default('keyframes').description('场景检测解码哪些帧：keyframes 只解码关键帧，耗时约为 all 的二十分之一、耗电约为 all 的六十分之一，切点落在关键帧上，相邻切点可能合并；all 逐帧解码，切点更准确'), overviewFrames: Schema.union([Schema.const('keyframes'), Schema.const('exact')]).default('keyframes').description('概览抽帧取哪里的画面：keyframes 把均匀分布的帧挪到附近的关键帧上（不越过和相邻帧的中点），每帧只解码一两帧，实测耗电少 25%–75%，视频越长，节省越多；exact 取计划时间上的画面，每帧要从前一个关键帧解码到这个时间'), dedupePixelDelta: num(24, 1, '去重：缩略图像素的灰度差超过此值即视为变化，取值 1–255'), dedupeMaxChangedPixels: num(0, 0, '去重：变化像素数不超过此值时视为重复帧'), gridCell: num(320, 192, '宫格中每幅画面的宽度和最大高度（像素），至少 192。单格总高度还包括时间码区域'), labelHeight: num(32, 24, '时间码区域高度（像素），至少 24，小于 gridCell 且不小于 labelFontSize 加 12'), labelFontSize: num(18, 10, '时间码字号，至少 10，且不超过 labelHeight 减 12'), fontFamily: str('Arial', '时间码字体家族'), gridQuality: num(85, 1, '宫格 JPEG 质量 1–100'), briefGrids: num(1, 1, '简略概览宫格数，最多 8'), standardGrids: num(4, 1, '标准概览宫格数，最多 8'), denseGrids: num(8, 1, '密集概览宫格数，最多 8'), zoomMaxEdge: num(960, 64, '放大帧的最长边（像素）'), concurrency: num(2, 1, '同时抽帧的进程数'), quality: num(3, 1, '抽帧的 JPEG 质量系数（ffmpeg 的 -q:v），数值越小画质越高，常用范围 2～31'), sceneTimeoutSeconds: num(120, 1, '场景检测的时限秒数。超过后改用均匀抽帧，同一文件不再重试，调大此值后重新检测'), sceneMaxMinutes: num(30, 0, '只为不超过此分钟数的视频检测场景切换，更长的视频按时间均匀取帧；0 表示都不检测'), maxZoomFrames: num(9, 1, '单次放大最多帧数') }),
    locate: group({ paddingSeconds: num(2, 0, '匹配窗口前后各扩展的秒数'), maxWindowSeconds: num(30, 1, '单个匹配窗口的最大时长（秒）'), maxWindows: num(4, 1, '最多返回的匹配窗口数'), maxEvidence: num(64, 1, '当前版本不读取此项，修改后没有效果') }),
    cloud: group({ maxMinutesPerDay: num(30, 0, '每天最多上传的媒体分钟数'), maxCostPerDay: num(10, 0, '每天云端费用上限（元），按估算单价累计'), timeZone: str(timeZone, '每日额度的时区（IANA 时区名）；默认跟随系统'), maxResponseMB: num(16, 1, '云端 JSON 响应大小上限（MB）'), promptOverheadTokens: num(512, 0, '估算视觉请求费用时，每张宫格图为提示文字预留的 token 数'), uploadTimeoutSeconds: num(300, 1, '上传后等待服务端处理文件的最长时间（秒）'), pollIntervalMs: num(1000, 100, '上传状态轮询间隔毫秒'), cleanupTimeoutSeconds: num(15, 1, '远端文件清理超时秒数') }),
    download: group({ command: str(mediaCommand('yt-dlp'), 'yt-dlp 命令或可执行文件路径；Windows 默认通过 PATH 查找'), dir: str('', '留空时使用 cache.dir 同级的 downloads 目录'), cookiesFile: str('', 'Netscape 格式的 Cookie 文件路径，只读取它的副本；不能与 download.cookiesFromBrowser 同时填写'), cookiesFromBrowser: Schema.union([Schema.string(), Schema.array(Schema.string())]).default('').description('下载用的浏览器 Cookie：一个浏览器，或按检测顺序排列的几个，例如 ["ego lite:日常", "chrome", "safari", "edge"]。ego lite、chrome、edge、safari 由插件读取（仅 macOS）：依次检查有没有 download.allowedHosts 中网站的登录 Cookie（只看本机 Cookie 的域名、名称和到期时间，哔哩哔哩看 SESSDATA），使用第一个有的浏览器，只导出这些网站及其上级域名的 Cookie，写入私有临时文件交给 yt-dlp，下载结束后删除；都没有时不带 Cookie。ego lite、chrome、edge 可在冒号后写个人资料名称，不写时用最近使用的个人资料，首次读取时，系统弹出钥匙串授权窗口，请求访问该浏览器的钥匙串项目（如“Chrome Safe Storage”）；safari 需要完全磁盘访问权限。其他浏览器名只能单独填写，原样交给 yt-dlp 的 --cookies-from-browser；不清除浏览器登录状态'), allowedHosts: Schema.array(Schema.string()).default(['www.bilibili.com', 'bilibili.com', 'b23.tv']).description('允许下载的视频网站主机'), speechHeight: num(480, 144, '以语音为主的内容下载时的最大画面高度（像素）'), visualHeight: num(720, 144, '以画面为主的内容下载时的最大画面高度（像素）'), retentionHours: num(24, 0.001, '下载的视频和音频的保留小时数，从下载完成或最近一次完整处理起算，取较晚者'), maxFileMB: num(512, 1, '单个下载文件（视频或音频）的大小上限（MB）'), maxTotalGB: num(2, 0.001, '下载目录总容量上限（GB）'), maxDurationMinutes: num(120, 1, '下载视频的时长上限（分钟）'), maxAudioMinutes: num(600, 1, '只下载音频（focus 为 audio）时的时长上限（分钟）'), timeoutSeconds: num(900, 1, '下载超时秒数'), socketTimeoutSeconds: num(30, 1, '网络读取超时秒数'), retries: num(3, 0, '网络失败重试次数'), cleanupIntervalSeconds: num(1800, 1, '到期清理的间隔秒数：下载的视频、缓存、屏幕截图和临时目录；默认 30 分钟，媒体运行时加载约 30 秒后先清理一次，仍在使用的文件会推迟清理') }),
    cache: group({ dir: str('~/.media-look/cache', '缓存目录；两个入口共用'), ttlDays: num(14, 0.001, '帧图、宫格、转写和清单的保留天数'), mediaFileTtlHours: num(24, 0.001, '缓存里音频和视频文件、屏幕截图和压缩包解出条目的保留小时数'), maxGB: num(2, 0.001, '缓存容量上限（GB）'), pruneIntervalSeconds: num(60, 0, '两次缓存容量回收之间的最短秒数；距上次回收不足这个时间时，写入缓存后不回收，由之后的写入或定时清理回收'), sourceCopyMinutes: num(10, 0, '其他卷上的音视频和文档要先整份复制到缓存；最后一次使用后保留副本的分钟数，期间再次查看不用重新复制，0 表示用完即删'), lockSeconds: num(3600, 1, '文件锁租约秒数'), lockWaitSeconds: num(30, 0, '等待文件锁的最长秒数') }),
    deniedPaths: Schema.array(Schema.string()).default([]).description('在默认清单之外禁止读写的路径，包括指向这些位置的符号链接'),
    defaultDeniedPathExceptions: Schema.array(Schema.string()).default([]).description('从默认禁止清单中移除的完整路径。明确禁止的路径和运行时保护的文件仍然禁止读写。'),
    mcp: group({ allowedRoots: Schema.array(Schema.string()).default(['~']).description('MCP 入口允许读取的目录'), waitSeconds: num(40, 0.001, 'MCP 每次调用的最长等待秒数，超时未完成时先返回「后台运行中」'), keepMinutes: num(10, 0.01, '已完成结果在内存中的保留时间（分钟）') }),
    keysFile: str('~/.media-look/private/keys.env', '云端密钥文件：MCP 入口一直读取；DSH 入口在 dsh.keySource 为 file 时读取'),
    dsh: group({
      keySource: Schema.union([Schema.const('models'), Schema.const('file')]).default('models').description('DSH 入口的云端密钥来源：models 用 DSH「模型」页中各提供方的 API 密钥和 API 地址，MOSS Pro 的密钥存在 DSH 凭据库；file 和 MCP 入口一样，用 keysFile 中的密钥、本配置中的 API 地址和模型'),
    }),
    doc: group({
      maxPages: num(1000, 1, '最多处理的 PDF 页、幻灯片页、EPUB 章节和工作表数量'),
      maxZipEntries: num(10000, 1, 'ZIP 条目上限'),
      maxUnzippedMB: num(512, 1, 'ZIP 条目解压后的总字节数、纯文本读取的原文件字节数，以及工作簿完整 Markdown 导出的 UTF-8 字节数上限（MB）'),
      maxXmlMB: num(16, 1, '单个 XML 部件的大小上限（MB）；XML 在本进程中解析，内存占用约为原文的几十倍'),
      renderDpi: num(144, 1, '页面渲染 DPI'),
      textChunkChars: num(3000, 1, '无标题文本的每节字数'),
      encodingMinScore: num(0.6, 0, '编码判断的最低分数（0～1），低于此值时按不确定处理'),
      sheetPreviewRows: num(30, 1, '每张表预览行数'),
      maxCells: num(200000, 1, '每张表最多读取的单元格数'),
      maxWorkbookCells: num(1000000, 1, '整个工作簿最多读取的单元格数；多张表指向同一个部件时也按此上限读取'),
      office: group({
        kit: str(programs.kit, 'LibreOffice 套件入口的绝对路径；Windows 默认查找 App 内的套件'),
        timeoutSeconds: num(120, 1, '文档转换超时秒数'),
        automation: Schema.boolean().default(true).description('允许通过相应应用导出 iWork 文档'),
      }),
    }),
    ocr: group({
      local: group({
        python: str('~/.media-look/ocr/venv/bin/python', '本机文字识别专用的 Python'),
        modelsDir: str('~/.media-look/ocr/paddlex', '本机识别模型目录'),
        engine: Schema.union(['onnxruntime', 'paddle'].map(x => Schema.const(x))).default('onnxruntime'),
        model: Schema.union(['small', 'medium'].map(x => Schema.const(x))).default('small'),
        retryModel: Schema.union(['small', 'medium'].map(x => Schema.const(x))).default('small').description('识别分数低时重新识别使用的模型档位；默认 small 表示不升级，medium 模型需要另行安装'),
        idleSeconds: num(300, 1, '空闲后关闭进程的秒数'),
        timeoutSeconds: num(120, 1, '每页本机识别超时时间（秒）'),
      }),
      layout: group({
        enabled: Schema.boolean().default(true).description('允许本机版面解析；关闭后 PaddleOCR-VL 和 LightOnOCR-3 都不启动'),
        runLocation: runLocation('版面解析的运行位置：auto 按电源和网络选择（规则见 ocr.pluggedCloudWhenSlow、ocr.batteryCloudFirst），调用可以明确要求云端；local 只用本机，调用要求云端时拒绝，不检查网络；cloud 云端优先，离线、未配置 API 密钥或超出每日上限时改用本机；电池供电且离线时暂停版面解析'),
        engines: Schema.array(Schema.union(LAYOUT_ENGINES.map(x => Schema.const(x)))).default([...LAYOUT_ENGINES]).description('本机版面引擎的使用顺序：paddle-vl 是 PaddleOCR-VL（默认模型 PaddleOCR-VL-1.8），lighton 是 LightOnOCR-3；前一个未安装、启动失败、超时或出错时使用下一个；不能为空或重复'),
        idleSeconds: num(300, 1, '本机版面引擎空闲后关闭进程的秒数，两个引擎共用'),
        lighton: group({
          python: str('~/.media-look/ocr/vlm-venv/bin/python', 'LightOnOCR-3 使用的 Python（vlm-venv 环境）'),
          modelsDir: str('~/.media-look/ocr/models/LightOnOCR-3-0.8B', 'LightOnOCR-3-0.8B 模型目录'),
          maxTokens: num(3072, 1, '每页最多生成的 token 数'),
          temperature: num(0.2, 0, '采样温度'),
          topP: num(0.9, 0, '累积采样概率，大于 0 且不超过 1'),
          timeoutSeconds: num(240, 1, '每页解析超时秒数'),
        }),
        'paddle-vl': group({
          python: str('~/.media-look/ocr/paddle-vl/venv/bin/python', 'PaddleOCR-VL 版面检测进程（PaddleX）使用的 Python'),
          serverPython: str('~/.media-look/ocr/vlm-venv/bin/python', '运行 mlx_vlm.server 的 Python，与 LightOnOCR-3 共用 vlm-venv 环境'),
          modelDir: str('~/.media-look/ocr/paddle-vl/models/PaddleOCR-VL-1.8', 'PaddleOCR-VL 模型目录，默认是安装脚本安装的 PaddleOCR-VL-1.8；也可以指向 PaddleOCR-VL-1.6 的目录'),
          layoutModelDir: str('~/.media-look/ocr/paddle-vl/models/PP-DocLayoutV3', 'PP-DocLayoutV3 版面检测模型目录'),
          maxConcurrentBlocks: num(4, 1, '服务同时解码的块数，传给 mlx_vlm.server 的 --max-num-seqs；值越大内存占用越高，不限制时实测达到 9.4 GB'),
          chart: Schema.boolean().default(false).description('开启后识别图表，图表块附带数据表；图表块的输出可达 4,096 个 token，这类页的耗时明显增加'),
          maxEdge: num(2048, 256, '页面图最长边超过这个像素数时先缩小再解析，取值 256–8192 的整数'),
          maxBlockTokens: num(4096, 1, '每个块的生成 token 数上限，传给 PaddleX 的 max_new_tokens。任一块返回的结束原因为 length 时，本页记为截断'),
          truncatedRetries: num(1, 0, '有块达到输出上限时整页重新解析的次数，取值 0–3 的整数，0 表示不重新解析'),
          timeoutSeconds: num(240, 1, '每次解析一页的超时秒数，重新解析时重新计时'),
          startupTimeoutSeconds: num(120, 1, '从启动进程到服务就绪的超时秒数'),
        }),
      }),
      minScore: num(0.6, 0, '文字行的低分阈值（0～1）'),
      lowScoreRatio: num(0.3, 0, '低分文字行占比超过此值时，若 retryModel 与当前模型不同且可用，则尝试重新识别并择优保留结果。韩语不重试。取值为 0～1'),
      maxPagesPerCall: num(50, 1, '一次查找最多识别的页数'),
      maxInputPixels: num(16000000, 1, '识别输入图像的像素上限，超过时先缩小再识别'),
      runLocation: runLocation('文字识别的运行位置：auto 按电源和网络选择（规则见 ocr.pluggedCloudWhenSlow、ocr.batteryCloudFirst）；local 只用本机，不检查网络；cloud 云端优先，离线、未配置 API 密钥或超出每日上限时改用本机；电池供电且离线时暂停文字识别'),
      batteryCloudFirst: Schema.boolean().default(true).description('电池供电且在线时，文字识别和版面解析优先使用云端'),
      pluggedCloudWhenSlow: Schema.boolean().default(true).description('电源供电且在线时，本机文字识别过慢、不可用或版面解析失败时允许改用云端'),
      cloud: group({
        provider: Schema.union(['gemini', 'openai'].map(x => Schema.const(x))).default('gemini').description('云端文字识别和版面解析使用的官方服务'),
        gemini: group({
          baseURL: str(CLOUD_BASE_URLS.gemini, 'Gemini API 地址'),
          model: str(OCR_RECOMMENDED.gemini, 'Gemini OCR 模型'),
          keyEnv: str('GEMINI_API_KEY', 'keysFile 中的凭据名'),
          maxOutputTokens: num(16384, 1, '每页最多输出的 token 数'),
          yuanPerPage: num(DEFAULT_OCR_PRICES.gemini[OCR_RECOMMENDED.gemini], 0, '每页的估算单价（元）'),
          prices: Schema.dict(Schema.number().min(0)).default({ ...DEFAULT_OCR_PRICES.gemini }).description('模型单价表：模型 ID 对应每页的估算单价（元）'),
        }),
        openai: group({
          baseURL: str(CLOUD_BASE_URLS.openai, 'OpenAI API 地址'),
          model: str(OCR_RECOMMENDED.openai, 'OpenAI OCR 模型'),
          keyEnv: str('OPENAI_API_KEY', 'keysFile 中的凭据名'),
          reasoningEffort: Schema.union(['none', 'low', 'medium', 'high'].map(x => Schema.const(x))).default('none').description('推理强度，推理 token 按输出计费；gpt-6.1-terra 支持 none，gpt-6.1-sol 最低是 low'),
          maxOutputTokens: num(16384, 1, '每页最多输出的 token 数，含推理 token'),
          yuanPerPage: num(DEFAULT_OCR_PRICES.openai[OCR_RECOMMENDED.openai], 0, '每页的估算单价（元）'),
          prices: Schema.dict(Schema.number().min(0)).default({ ...DEFAULT_OCR_PRICES.openai }).description('模型单价表：模型 ID 对应每页的估算单价（元）'),
        }),
      }),
    }),
    web: group({
      timeoutSeconds: num(15, 0.001, '直接网页请求超时秒数'), maxPageMB: num(10, 0.001, '网页解压后的大小上限（MB）'),
      extractTimeoutSeconds: num(20, 0.001, '识别网页正文的时限秒数，超过后改为提取整页文字'),
      maxDownloadMB: num(200, 0.001, '网页文件下载大小上限（MB）'), maxRedirects: num(5, 0, '最多跟随跳转次数'),
      allowFakeIpRange: Schema.boolean().default(true).description('允许域名解析到 Fake IP 网段：DNS 同时返回 198.18.0.0/15 中的地址和 IPv6 地址时，只连接该 IPv4 地址；仅返回 IPv6 地址时，允许 2001:2::/48 中的 Fake IP；私有地址、回环地址、其他保留地址和 Fake IP 字面量仍受限制'),
      allowedPorts: Schema.array(Schema.number()).default([80, 443]).description('允许请求的端口'),
      userAgent: str('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 media-look/0.1', '直接请求的 User-Agent'),
      minTextChars: num(200, 1, '普通网页读取的正文最少字符数；少于此数时按未读到正文处理'), cacheMinutes: num(60, 0, '网页缓存有效分钟数'), siteMemoryDays: num(7, 0, `记录各站点可用读取方式的天数；微博、小红书读取的停止记录也按此天数保留，但至少 ${SOCIAL_STOP_MIN_DAYS} 天，设为 0 时仍保留 ${SOCIAL_STOP_MIN_DAYS} 天`),
      cookies: Schema.array(Schema.object({ hosts: Schema.array(Schema.string()).required(), file: Schema.string().required() })).default([]).description('经用户批准的站点 Cookie 副本，hosts 包含对应的子域名'),
      chrome: group({ path: str(programs.browser, '本机 Chrome 或 Edge 的绝对路径'), maxBrowsers: num(2, 1, '并行无头 Chrome 数'), pageTimeoutSeconds: num(30, 0.001, 'Chrome 单页超时秒数'), viewportWidth: num(1280, 64, '截图视口宽度（像素）'), maxScreenshotHeight: num(16384, 64, '截图高度上限（像素），超出部分截断并在结果中说明；Chrome 最多截取 16384 像素，更大的值按 16384 处理') }),
      ego: group({ command: str('~/.local/bin/ego-browser', 'Ego 命令绝对路径或 ~/ 路径'), sites: Schema.array(Schema.string()).default([]).description('用户指定允许使用 Ego 的网站'), timeoutSeconds: num(60, 0.001, 'Ego 读取超时秒数') }),
      archive: group({ enabled: Schema.boolean().default(false).description('允许将公开 HTTPS 网址发送给 Internet Archive 查询已有快照，默认关闭'), maxPerDay: num(20, 1, '每天最多查询已有快照的次数'), timeoutSeconds: num(15, 0.001, '一次存档查询及读取的总超时秒数') }),
      social: group({
        enabled: Schema.boolean().default(false).description(`读取单条微博和小红书笔记，默认关闭；开启前先更新 MCP 安装包，旧版本不支持 web.social，读到这一组会无法启动。开启后，web.social.sites 中选择的网站在 web.cookies 登记了 Cookie 副本时（微博登记 weibo.cn，小红书登记 xiaohongshu.com），用无头 Chrome 加 Cookie 副本打开微博移动页或小红书笔记页；打开过程中出现下列任一情况时停止读取，也不换其他读取方式重试：跳转到登录页、访客页、验证页或风控页；离开这个网站；内容已删除，或打开的不是请求的那一条。停止记录按网站或链接存在数据目录，至少保留 ${SOCIAL_STOP_MIN_DAYS} 天（web.siteMemoryDays 更大时按它）。记在网站上的停止原因对这个网站的所有网址都有效。不满足这些条件时，这两个网站照常按其他读取方式依次尝试，但不使用 Cookie 副本，遇到登录页、访客页或验证页就停止。小红书能否读取取决于平台风控，可能无法读取。${SOCIAL_RISK}`),
        sites: Schema.array(Schema.union(SOCIAL_SITES.map(x => Schema.const(x)))).default([]).description(`开启读取的网站：weibo 是微博（weibo.com/<uid>/<id>、weibo.com/detail/<mid>、m.weibo.cn/detail/<id>、m.weibo.cn/status/<id>、m.weibo.cn/<uid>/<id>），xiaohongshu 是小红书（xiaohongshu.com/explore/<id>、xiaohongshu.com/discovery/item/<id>、xiaohongshu.com/user/profile/<uid>/<id> 和 xhslink.com 短链）；默认都不选，不能重复。${SOCIAL_RISK}`),
        maxPerMinute: Schema.number().min(1).max(SOCIAL_MAX_PER_MINUTE).default(6).description(`同一网站每分钟的读取次数上限，取值 1–${SOCIAL_MAX_PER_MINUTE} 的整数；超过时等待，同一网站同时只读取一条，两个入口共用计数。${SOCIAL_RISK}`),
      }),
    }),
    look: group({
      detail: Schema.union([Schema.const('brief'), Schema.const('standard'), Schema.const('dense')]).default('brief').description('look 概览的画面密度'),
      screen: group({ enabled: Schema.boolean().default(true).description('允许查看屏幕和窗口：look(target="screen") 截取屏幕，window 列出窗口；截图只保存在本机缓存并返回给调用方') }),
      folder: group({ maxItems: num(200, 1, '文件夹和压缩包一次最多列出的项数，超过时写明还有多少项未列出'), metadataConcurrency: num(4, 1, '文件夹概览同时读取元数据的最大项数') }),
      image: group({ maxInputMB: num(64, 0.001, '单张图片文件大小上限（MB）'), maxEdge: num(1568, 64, '返回图片的长边上限（像素），最大 8192'), maxPixels: num(1600000, 4096, '返回图片的总像素上限，最大 16777216'), maxInputPixels: num(100000000, 1, '图片像素数超过此值时不解码，直接报告文件过大'), jpegQuality: num(88, 1, 'JPEG 质量 1–100'), pngMaxMB: num(1.5, 0.001, '截图类 PNG 超过此大小时改用 JPEG，最大 20'), tallRatio: num(2.5, 1.01, '长宽比超过此值视为长图'), tileOverlap: num(0.05, 0, '长图分段之间重叠的比例，小于 0.5'), maxUpscale: num(2, 1, '最大放大倍数，最大 8') }),
      budget: group({ lookImages: num(4, 1, 'look 每次最多返回的图片数，最大 20'), zoomImages: num(6, 1, 'look_zoom 每次最多返回的图片数，最大 20'), textChars: num(6000, 100, '每次结果里素材文字的字符上限') }),
    }),
    router: group({ runLocation: runLocation('语音转写的运行位置：auto 按电源和网络选择（规则见 router.pluggedCloudWhenSlow、router.batteryCloudFirst）；local 只用本机，会话指定云端引擎时拒绝，不检查网络；cloud 云端优先，离线、未配置 API 密钥或超出每日上限时改用本机；电池供电且离线时暂停转写'), slowSeconds: num(40, 1, '本机慢任务阈值（秒）：运行位置为“自动”并开启对应开关时，预计本机耗时超过此值会优先尝试云端；默认按各模型最近 5 次的单位耗时估算；上传仍受上传许可和每日上限限制；语音转写和文字识别共用'), pluggedCloudWhenSlow: Schema.boolean().default(true).description('电源供电且在线时，本机转写过慢或不可用时允许改用云端'), speedSamples: num(5, 1, '每种模型保留的速度样本数'), power: Schema.union([Schema.const('auto'), Schema.const('ac'), Schema.const('battery')]).default('auto').description('电源状态：auto 在 macOS 读取 pmset，Windows 按电源供电处理；也可固定为 ac 或 battery'), cloudAsr: str('gemini', '云端转写引擎，自动模式优先使用云端或改用云端时都使用此引擎'), batteryCloudFirst: Schema.boolean().default(true).description('电池供电且在线时，转写优先使用云端'), environmentCacheSeconds: num(30, 0, '电源和网络状态缓存秒数'), networkTimeoutMs: num(3000, 100, '探测网络的超时毫秒数') }),
  })

  /** 补全配置并在加载时检查互相约束的字段。
   * @param {object} raw cordis.yml 配置。
   * @returns {object} 已补全且有效的配置。
   */
  function resolveConfig(raw = {}) {
    if (raw.mcp && Object.hasOwn(raw.mcp, 'keysFile')) throw Error('mcp.keysFile 已改名为顶层 keysFile')
    raw = upgradeLegacyConfig(raw)
    const c = Config(raw)
    for (const [name, value] of Object.entries({
      'doc.maxPages':c.doc.maxPages, 'doc.maxZipEntries':c.doc.maxZipEntries, 'doc.maxUnzippedMB':c.doc.maxUnzippedMB, 'doc.maxXmlMB':c.doc.maxXmlMB,
      'doc.renderDpi':c.doc.renderDpi, 'doc.textChunkChars':c.doc.textChunkChars, 'doc.sheetPreviewRows':c.doc.sheetPreviewRows,
      'doc.maxCells':c.doc.maxCells, 'doc.maxWorkbookCells':c.doc.maxWorkbookCells, 'doc.office.timeoutSeconds':c.doc.office.timeoutSeconds, 'ocr.maxPagesPerCall':c.ocr.maxPagesPerCall, 'look.folder.maxItems':c.look.folder.maxItems, 'look.folder.metadataConcurrency':c.look.folder.metadataConcurrency,
      'ocr.maxInputPixels':c.ocr.maxInputPixels, 'ocr.local.idleSeconds':c.ocr.local.idleSeconds, 'ocr.local.timeoutSeconds':c.ocr.local.timeoutSeconds,
      'ocr.layout.idleSeconds':c.ocr.layout.idleSeconds, 'ocr.layout.lighton.maxTokens':c.ocr.layout.lighton.maxTokens, 'ocr.layout.lighton.timeoutSeconds':c.ocr.layout.lighton.timeoutSeconds,
      'ocr.layout.paddle-vl.maxConcurrentBlocks':c.ocr.layout['paddle-vl'].maxConcurrentBlocks, 'ocr.layout.paddle-vl.maxBlockTokens':c.ocr.layout['paddle-vl'].maxBlockTokens, 'ocr.layout.paddle-vl.timeoutSeconds':c.ocr.layout['paddle-vl'].timeoutSeconds,
      'ocr.layout.paddle-vl.startupTimeoutSeconds':c.ocr.layout['paddle-vl'].startupTimeoutSeconds,
      'router.speedSamples':c.router.speedSamples, 'router.slowSeconds':c.router.slowSeconds,
    })) if (!Number.isSafeInteger(value) || value < 1) throw Error(name + ' 必须是正整数')
    for (const [name, value] of Object.entries({'doc.encodingMinScore':c.doc.encodingMinScore, 'ocr.minScore':c.ocr.minScore, 'ocr.lowScoreRatio':c.ocr.lowScoreRatio})) {
      if (!Number.isFinite(value) || value < 0 || value > 1) throw Error(name + ' 必须在 0 到 1 之间')
    }
    if (!(windows && c.doc.office.kit === '') && !isAbsolute(c.doc.office.kit)) throw Error('doc.office.kit 必须是绝对路径')
    const { layout, cloud } = c.ocr, { lighton, 'paddle-vl': paddleVl } = layout
    if (!layout.engines.length) throw Error('ocr.layout.engines 不能为空，可选 ' + LAYOUT_ENGINES.join('、'))
    // schemastery 的数组校验放过 null 元素（YAML 里空的「-」或「~」），这里逐项再查一遍。
    if (!layout.engines.every(id => LAYOUT_ENGINES.includes(id))) throw Error('ocr.layout.engines 只能包含 ' + LAYOUT_ENGINES.join('、'))
    const repeated = layout.engines.findIndex((id, index) => layout.engines.indexOf(id) !== index)
    if (repeated >= 0) throw Error('ocr.layout.engines 中的引擎不能重复：' + layout.engines[repeated])
    if (!Number.isFinite(lighton.temperature) || lighton.temperature < 0) throw Error('ocr.layout.lighton.temperature 必须是大于或等于 0 的数字')
    if (!(lighton.topP > 0 && lighton.topP <= 1)) throw Error('ocr.layout.lighton.topP 必须大于 0 且不超过 1')
    if (!Number.isInteger(paddleVl.maxEdge) || paddleVl.maxEdge > 8192) throw Error('ocr.layout.paddle-vl.maxEdge 必须是 256–8192 的整数')
    if (!Number.isInteger(paddleVl.truncatedRetries) || paddleVl.truncatedRetries > 3) throw Error('ocr.layout.paddle-vl.truncatedRetries 必须是 0–3 的整数')
    for (const name of ['gemini', 'openai']) {
      const rawOcr = raw.ocr?.cloud?.[name] ?? {}
      const settings = cloud[name], endpoint = new URL(settings.baseURL)
      const loopback = endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
      if ((endpoint.protocol !== 'https:' && !loopback) || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) throw Error(`ocr.cloud.${name}.baseURL 必须是 HTTPS 地址（本机回环地址可用 HTTP），且不含用户名、密码、查询参数和 # 片段`)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(settings.keyEnv)) throw Error(`ocr.cloud.${name}.keyEnv 必须是凭据名（字母、数字和下划线，不以数字开头），不能填写密钥内容`)
      if (!settings.model || /\s/.test(settings.model)) throw Error(`ocr.cloud.${name}.model 必须填写模型 ID，且不含空格`)
      if (name === 'openai' && settings.model === 'gpt-6.1-sol') {
        if (rawOcr.reasoningEffort === 'none') throw Error('使用 gpt-6.1-sol 时，请将 ocr.cloud.openai.reasoningEffort 设为 low 或更高。')
        if (rawOcr.reasoningEffort == null) settings.reasoningEffort = 'low'
      }
      if (!Number.isSafeInteger(settings.maxOutputTokens) || settings.maxOutputTokens < 1) throw Error(`ocr.cloud.${name}.maxOutputTokens 必须是正整数`)
      if (!Number.isFinite(settings.yuanPerPage) || settings.yuanPerPage <= 0) throw Error(`ocr.cloud.${name}.yuanPerPage 必须是正数`)
      const mergedPrices = { ...DEFAULT_OCR_PRICES[name] }
      if (rawOcr.prices) {
        for (const [id, price] of Object.entries(settings.prices)) {
          if (!id || /\s/.test(id)) throw Error(`ocr.cloud.${name}.prices 中的模型 ID 不能为空或含空格`)
          if (!Number.isFinite(price) || price <= 0) throw Error(`ocr.cloud.${name}.prices 中的每页估价必须是正数`)
          mergedPrices[id] = price
        }
      }
      settings.prices = mergedPrices
      if (!Object.hasOwn(settings.prices, settings.model)) throw Error(`ocr.cloud.${name}.model 不在单价表中：${settings.model}。请在 ocr.cloud.${name}.prices 中添加该模型的每页单价`)
      if (rawOcr.yuanPerPage !== undefined && rawOcr.prices?.[settings.model] === undefined) {
        settings.prices[settings.model] = settings.yuanPerPage
      } else {
        settings.yuanPerPage = settings.prices[settings.model]
      }
    }
    const names = new Set(['moss', 'parakeet', 'mimo', 'openai', 'gemini', 'moss-pro'])
    for (const name of [c.defaultAsr, ...Object.values(c.languageDefaults), ...c.fallback]) if (!names.has(name)) throw Error(`未知语音引擎：${name}`)
    if (!['dsh', 'openai', 'gemini'].includes(c.vision.default)) throw Error('vision.default 只能是 dsh、openai 或 gemini')
    if (c.asr.parakeet.chunkSeconds > 30) throw Error('Parakeet 每段不能超过 30 秒')
    if (c.asr.parakeet.model !== 'aufklarer/Parakeet-TDT-v3-CoreML-INT8-30s') throw Error('asr.parakeet.model 不能修改：speech 0.0.29 的 Parakeet CLI 使用固定模型')
    for (const x of Object.values(c.asr)) if ('concurrency' in x && !Number.isInteger(x.concurrency)) throw Error('asr 下各云端引擎的 concurrency 必须是整数')
    for (const engine of ['mimo', 'openai', 'gemini', 'moss-pro']) {
      const rawAsr = raw.asr?.[engine] ?? {}
      const settings = c.asr[engine]
      const defaultModels = structuredClone(DEFAULT_ASR_MODELS[engine])
      const mergedModels = { ...defaultModels }
      if (rawAsr.models) {
        for (const [id, spec] of Object.entries(settings.models)) {
          if (!id || /\s/.test(id)) throw Error(`asr.${engine}.models 中的模型 ID 不能为空或含空格`)
          if (spec.retires !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(spec.retires)) throw Error(`asr.${engine}.models.${id}.retires 必须是 YYYY-MM-DD 日期`)
          mergedModels[id] = { ...(defaultModels[id] ?? {}), ...structuredClone(spec) }
        }
      }
      for (const [id, spec] of Object.entries(mergedModels)) {
        if (!Number.isFinite(spec.yuanPerMinute) || spec.yuanPerMinute < 0) throw Error(`asr.${engine}.models.${id}.yuanPerMinute 必须是非负有限数`)
      }
      settings.models = mergedModels
      if (!settings.model || /\s/.test(settings.model)) throw Error(`asr.${engine}.model 必须填写模型 ID，且不含空格`)
      if (!Object.hasOwn(settings.models, settings.model)) throw Error(`asr.${engine}.model 不在可选模型表中：${settings.model}。请在 asr.${engine}.models 中添加该模型及单价`)
      if (rawAsr.yuanPerMinute !== undefined && rawAsr.models?.[settings.model]?.yuanPerMinute === undefined) {
        if (!Number.isFinite(settings.yuanPerMinute) || settings.yuanPerMinute < 0) throw Error(`asr.${engine}.yuanPerMinute 必须是非负有限数`)
        settings.models[settings.model].yuanPerMinute = settings.yuanPerMinute
      } else {
        settings.yuanPerMinute = settings.models[settings.model].yuanPerMinute
      }
    }
    if ([c.frames.briefGrids, c.frames.standardGrids, c.frames.denseGrids].some(n => !Number.isInteger(n) || n > 8)) throw Error('frames.briefGrids、frames.standardGrids、frames.denseGrids 必须是 1–8 的整数')
    if (c.frames.labelHeight >= c.frames.gridCell || c.frames.labelFontSize + 12 > c.frames.labelHeight || c.frames.gridQuality > 100) throw Error('frames 的宫格标签或质量配置超出范围：labelHeight 必须小于 gridCell，labelFontSize 加 12 不超过 labelHeight，gridQuality 不超过 100')
    if (c.frames.sceneThreshold > 100 || c.frames.dedupePixelDelta > 255 || ![c.frames.dedupePixelDelta, c.frames.dedupeMaxChangedPixels].every(Number.isInteger)) throw Error('frames 的抽帧阈值超出范围：sceneThreshold 不超过 100，dedupePixelDelta 为不超过 255 的整数，dedupeMaxChangedPixels 为整数')
    // 浏览器列表有误时在这里报错（例如 ego lite 不在 macOS 上），下载时不再检查。
    if (cookieSources(c.download.cookiesFromBrowser, platform).length && c.download.cookiesFile) throw Error('download.cookiesFile 和 download.cookiesFromBrowser 只能填写一个')
    if (![c.download.speechHeight, c.download.visualHeight, c.download.retries].every(Number.isInteger)) throw Error('download.speechHeight、download.visualHeight 和 download.retries 必须是整数')
    new Intl.DateTimeFormat('en', { timeZone: c.cloud.timeZone })
    for (const settings of [...['mimo', 'openai', 'gemini', 'moss-pro'].map(engine=>c.asr[engine]), c.vision.openai, c.vision.gemini]) {
      const url = new URL(settings.baseURL)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search) throw Error('asr 和 vision 下的 baseURL 必须是 HTTP 或 HTTPS 地址，且不含用户名、密码和查询参数')
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(settings.apiKeyEnv)) throw Error('asr 和 vision 下的 apiKeyEnv 必须是凭据名（字母、数字和下划线，不以数字开头）')
    }
    if (!['mimo', 'openai', 'gemini', 'moss-pro'].includes(c.router.cloudAsr)) throw Error('router.cloudAsr 必须是云端语音引擎')
    const image = c.look.image, budget = c.look.budget
    if (![image.maxEdge, image.maxPixels, image.maxInputPixels, image.jpegQuality, budget.lookImages, budget.zoomImages, budget.textChars].every(Number.isInteger)) throw Error('look.image 的尺寸和质量、look.budget 的张数和字数必须是整数')
    if (image.maxEdge > 8192 || image.maxPixels > 16777216 || image.jpegQuality > 100 || image.pngMaxMB > 20 || image.tileOverlap >= 0.5 || image.maxUpscale > 8 || budget.lookImages > 20 || budget.zoomImages > 20) throw Error('look.image 或 look.budget 超出范围：maxEdge≤8192，maxPixels≤16777216，jpegQuality≤100，pngMaxMB≤20，tileOverlap<0.5，maxUpscale≤8，lookImages 和 zoomImages≤20')
    const web = c.web
    if (!Number.isSafeInteger(web.archive.maxPerDay)) throw Error('web.archive.maxPerDay 必须是正整数')
    if (!web.allowedPorts.length || web.allowedPorts.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) throw Error('web.allowedPorts 必须是非空的 1–65535 整数列表')
    const hostValid = host => /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(host)
    for (const cookie of web.cookies) {
      if (!cookie.hosts.length || cookie.hosts.some(host => !hostValid(host))) throw Error('web.cookies.hosts 不能为空，且只能填主机名')
      if (!isAbsolute(cookie.file) && !fromHome(cookie.file)) throw Error('web.cookies.file 必须是绝对路径或以 ~/ 开头')
    }
    if (web.chrome.path !== '' && !isAbsolute(web.chrome.path)) throw Error('web.chrome.path 必须是绝对路径')
    if (!isAbsolute(web.ego.command) && !fromHome(web.ego.command)) throw Error('web.ego.command 必须是绝对路径或以 ~/ 开头')
    if (web.ego.sites.some(host => !hostValid(host))) throw Error('web.ego.sites 只能填主机名')
    for (const [name, value] of Object.entries({ maxRedirects: web.maxRedirects, minTextChars: web.minTextChars, 'chrome.maxBrowsers': web.chrome.maxBrowsers, 'chrome.viewportWidth': web.chrome.viewportWidth, 'chrome.maxScreenshotHeight': web.chrome.maxScreenshotHeight })) if (!Number.isSafeInteger(value)) throw Error(`web.${name} 必须是整数`)
    if (/[\r\n]/.test(web.userAgent) || !web.userAgent.trim()) throw Error('web.userAgent 必须是非空的单行文字')
    // schemastery 的数组校验放过 null 元素（YAML 里空的「-」或「~」），这里逐项再查一遍。
    if (!web.social.sites.every(site => SOCIAL_SITES.includes(site))) throw Error('web.social.sites 只能包含 ' + SOCIAL_SITES.join('、'))
    const repeatedSite = web.social.sites.findIndex((site, index) => web.social.sites.indexOf(site) !== index)
    if (repeatedSite >= 0) throw Error('web.social.sites 中的网站不能重复：' + web.social.sites[repeatedSite])
    if (!Number.isSafeInteger(web.social.maxPerMinute) || web.social.maxPerMinute < 1 || web.social.maxPerMinute > SOCIAL_MAX_PER_MINUTE) throw Error(`web.social.maxPerMinute 必须是 1–${SOCIAL_MAX_PER_MINUTE} 的整数`)
    return c
  }
  return { Config, resolveConfig }
}

/** 语言提示的路由键：小写并去掉地区后缀，例如 zh-CN → zh。
 * @param {string|undefined} language 调用方给的语言提示。
 * @returns {string|undefined} languageDefaults 的键。
 */
export function languageKey(language) { return language?.toLowerCase().split('-')[0] }

// 同组字段名只差一两次插入、删除或替换时，按拼写错误处理。相邻字符交换计为两次替换。
function nearField(key, name) {
  if (Math.abs(key.length - name.length) > 2) return false
  let row = Array.from({ length: name.length + 1 }, (_, index) => index)
  for (let i = 1; i <= key.length; i++) {
    const next = [i]
    for (let j = 1; j <= name.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(key[i - 1] !== name[j - 1]))
    }
    row = next
  }
  return row[name.length] <= 2
}

/** 按配置定义复制已知字段。字典键（例如模型 ID）由用户指定，只检查字典值中的字段。 */
export function knownConfig(schema, raw) {
  const ignoredFields = [], typos = [], dotted = []
  function knownPath(type, key) {
    for (const field of key.split('.')) {
      if (type.type === 'object' && Object.hasOwn(type.dict, field)) type = type.dict[field]
      else if (type.type === 'dict' && field) type = type.inner
      else if (type.type === 'array' && /^[0-9]+$/.test(field)) type = type.inner
      else return false
    }
    return true
  }
  function visit(type, value, path) {
    if (type?.type === 'array' && Array.isArray(value)) return value.map((item, i) => visit(type.inner, item, `${path}${i}.`))
    if (!value || typeof value !== 'object' || Array.isArray(value) || !['dict', 'object'].includes(type?.type)) return value
    const entries = []
    for (const [key, item] of Object.entries(value)) {
      const name = path + key
      if (type.type === 'object' && !Object.hasOwn(type.dict, key)) {
        if (key.includes('.') && knownPath(type, key)) dotted.push(name)
        else if (Object.keys(type.dict).some(field => nearField(key, field))) typos.push(name)
        else ignoredFields.push(name)
        continue
      }
      const child = type.type === 'dict' ? type.inner : type.dict[key]
      entries.push([key, visit(child, item, name + '.')])
    }
    return Object.fromEntries(entries)
  }
  return { raw: visit(schema, raw, ''), ignoredFields, typos, dotted }
}

/** 只用影响识别内容的配置构造缓存键，调价和并发调整不重发音轨。
 * @param {object} settings 引擎配置。
 * @returns {object} 识别参数。
 */
export function asrCacheSpec(settings) {
  return Object.fromEntries(['command','model','baseURL','maxTokensPerMinute','minTokens','wordGapSeconds'].filter(key=>settings[key]!==undefined).map(key=>[key,settings[key]]))
}
