/** 四个工具给模型看的说明和参数说明；MCP 和 DSH 两个入口共用，各自转成自己的参数格式。用词规范见 DESIGN.md，`test/copy-style.test.js` 拦截已知的口语词。 */

/** 任务未完成、在后台继续时结果的标题；验收脚本按它判断是否继续轮询。 */
export const PENDING_TITLE = '【后台运行中】'

/** 转写引擎的可选值，本机在前。 */
export const ENGINES = ['moss', 'parakeet', 'gemini', 'openai', 'mimo', 'moss-pro']

/** 会话模型主动请求的文字识别或版面解析：ocr 提取文字，layout 进行版面解析（通常使用本机），cloud 使用云端模型进行版面解析。 */
export const ASSISTS = ['ocr', 'layout', 'cloud']

/** 下载侧重的可选值。 */
export const FOCUS = ['auto', 'speech', 'visual', 'audio']

const PARAMS = {
  about: '要查找的内容；查看视频和音频时同时返回最相关的时间段',
  dryRun: '仅探测：返回大小、时长、预计耗时和费用，不转写、不下载',
  language: '语言提示，例如 zh、en、de；用于语音转写和文字识别',
  engine: '指定转写引擎：moss、parakeet 在本机运行。gemini、openai、mimo、moss-pro 在云端运行，上传音频并计费。不指定时按语言、运行位置、电源和网络状态自动选择。电池供电、本机转写过慢或失败时，默认可用 Gemini 转写。只有在配置或调用中明确指定时才使用 MiMo 和 MOSS Pro。明确指定引擎不能代替用户的上传许可',
  assist: '默认由你直接查看原图和已有文字；识别结果不准确时再指定，每次处理一页：ocr 提取文字；layout 提取公式、表格和插图；cloud 指定使用云端模型（Gemini 或 OpenAI）重新解析，用于本机结果有误的情况。ocr 和 layout 通常使用本机，但按运行位置、电源和耗时，或本机处理失败时，也会使用云端模型。截图缓存中的图片默认只在本机识别，只有明确指定 cloud 时才可上传。使用云端模型时会上传页面图并计费。',
  at: '位置写法：文档用 p3、p3-5、s5、sec2.1、sec2.1#2（长小节的第 2 段）、img2、Sheet1!A1:F20 或 p3@0,0,1,0.3；网页用 sec2.1、img3 或 @0,0,1,0.3；图片用 @x,y,w,h；视频、音频和字幕用时间，例如 1:20 或 1:20-1:45，视频的时间后还可以加 @x,y,w,h 裁剪画面；文件夹和 ZIP 用 item3（清单中的第 3 项）',
  query: '要查找的内容：一个词、一句话，或 2:15 这样的时间点',
  saveTo: '保存位置（绝对路径或以 ~/ 开头的路径）；不指定时只保存在缓存中',
  focus: 'auto 按标题判断；speech 以对话为主，下载低清晰度；visual 以画面为主，下载高清晰度；audio 只下载音频，时长上限单独设置（download.maxAudioMinutes），下载后对同一链接调用 look 即可转写',
}

/** target 按工具分开写：只有 look 能截取屏幕和窗口，look_zoom、look_find、look_fetch 收到 screen、window 报 not_yet，所以它们的说明不写这两种。look_zoom 和 look_find 共用一条。 */
const TARGETS = {
  look: '本机文件路径（绝对路径、以 ~/ 开头的路径，或相对于当前工作目录的路径），或网页、文章、视频网站（如哔哩哔哩）的链接；仅在配置开启时，才会向 Internet Archive 查询符合条件的公开网址的已有快照。也可以是屏幕和窗口：screen 截取主屏，screen:2 截取第二块显示器，window 列出屏幕上的窗口，window:3 截取第 3 个窗口。文件夹返回目录清单，ZIP 压缩包返回条目清单',
  zoomFind: '本机文件路径（绝对、~/ 或相对当前工作目录），或网页、视频网站的链接；视频网站链接仍用原链接，复用 look 已有的下载',
  fetch: '本机文档路径，或网页、视频网站、文件直链的链接',
}

