# media look（MCP 入口）

简体中文 | [English](README.en.md)

让 Claude Code、Codex 等 MCP 客户端里的模型直接查看图片、音视频、网页、PDF 和办公文档，并用返回的位置继续放大或搜索。MCP 入口和 DeepSeek Harness 插件入口 `@miint-sunny/dsh-media-look` 共用同一套读取逻辑、预算和数据目录。支持的格式、位置写法、本机模型安装和云端设置见[仓库 README](../README.md)。

在 DeepSeek Harness 里请用插件入口，无需再连接 MCP，避免出现同名工具。

## 安装

仅支持 macOS，Windows 还不支持；Intel Mac 不支持本机版面解析（需要 Apple 芯片），其余功能尚未验证。需要 Node.js 22.19 以上和支持 stdio 的 MCP 客户端。MCP 入口本身不要求安装 DSH；DSH 插件入口要求 `>=0.2.2-rc.2 <0.3.0-0`。此目录属于 `dsh-media-look` 源码仓库，未作为独立 npm 包发布。取得完整源码后，在仓库根目录安装依赖。

```sh
npm ci --legacy-peer-deps --ignore-scripts
npm ci --prefix mcp --ignore-scripts
```

音视频处理需要 FFmpeg（含 ffprobe），视频网站下载还需要 yt-dlp。macOS 默认从 `/opt/homebrew/bin/` 查找，可在配置中指定绝对路径。本机 OCR 和语音模型的清单、体积和安装步骤见[本机模型安装](../README.md#本机模型安装)。

## 接入客户端

下面的 `<仓库>` 换成本仓库的绝对路径。如果路径包含空格，请在命令行中用引号包围整个服务器路径。

**Claude Code**（用户级，所有项目都能用）：

```sh
claude mcp add media-look -- node "<仓库>/mcp/server.js"
```

只想给一个项目用，就在项目根目录的 `.mcp.json` 里写：

```json
{ "mcpServers": { "media-look": { "command": "node", "args": ["<仓库>/mcp/server.js"] } } }
```

**Codex**：在 `~/.codex/config.toml` 里加一段。将超时设为 300 秒；media look 会在 40 秒内先返回「后台运行中」。

```toml
[mcp_servers.media-look]
command = "node"
args = ["<仓库>/mcp/server.js"]
tool_timeout_sec = 300
```

**ZCode**：在它的 MCP 设置里加一个 stdio 服务器，命令填 `node`，参数填 `<仓库>/mcp/server.js`。

其他支持 stdio 的 MCP 客户端：命令填 `node`，参数填 `<仓库>/mcp/server.js`。

## 更新和卸载

更新时停止 MCP 服务器，替换为同一版本的完整源码目录，然后重新运行上面的依赖安装命令并重启 MCP 客户端。不要只替换 `mcp/`，它依赖上级的 `lib/`。卸载时在 MCP 客户端中移除 `media-look` 配置，再删除源码目录。数据目录 `~/.media-look/` 不会自动删除；DSH 入口仍在使用时请保留。

## 工具

- `look(target, about?, dryRun?, language?, engine?, assist?)`：查看媒体。`target` 是本机路径、公开网页或允许视频网站的链接，也可以是 `screen`、`screen:2`、`window`、`window:3`（屏幕截图需要 macOS 的「屏幕录制」权限，授予运行本服务器的客户端，如终端）。`about` 写想找什么；`dryRun` 只探测大小、时长、预计耗时和费用。
- `look_zoom(target, at, language?, engine?, assist?)`：按位置查看细节。`at` 的写法：页 `p3`，章节 `sec2.1`，图片 `img3`，选区 `@x,y,w,h`（四个数是 0 到 1 的相对坐标，左上角是 `0,0`），时间 `1:20-1:45`，表格 `Sheet1!A1:F20`，文件夹和压缩包条目 `item3`。
- `look_find(target, query, language?, engine?)`：搜索文档、图片、网页或音视频，返回页、框、小节、单元格或时间段。文件夹和 ZIP 压缩包只按文件名搜索。
- `look_fetch(target, saveTo?, focus?)`：本机文档导出 Markdown；网页导出 Markdown 和截图；也可下载视频或保存文件直链（直链必须给 `saveTo`，不覆盖已有文件）。`focus` 取 `auto`、`speech`（低清晰度）或 `visual`（高清晰度）。

`engine` 选择音视频转写引擎，省略时按电源和网络决定；云端引擎会上传音频并计费。`assist` 取 `ocr`、`layout`、`cloud`，说明见[文档和辅助识别](../README.md#文档和辅助识别)。

结果是一段文字加若干图片块，末尾的「下一步」列出可以直接使用的调用。耗时较长的任务（长视频转写、下载）在 `mcp.waitSeconds`（默认 40）秒内先返回「后台运行中」，任务在后台继续，用相同参数再次调用即可获取结果。`look_zoom` 的图片带 `_meta` 的 `codex/imageDetail: original`，让 Codex 按原图细节查看。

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
| `web.archive.enabled` | `false` | 开启后，网页读取失败时向 Internet Archive 查询已有快照，每天最多 `web.archive.maxPerDay`（20）次 |

其余字段见 `lib/config.js` 和[仓库 README 的「设置」](../README.md#设置)。

## 云端密钥

MCP 入口从 `keysFile` 指定的文件取密钥，默认 `~/.media-look/private/keys.env`，一行一个 `KEY=VALUE`，`#` 开头是注释，建议权限 600。常用名称：`MIMO_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`MOSS_API_KEY`。修改、替换或删除文件，下次调用就生效，值不会写进日志、结果和报错。

没有密钥文件或缺少所需的密钥时，云端引擎不可用，报「未配置凭据：MIMO_API_KEY」这类错误。自动选择引擎时（例如电池供电时优先使用云端），转写会退回本机并写明原因；明确指定云端引擎时，只有配置了 `fallback` 才会退回。

## 已知限制

Windows 还不支持。屏幕和窗口需要为启动 MCP 客户端的应用授予 macOS 屏幕录制权限。本机识别需要另外安装模型；云端识别需要配置密钥并允许上传。「仅本地处理」只限制 media look 自己的云端请求，返回的文字和图片仍进入 MCP 客户端的会话。其他格式和下载限制见[仓库 README](../README.md#已知限制)。

## 遇到问题

请直接联系提供源码的人；公开仓库开放后，也可在 [GitHub Issues](https://github.com/Miint-Sunny/dsh-media-look/issues) 提交问题。请写明客户端名称和版本、Node.js 版本、media look 版本、macOS 版本和芯片、操作步骤、实际结果、期望结果和错误原文。DSH 入口的问题还请提供 DSH App 版本和「插件」页中未运行的行。请勿附带密钥、令牌、Cookie 或私人聊天。

## 许可

MCP 入口随本仓库按 [MIT 许可](../LICENSE)提供。第三方署名和许可见 [NOTICE](../NOTICE)。
