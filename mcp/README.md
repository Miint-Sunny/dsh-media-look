# media look（MCP 入口）

简体中文 | [English](README.en.md)

让 Claude Code、Codex 等 MCP 客户端里的模型直接查看图片、音视频、网页、PDF 和办公文档，并用返回的位置继续放大或搜索。MCP 入口和 DeepSeek Harness 插件入口 `@miint-sunny/dsh-media-look` 共用同一套读取逻辑、预算和数据目录。支持的格式、位置写法、本机模型安装和云端设置见[仓库 README](../README.md)。

在 DeepSeek Harness 里请用插件入口，无需再连接 MCP，避免出现同名工具。

## 安装

本次发布的 MCP 独立安装包仅提供 macOS Apple 芯片版；Intel Mac 的本机版面解析不可用，其余功能未验证；Windows 使用 DeepSeek Harness 插件入口（`@miint-sunny/dsh-media-look`）。需要支持 stdio 的 MCP 客户端和 Node.js 22.19 以上；装了 DeepSeek Harness 的话，可以用 App 自带的运行时，不用另装 Node。查看 Word、幻灯片和表格要用 DeepSeek Harness App 自带的 LibreOffice Kit。

从 [GitHub Releases](https://github.com/Miint-Sunny/dsh-media-look/releases) 下载 `media-look-mcp-<版本>-darwin-arm64.tgz` 和同名的 `.sha256` 文件。安装包里带好了依赖，安装时不联网。核对后解开并安装：

```sh
shasum -a 256 -c media-look-mcp-<版本>-darwin-arm64.tgz.sha256
tar -xzf media-look-mcp-<版本>-darwin-arm64.tgz
node media-look-mcp/mcp/cli.js install
```

`install` 把包放进数据目录下的 `app/<版本>+<提交号>/`（默认在 `~/.media-look/app/` 下），`current` 指向在用的那个。版本号没变时，新打的包也装进新的目录。没有 Node 时，把命令里的 `node` 换成 App 自带的运行时，下同：

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" media-look-mcp/mcp/cli.js install
```

音视频处理需要 FFmpeg（含 ffprobe），视频网站下载还需要 yt-dlp。macOS 默认从 `/opt/homebrew/bin/` 查找，可在配置中指定绝对路径。本机 OCR 和语音模型的清单、体积和安装步骤见[本机模型安装](../README.md#本机模型安装)。装好以后运行 `node ~/.media-look/app/current/mcp/cli.js doctor`，它检查运行时、外部程序、密钥文件和客户端的登记，缺什么就写出装法。

从源码使用：取得完整源码后，在仓库根目录运行 `npm ci --legacy-peer-deps --ignore-scripts` 和 `npm ci --prefix mcp --ignore-scripts`。自己打安装包用 `node scripts/pack-mcp.mjs --out <目录> --bundle`，它同时打出不带依赖、发 npm 用的包。

## 接入客户端

```sh
node ~/.media-look/app/current/mcp/cli.js setup claude
node ~/.media-look/app/current/mcp/cli.js setup codex
```

- `setup claude` 把 `media-look` 登记成 Claude Code 的用户级服务器，所有项目都能用，并设 `alwaysLoad: false`：会话开始时模型只看到工具名，用到时再加载说明和参数。
- `setup codex` 在 `~/.codex/config.toml` 里加一段，工具超时设为 300 秒；media look 会在 40 秒内先返回「后台运行中」。
- 两个命令都登记运行 `setup` 的那个运行时，入口经过 `current`，以后升级不用重新登记。改配置前，原文件会复制到 `~/.media-look/app/backups/`，每种只留最近 3 份。
- PATH 上没有 `claude` 或 `codex` 时，用 Claude 桌面端和 ChatGPT App 自带的命令行。
- 登记以后，新开的会话或对话才生效。已经登记过的会先删掉再登记。

**ZCode** 等其他支持 stdio 的 MCP 客户端：命令填 `node`，参数填 `~/.media-look/app/current/mcp/server.js` 展开后的绝对路径。用 App 自带的运行时时，命令填它的路径，并设环境变量 `ELECTRON_RUN_AS_NODE=1`。

MCP 客户端一般给每个会话各起一个服务器进程。服务器启动时只加载协议、配置和工具说明，空闲时常驻约 85 MB；第一次调用工具时才加载处理媒体的部分，那一次多等约 0.1 秒。

## 更新和卸载

更新时下载新版本的安装包，照「安装」解开后运行 `install`。新版本放进新的目录，`current` 改指它，上一个版本留着，更旧的删掉。正在运行的服务器继续用原来的目录，客户端新开会话时换成新版本。

要开启微博、小红书读取（`web.social`），先更新到带这项功能的安装包，再写配置：旧版本不支持 `web.social`，读到这一组会无法启动。DSH 入口的配置页在已装的 MCP 入口还是旧版时，拒绝保存这几项并提示先更新。

卸载时运行 `claude mcp remove media-look -s user` 和 `codex mcp remove media-look`，再删除 `~/.media-look/app/`。数据目录 `~/.media-look/` 的其余内容不会自动删除；DSH 入口仍在使用时请保留。

## 工具

- `look(target, about?, dryRun?, language?, engine?, assist?)`：查看媒体。`target` 是本机路径、公开网页或允许视频网站的链接，也可以是 `screen`、`screen:2`、`window`、`window:3`（屏幕截图需要 macOS 的「屏幕录制」权限，授予运行本服务器的客户端，如终端）。`about` 写想找什么；`dryRun` 只探测大小、时长、预计耗时和费用。
- `look_zoom(target, at, language?, engine?, assist?)`：按位置查看细节。`at` 的写法：页 `p3`，章节 `sec2.1`，图片 `img3`，选区 `@x,y,w,h`（四个数是 0 到 1 的相对坐标，左上角是 `0,0`），时间 `1:20-1:45`，表格 `Sheet1!A1:F20`，文件夹和压缩包条目 `item3`。
- `look_find(target, query, language?, engine?)`：搜索文档、图片、网页或音视频，返回页、框、小节、单元格或时间段。文件夹和 ZIP 压缩包只按文件名搜索。
- `look_fetch(target, saveTo?, focus?)`：本机文档导出 Markdown；网页导出 Markdown 和截图；也可下载视频或保存文件直链（直链必须给 `saveTo`，不覆盖已有文件）。`focus` 取 `auto`、`speech`（低清晰度）、`visual`（高清晰度）或 `audio`（只下载音频，时长上限单独设置，见 `download.maxAudioMinutes`；下载后对同一个链接调用 `look` 即可转写）。

`engine` 选择音视频转写引擎，省略时按电源和网络决定；云端引擎会上传音频并计费。`assist` 取 `ocr`、`layout`、`cloud`，说明见[文档和辅助识别](../README.md#文档和辅助识别)。

结果是一段文字加若干图片块，末尾的「下一步」列出可以直接使用的调用。耗时较长的任务（长视频转写、下载）在 `mcp.waitSeconds`（默认 40）秒内先返回「后台运行中」，任务在后台继续，用相同参数再次调用即可获取结果。`look_zoom` 的图片带 `_meta` 的 `codex/imageDetail: original`，让 Codex 按原图细节查看。

连接时服务器把使用说明作为服务器说明（`instructions`）交给客户端，内容和 DSH 入口的 skill「media-look」相同（`lib/look/guide.js`）。

## 配置

配置文件是数据目录里的 `config.json`，数据目录默认 `~/.media-look`，环境变量 `MEDIA_LOOK_HOME` 可以换。没有文件就用默认值；写错字段或类型时启动报错并写明字段。字段和 DSH 入口共用，常调的有：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mcp.allowedRoots` | `["~"]` | 允许读的目录 |
| `deniedPaths` | `~/.ssh`、`~/.dsh/.credentials.yaml`、`~/Library/Cookies` 等 | 一律不读，包括指向这些位置的软链接；数据目录的 `private/` 总在里面 |
| `mcp.waitSeconds` | 40 | 每次调用最长等待秒数，超时未完成就先返回「后台运行中」 |
| `mcp.keepMinutes` | 10 | 已完成结果在内存中的保留时间（分钟） |
| `keysFile` | `private/keys.env` | 云端 API 密钥文件，见下 |
| `offlineOnly` | `false` | 开启后 media look 不发起云端转写和识别；工具返回的内容仍交给 MCP 客户端 |
| `cloud.maxCostPerDay` / `cloud.maxMinutesPerDay` | 10 / 30 | 每日云端费用（人民币估算）和上传分钟数上限 |
| `router.power` | `auto` | 读取 macOS 的系统电源状态。可以固定为 `ac` 或 `battery` |
| `router.cloudAsr` | `mimo` | 电池供电且在线时优先使用的云端转写引擎 |
| `ocr.cloud.provider` | `gemini` | 文字识别和版面解析的云端提供方，可设为 `openai` |
| `look.screen.enabled` | `true` | 允许查看屏幕和窗口 |
| `look.detail` | `brief` | 视频宫格的密度：`brief`、`standard`、`dense` |
| `look.budget.lookImages` / `look.budget.zoomImages` | 4 / 6 | 每次返回的图片数上限 |
| `web.cookies` | `[]` | 需要登录的网站，按主机登记 Netscape 格式的 cookie 副本；不读浏览器的 cookie 库 |
| `download.cookiesFile` / `download.cookiesFromBrowser` | 空 / 空 | 下载视频用的 Cookie，两者只能选一个：Netscape 格式的副本文件，或浏览器（一个，或按检测顺序写几个，例如 `["ego lite", "chrome", "safari", "edge"]`；这四个由 media look 读取，仅 macOS，下载前依次检查，使用第一个有登录 Cookie 的浏览器，只导出允许下载的网站的 Cookie；其他浏览器名只能单独写，交给 yt-dlp 读取） |
| `web.archive.enabled` | `false` | 开启后，网页读取失败时向 Internet Archive 查询已有快照，每天最多 `web.archive.maxPerDay`（20）次 |
| `web.social.enabled` / `web.social.sites` / `web.social.maxPerMinute` | `false` / `[]` / 6 | 读取单条微博和小红书笔记：开启，在 `sites` 中选择 `weibo`、`xiaohongshu`，并在 `web.cookies` 中为该网站登记 Cookie 副本（微博登记 `weibo.cn`，小红书登记 `xiaohongshu.com`）；同一网站每分钟最多读取 `maxPerMinute` 次（1–30），超过时等待。先更新 MCP 安装包再开启（见「更新和卸载」）。做法和限制见[仓库 README 的「网页读取」](../README.md#网页读取)。风险声明：读取微博、小红书使用的是你自己账号的 Cookie，属于这两个平台条款禁止的程序访问。账号被限制、封禁或产生其他后果，由用户自行承担。media look 不绕过平台的验证和风控。每个服务进程第一次读取这两个网站时，结果里也带这段声明 |

其余字段见 `lib/config.js` 和[仓库 README 的「设置」](../README.md#设置)。

## 云端密钥

MCP 入口从 `keysFile` 指定的文件取密钥，默认 `~/.media-look/private/keys.env`，一行一个 `KEY=VALUE`，`#` 开头是注释，建议权限 600。常用名称：`MIMO_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`MOSS_API_KEY`。修改、替换或删除文件，下次调用就生效，值不会写进日志、结果和报错。DSH 插件入口在配置页「API 密钥」一组把「密钥来源」选成「密钥文件」时也读这个文件，三处共用一份密钥。

没有密钥文件或缺少所需的密钥时，云端引擎不可用，报「未配置凭据：MIMO_API_KEY」这类错误。自动选择引擎时（例如电池供电时优先使用云端），转写会退回本机并写明原因；明确指定云端引擎时，只有配置了 `fallback` 才会退回。

## 已知限制

本次发布的 MCP 独立安装包仅提供 macOS Apple 芯片版；Intel Mac 的本机版面解析不可用，其余功能未验证；Windows 使用 DeepSeek Harness 插件入口。屏幕和窗口需要为启动 MCP 客户端的应用授予 macOS 屏幕录制权限。本机识别需要另外安装模型；云端识别需要配置密钥并允许上传。「仅本地处理」只限制 media look 自己的云端请求，返回的文字和图片仍进入 MCP 客户端的会话。其他格式和下载限制见[仓库 README](../README.md#已知限制)。

## 遇到问题

请直接联系提供源码的人；公开仓库开放后，也可在 [GitHub Issues](https://github.com/Miint-Sunny/dsh-media-look/issues) 提交问题。请写明客户端名称和版本、Node.js 版本、media look 版本、macOS 版本和芯片、操作步骤、实际结果、期望结果和错误原文。DSH 入口的问题还请提供 DSH App 版本和「插件」页中未运行的行。请勿附带密钥、令牌、Cookie 或私人聊天。

## 许可

MCP 入口随本仓库按 [MIT 许可](../LICENSE)提供。第三方署名和许可见 [NOTICE](../NOTICE)。