/** 启动子智能体时按页面难度选择模型的三档（用户 2026-11-04 要求：相对当前模型分高、相当、低三档）。 */
const SUBAGENT_TIERS = '按页面难度选择子智能体的模型：高难度（公式密集、表格复杂、手写或字号很小）选择能力高于当前模型的模型；中等难度选择能力与当前模型相当的模型；低难度（印刷清晰的文字）选择能力低于当前模型、成本更低的模型'

/** 版面解析结果后面的「下一步」：识别结果仍不准确时，启动指定了模型的子智能体重新查看。按入口各一句，call 是子智能体直接使用的 look_zoom 调用。 */
export const SUBAGENT_HINT = {
  dsh: call => `识别结果仍不准确时，启动一个支持图片输入的子智能体，调用 ${call} 重新查看这一页。${SUBAGENT_TIERS}。为子智能体指定模型前，需要用户在「插件 → 子智能体」中开启「允许 Agent 为子智能体选择模型」并授权支持图片输入的模型`,
  mcp: call => `识别结果仍不准确时，用你自己的子智能体功能启动一个使用支持图片输入的模型的子智能体，调用 ${call} 重新查看这一页。${SUBAGENT_TIERS}`,
}

/** 每个工具的标题、说明和参数说明。 */
export const TOOL_TEXT = {
  look: {
    title: '查看媒体内容',
    description: '查看一个媒体：本机的图片、视频、音频、PDF、Word、幻灯片、表格、文本、字幕、EPUB，或网页、视频网站的链接，以及屏幕和窗口，返回可以直接查看的图片和带位置的文字；视频返回关键帧宫格和对白节选，扫描页先返回原图。需要文字识别或版面解析时，再对指定页传 assist。结果末尾的「下一步」列出可以直接使用的 look_zoom、look_find 调用。耗时较长的任务会先返回「后台运行中」，用相同参数再次调用即可获取结果。普通图片也可以用你自带的文件读取工具查看。',
    params: { target: TARGETS.look, about: PARAMS.about, dryRun: PARAMS.dryRun, language: PARAMS.language, engine: PARAMS.engine, assist: PARAMS.assist },
  },
  look_zoom: {
    title: '按位置查看细节',
    description: '按 at 指定的位置查看细节：文档页、幻灯片、章节、表格范围、网页小节、文中图片、画面区域、音视频时间段，或文件夹和 ZIP 中的条目。视频网站链接先用 look 查看，之后仍用原链接作为 target，只复用已有下载；缓存不存在或已失效时，先用 look 重新查看该链接。默认直接返回原页或指定区域，需要文字识别或版面解析时，对这一页传 assist。',
    params: { target: TARGETS.zoomFind, at: PARAMS.at, language: PARAMS.language, engine: PARAMS.engine, assist: PARAMS.assist },
  },
  look_find: {
    title: '在媒体内容中搜索',
    description: '在网页正文、视频或音频、文档、字幕和单元格中查找某句话、某个词或某个时间点，返回可以直接用于 look_zoom 的位置。视频网站链接同 look_zoom，仍用原链接。按时间点定位时不转写也不上传音频。查词时，工具会按设置转写尚未处理的音轨，对扫描页和图片进行文字识别。根据电源、耗时和配置，可能向云端提供方上传音频或页面图并计费。搜索截图缓存中的图片只用本机。文件夹和 ZIP 只按名称搜索。',
    params: { target: TARGETS.zoomFind, query: PARAMS.query, language: PARAMS.language, engine: PARAMS.engine },
  },
  look_fetch: {
    title: '保存媒体',
    description: '把本机文档导出为带位置的 Markdown。视频网站的链接下载视频，网页保存 Markdown 和可以获取的截图；文件直链需要指定 saveTo。网页的派生缓存保留 14 天，下载的音视频保留 24 小时；指定 saveTo 时保存到该位置，不自动清理，也不覆盖已有文件。',
    params: { target: TARGETS.fetch, saveTo: PARAMS.saveTo, focus: PARAMS.focus },
  },
}
