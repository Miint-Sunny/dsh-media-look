# media look（MCP 入口）

简体中文 | [English](README.en.md)

让 Claude Code、Codex 等 MCP 客户端里的模型直接查看图片、音视频、网页、PDF 和办公文档，并用返回的位置继续放大或搜索。

![问浅烘豆子该用多少度，答案来自 0:13 的旁白](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/video.zh.webp)

MCP 入口和 DeepSeek Harness 插件入口 `dsh-media-look` 共用同一套读取逻辑、预算和数据目录。支持的格式、位置写法、本机模型安装和云端设置见[仓库 README](../README.md)。

在 DeepSeek Harness 里请用插件入口，无需再连接 MCP，避免出现同名工具。

## 安装

目前只支持 Mac（已在 Apple 芯片上验证）。需要 Node.js 22.19 以上和支持 stdio 的 MCP 客户端。

```sh
npm install -g media-look-mcp
claude mcp add media-look -s user -- media-look-mcp   # Claude Code，所有项目可用
codex mcp add media-look -- media-look-mcp            # Codex
```

新开的会话或对话才生效。已经登记过 `media-look` 的，先运行 `claude mcp remove media-look -s user` 或 `codex mcp remove media-look`。

其他支持 stdio 的 MCP 客户端：命令填 `media-look-mcp`，不带参数。客户端找不到这个命令时，填 `command -v media-look-mcp` 输出的绝对路径。

装好以后运行 `media-look-mcp doctor`：它检查运行时、外部程序、转写模型、密钥文件和客户端的登记，对缺少的项给出安装方法。缺的外部程序、模型和密钥文件都是可选的，不影响查看图片、PDF、Office 文档和网页。

## 按需安装

| 要做什么 | 运行 | 下载量 |
| --- | --- | --- |
| 查看视频、听录音 | `brew install ffmpeg`；使用本机语音转写时，再运行 `brew install speech` 和 `speech transcribe /System/Library/Sounds/Glass.aiff --engine moss --backend mlx` 下载转写模型 | 转写模型约 1.1 GB |
| 使用本机文字识别搜索扫描件和照片中的文字 | `brew install python@3.13 uv`，再运行 `media-look-mcp install-ocr` 核对清单，`media-look-mcp install-ocr --install` 下载安装 | 约 2.8 GB |
| 下载视频网站的链接 | `brew install yt-dlp` | |

程序默认从 `/opt/homebrew/bin/` 查找，装在别处时在配置中填写绝对路径。使用云端引擎时无需安装对应的本机模型。各项的来源、体积和校验见[本机模型安装](../README.md#本机模型安装)。DOCX、PPTX、XLSX 直接读取文字；查看 Word 和幻灯片排版后的页面、打开旧版 Office 文件，要用 DeepSeek Harness App 自带的 LibreOffice 套件。

MCP 客户端一般为每个会话各启动一个服务器进程。服务器启动时只加载协议、配置和工具说明，空闲时常驻约 85 MB；第一次调用工具时才加载处理媒体的部分，那一次多等约 0.1 秒。

## 更新和卸载

同时使用 DSH 插件和 MCP 入口时，请将两者都更新到同一版本。只安装了一个入口时，更新该入口即可。更新后，请重启仍在运行的会话。0.4.0 重新导出底稿和字幕时会覆盖“未转写”标记。如果混用过两个版本，请用新版重新查看该录音或视频，再核对导出的文件。

- 更新：`npm install -g media-look-mcp@latest`。正在运行的服务器继续用旧版，新开的会话换成新版。
- 卸载：运行 `claude mcp remove media-look -s user` 和 `codex mcp remove media-look`，再运行 `npm uninstall -g media-look-mcp`。数据目录 `~/.media-look/` 不会自动删除；DSH 入口仍在使用时请保留。
- 此前通过独立安装包安装、客户端仍使用 `app/current` 中的服务器时，请先安装 npm 包，再移除旧登记并重新登记。确认旧入口不再使用后，可以删除原来的 `app` 目录。

要开启微博、小红书读取（`web.social`），先将 `media-look-mcp` 更新到支持该功能的版本，再写配置：旧版本不支持 `web.social`，读到这一组会无法启动。数据目录内的旧版 MCP 入口不支持这组设置时，DSH 配置页会拒绝保存或恢复这组设置。

## 工具

- `look(target, about?, dryRun?, language?, engine?, assist?)`：查看媒体。`target` 是本机路径、公开网页或允许视频网站的链接，也可以是 `screen`、`screen:2`、`window`、`window:3`（屏幕截图需要 macOS 的“屏幕录制”权限，授予运行本服务器的客户端，如终端）。`about` 写想找什么；`dryRun` 只探测大小、时长、预计耗时和费用。
- `look_zoom(target, at, language?, engine?, assist?)`：按位置查看细节。`at` 的写法：页 `p3`，章节 `sec2.1`，图片 `img3`，选区 `@x,y,w,h`（四个数是 0 到 1 的相对坐标，左上角是 `0,0`），时间 `1:20-1:45`，表格 `Sheet1!A1:F20`，文件夹和压缩包条目 `item3`。
- `look_find(target, query, language?, engine?)`：搜索文档、图片、网页或音视频，返回页、框、小节、单元格或时间段。按时间点定位时不转写也不上传音频。查词时会按转写设置补齐缺失的部分。文件夹和 ZIP 压缩包只按名称搜索。
- `look_fetch(target, saveTo?, focus?)`：本机文档导出 Markdown；网页导出 Markdown 和截图；也可下载视频或保存文件直链（直链必须指定 `saveTo`，不覆盖已有文件）。`focus` 取 `auto`、`speech`（低清晰度）、`visual`（高清晰度）或 `audio`（只下载音频，时长上限单独设置，见 `download.maxAudioMinutes`；下载后对同一个链接调用 `look` 即可转写）。MCP 入口无法判断模型是否支持图片。没有可复用的下载记录时，直接调用 `look` 查看视频链接会下载画面。只需语音时，请先用 `look_fetch` 并设置 `focus: 'audio'`。

`engine` 选择音视频转写引擎，省略时按电源和网络决定；云端引擎会上传音频并计费。`assist` 取 `ocr`、`layout`、`cloud`，说明见[文档和辅助识别](../README.md#文档和辅助识别)。

结果是一段文字加若干图片块，末尾的“下一步”列出可以直接使用的调用。耗时较长的任务（长视频转写、下载）超过 `mcp.waitSeconds`（默认 40 秒）仍未完成时先返回“后台运行中”，任务在后台继续，用相同参数再次调用即可获取结果。`look_zoom` 的图片带 `_meta` 的 `codex/imageDetail: original`，让 Codex 按原图细节查看。

连接时服务器把使用说明作为服务器说明（`instructions`）交给客户端，内容和 DSH 入口注册的技能“media-look”相同（`lib/look/guide.js`）。

## 配置

配置文件是数据目录里的 `config.json`，数据目录默认 `~/.media-look`，可用环境变量 `MEDIA_LOOK_HOME` 修改。没有文件时使用默认值。两个入口共用以下配置项。

配置项名称中的点表示层级。编辑 `config.json` 时，请写成嵌套对象。例如，以下设置让语音转写只用本机，并将 MCP 入口允许读取的目录设为“文稿”文件夹。

```json
{
  "router": { "runLocation": "local" },
  "mcp": { "allowedRoots": ["~/Documents"] }
}
```

启动时如果 `config.json` 无效，两个入口仍能启动，四个工具都会返回配置错误和修复方法。请修复文件，或在 DSH 配置页恢复上一版。下次调用时，工具会重新读取配置。已经加载有效配置的入口会继续使用原设置，直到重新加载。

无法识别的配置项会被忽略，名称会显示在首次工具结果、`media-look-mcp doctor` 和 DSH 配置页中。与同组已有名称只差一两个字符时，按拼写错误处理，工具暂停处理请求。

手动添加新配置项前，请先更新已安装的入口。0.4.0 遇到无法识别的配置项会启动失败。配置页保存其他设置时保留文件中已有的字段。如果备份含有新版专用字段，请先更新已安装的入口，再手动恢复文件。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mcp.allowedRoots` | `["~"]` | 允许读取的目录 |
| `deniedPaths` | `[]` | 在默认清单（含 `~/.ssh`、`~/.aws` 等）之外禁止读写的路径，指向这些位置的符号链接同样受限 |
| `defaultDeniedPathExceptions` | `[]` | 按完整路径移除默认项。明确禁止的路径、私有目录、暂存目录和使用中的凭据仍受保护。手动添加此项前，请先更新已安装的入口。 |
| `mcp.waitSeconds` | 40 | 每次调用最长等待秒数，超时未完成就先返回“后台运行中” |
| `mcp.keepMinutes` | 10 | 已完成结果在内存中的保留时间（分钟） |
| `keysFile` | `private/keys.env` | 云端 API 密钥文件，见下 |
| `offlineOnly` | `false` | 开启后停用云端转写与识别、联网读取网页、网页存档和视频下载。已缓存的网页正文仍可查看，直至缓存过期。工具返回的内容仍交给 MCP 客户端 |
| `cloud.maxCostPerDay` / `cloud.maxMinutesPerDay` | 10 / 30 | 每日云端费用（人民币估算）和上传分钟数上限 |
| `router.power` | `auto` | 读取 macOS 的系统电源状态。可以固定为 `ac` 或 `battery` |
| `router.cloudAsr` | `gemini` | 电池供电且在线时优先使用的云端转写引擎 |
| `ocr.cloud.provider` | `gemini` | 文字识别和版面解析的云端提供方，可设为 `openai` |
| `look.screen.enabled` | `true` | 允许查看屏幕和窗口 |
| `look.detail` | `brief` | 视频宫格的密度：`brief`、`standard`、`dense` |
| `look.budget.lookImages` / `look.budget.zoomImages` | 4 / 6 | 每次返回的图片数上限 |
| `web.cookies` | `[]` | 需要登录的网站，按主机登记 Netscape 格式的 cookie 副本；不读浏览器的 cookie 库 |
| `download.cookiesFile` / `download.cookiesFromBrowser` | 空 / 空 | 下载视频用的 Cookie，两者只能选一个：Netscape 格式的副本文件，或浏览器（一个，或按检测顺序写几个，例如 `["ego lite", "chrome", "safari", "edge"]`；这四个由 media look 读取，仅 macOS，下载前依次检查，使用第一个有登录 Cookie 的浏览器，只导出允许下载的网站的 Cookie；其他浏览器名只能单独写，交给 yt-dlp 读取） |
| `web.archive.enabled` | `false` | 仅当公开 HTTPS 网页返回 5xx 或读取超时且网址通过检查时，向 Internet Archive 查询已有快照，每天最多 `web.archive.maxPerDay`（20）次 |
| `web.social.enabled` / `web.social.sites` / `web.social.maxPerMinute` | `false` / `[]` / 6 | 读取单条微博和小红书笔记：开启，在 `sites` 中选择 `weibo`、`xiaohongshu`，并在 `web.cookies` 中为该网站登记 Cookie 副本（微博登记 `weibo.cn`，小红书登记 `xiaohongshu.com`）；同一网站每分钟最多读取 `maxPerMinute` 次（1–30），超过时等待。先更新再开启（见“更新和卸载”）。做法和限制见[仓库 README 的“网页读取”](../README.md#网页读取)。风险声明：读取微博、小红书时使用用户本人账号的 Cookie，属于两个平台条款禁止的程序访问。账号被限制、封禁或产生其他后果，由用户自行承担。media look 不绕过平台的验证和风控。使用专用读取方式时，每个服务进程首次返回结果或报错也附这段声明 |

主目录下以点开头的文件和文件夹，以及 `~/Library/Application Support`、`~/Library/Containers`、`~/Library/Group Containers` 和它们的子目录，默认只允许读取图片、音频、视频和 PDF。要读取其他类型，请在 `allowedRoots`（DSH）或 `mcp.allowedRoots`（MCP）中明确列出所在目录。禁止清单仍然优先。

**保存位置**

MCP 默认允许将 `saveTo` 指定在 `~/Downloads`、`~/Documents`、`~/Desktop`、`~/Movies`、`~/Music`、`~/Pictures` 和启动时的工作目录中。工作目录是主目录或根目录时不计入。手动设置 `mcp.allowedRoots` 后，按指定的目录读取和保存。DSH 使用工作区和 `allowedRoots`。

两个入口都会检查符号链接指向的实际位置。允许目录下的各级名称不能以点开头。主目录下以点开头的文件和文件夹以及 `~/Library` 禁止保存，云盘目录 `~/Library/Mobile Documents` 和 `~/Library/CloudStorage` 除外。数据目录中只有下载和媒体导出位置可用于保存，仍须符合上述规则。

其余字段见 `lib/config.js` 和[仓库 README 的“设置”](../README.md#设置)。

## 云端密钥

MCP 使用专为 media look 配置的密钥，上传前不另行询问。电池供电且在线，或电源供电时本机过慢、不可用时，默认可向 Gemini 上传音频或页面图并计费。MiMo、MOSS Pro 仅按配置或调用中的明确选择使用。截图缓存中的图片默认只在本机识别，使用云端须明确指定 `assist="cloud"`。

MCP 入口从 `keysFile` 指定的文件取密钥，默认 `~/.media-look/private/keys.env`，一行一个 `KEY=VALUE`，`#` 开头是注释，建议权限 600。默认的 Gemini 使用 `GEMINI_API_KEY`。其他提供方使用 `OPENAI_API_KEY`、`MIMO_API_KEY` 或 `MOSS_API_KEY`。修改、替换或删除文件，下次调用就生效，值不会写进日志、结果和报错。DSH 插件入口在配置页“API 密钥”一组把“密钥来源”选成“密钥文件”时也读这个文件，三处共用一份密钥。

没有密钥文件或缺少所需的密钥时，云端引擎不可用，报“未配置凭据：GEMINI_API_KEY”这类错误。自动选择引擎时（例如电池供电时优先使用云端），转写改用本机并写明原因；明确指定云端引擎时，只有配置了 `fallback` 才会退回。

## 已知限制

仅支持 Mac。随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎，其余功能未验证；Windows 使用 DeepSeek Harness 插件入口。给模型的工具说明和结果只有中文。屏幕和窗口需要为启动 MCP 客户端的应用授予 macOS 屏幕录制权限。本机识别需要另外安装模型；云端识别需要配置密钥并允许上传。“仅本地处理”只限制 media look 自己发起的联网请求，返回的文字和图片仍进入 MCP 客户端的会话。其他格式和下载限制见[仓库 README](../README.md#已知限制)。

## 遇到问题

先运行 `media-look-mcp doctor`。仍有问题时，在 [GitHub Issues](https://github.com/Miint-Sunny/dsh-media-look/issues) 提交。请写明客户端名称和版本、Node.js 版本、media look 版本、macOS 版本和芯片、操作步骤、实际结果、期望结果和错误原文。DSH 入口的问题还请提供 DSH App 版本和“插件”页中未运行的行。请勿附带密钥、令牌、Cookie 或私人聊天。

## 许可

MCP 入口随本仓库按 [MIT 许可](../LICENSE)提供。第三方署名和许可见 [NOTICE](../NOTICE)。
