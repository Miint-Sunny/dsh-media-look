# media look

简体中文 | [English](README.en.md)

让模型看视频、听录音、读 PDF 和照片，**并指出答案所在的时间、页码和位置**。适用于 DeepSeek Harness、Claude Code 和 Codex。

![在 DeepSeek Harness 里问一段视频：工具抽帧、转写，模型给出答案和时间](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/demo.zh.gif)

## 安装

**DeepSeek Harness**：打开“插件”→“添加插件”，输入 `dsh-media-look`，点“安装”，再点“立即启用”。

**Claude Code 和 Codex**（Mac，需要 Node.js 22.19 以上）：

```sh
npm install -g media-look-mcp
claude mcp add media-look -s user -- media-look-mcp   # Claude Code
codex mcp add media-look -- media-look-mcp            # Codex
```

图片、PDF、Office 文档、网页和文件夹，安装后即可查看。查看音视频需要 FFmpeg。使用本机语音转写时，还需安装 speech 和转写模型，约 1.1 GB：

```sh
brew install ffmpeg speech
# 下载转写模型
speech transcribe /System/Library/Sounds/Glass.aiff --engine moss --backend mlx
```

使用本机文字识别搜索扫描件和照片中的文字，需另行安装约 2.8 GB 的组件（见[本机文字识别](#本机-ocr-和版面解析)）。使用云端引擎时无需安装对应的本机模型。这些也可以等用到时再装：缺什么，工具会把要运行的命令写给模型，由它来问你要不要装。

**会不会上传**　默认自动选择引擎。在线时，电池供电、本机识别失败或处理过慢，都可能将音频或页面图发给 Google（Gemini）并计费。DeepSeek Harness 使用“模型”页密钥时，首次向每个接收方上传前会询问。使用专用密钥文件时不询问。要停用云端处理、联网读取网页、网页存档和视频下载，请开启“仅本地处理”。已缓存的网页正文仍可查看，直至缓存过期。工具返回的画面和文字仍会交给当前会话的模型。

**更新**　同时使用 DSH 插件和 MCP 入口时，请将两者都更新到同一版本。只安装了一个入口时，更新该入口即可。更新后，请重启仍在运行的会话。0.4.0 重新导出底稿和字幕时会覆盖“未转写”标记。如果混用过两个版本，请用新版重新查看该录音或视频，再核对导出的文件。

在 DeepSeek Harness 里只装插件，不要再连接 MCP，否则会出现两份同名工具。更新、卸载和排查见[安装说明](https://github.com/Miint-Sunny/dsh-media-look/blob/main/docs/installation.md)。

## 能做什么

### 视频：看画面，也听旁白

抽取关键画面，每格标注时间；声音转为带时间的文字。答案只出现在旁白中时也能找到。

![问浅烘豆子该用多少度，答案来自 0:13 的旁白](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/video.zh.webp)

### PDF：翻到那一页，再放大

先看目录和缩略图，再打开某一页，再放大一小块。小字、脚注、图表都看得清。

![问 9 月收入为什么更低，答案在第 3 页的脚注](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/pdf.zh.webp)

### 照片和扫描件：找到那一行字

搜索一个词，返回它在图中的位置，再按位置放大核对。

![在小票照片里找 Wi-Fi 密码](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/photo.zh.webp)

还能看网页、Word、幻灯片、表格、电子书、文件夹、ZIP，以及 Mac 的屏幕和窗口，完整清单见[支持的内容](#支持的内容)。

图里的视频、报告和小票是为演示做的。画面、转写和位置是工具真实返回的，问答是照这些结果写的示例。

## 需要什么

- **DeepSeek Harness**：`>=0.3.0-rc.1 <0.5.0-0`（见 `package.json` 的 `engines.dsh`，范围外版本不加载），已在 0.3.0-rc.5 和 0.4.0-rc.1 上验证。插件使用 App 自带的运行时。
- **MCP 入口**：仅支持 Mac。
- **系统**：Mac 已在 Apple 芯片上验证。随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎，其余功能尚未验证。Windows 使用 DeepSeek Harness 插件入口，转写和文字识别走云端，已验证和没验证的项见[已知限制](#已知限制)。
- **网页**：可以直接请求；需要浏览器渲染时使用本机的 Chrome 或 Edge。
- **音视频**：需要 ffmpeg 和 ffprobe；下载视频网站的链接需要 yt-dlp。macOS 默认从 `/opt/homebrew/bin/` 查找，Windows 从系统 PATH 查找，也可以在配置中填写绝对路径。
- **Office 文档**：DOCX、PPTX、XLSX 直接读取文字。查看 Word 和幻灯片排版后的页面、打开旧版 Office 文件，以及 Windows 上的 PDF 页面图，要用 DeepSeek Harness App 自带的 LibreOffice 套件（`doc.office.kit`）。iWork 文档只支持 macOS，需要对应的 Pages、Keynote 或 Numbers。
- **云端功能**：可选，需要对应提供方的 API 密钥，见[云端和密钥](#云端和密钥)。

## 支持的内容

| 类型 | 返回内容 | 位置写法 |
| --- | --- | --- |
| 图片：png、jpg、webp、gif、heic、avif、svg、tiff、bmp | 缩到合适大小、填充白色背景的图；长截图分段；动图只给第一帧 | `@x,y,w,h` |
| 视频：本机文件（mp4、mov、mkv、webm、m4s 等），或允许网站的链接（先下载） | 关键帧宫格（每格标注时间）和对白节选 | `1:20`、`1:20-1:45`，可再加 `@x,y,w,h` |
| 音频（mp3、m4a、wav、flac、opus 等） | 带时间的转写 | 同上 |
| 网页和文章 | 按标题分节的正文、目录和图片列表；需要时截图 | `sec2.1`、`img3`、`@x,y,w,h` |
| 网络图片 | 下载后按图片处理 | `@x,y,w,h` |
| 屏幕和窗口（仅 macOS） | 主屏、指定显示器或某个窗口的截图 | `@x,y,w,h` |
| 文件夹 | 目录清单：每项的类型和概览，子文件夹只列名称和项数 | `item3` |
| ZIP 压缩包 | 条目清单；放大某一条目时解压到私有临时目录再查看 | `item3` |
| 文字版和扫描版 PDF | 文字层、页数、大纲，按页查看正文或页面图 | `p3`、`p3-5`、`p3@0,0,1,0.3` |
| Word（DOCX、DOC、ODT、RTF、Pages） | 按标题读正文和文内图片，可查看排版后的页面 | `sec2.1`、`img1`、`p2` |
| 幻灯片（PPTX、PPT、ODP、Keynote） | 标题、正文、讲者备注和单页图 | `s5`、`s5@0,0,1,0.5` |
| 表格（XLSX、XLS、ODS、CSV、TSV、Numbers） | 按表预览，查找返回单元格 | `Sheet1!B3`、`Sheet1!A1:F20` |
| EPUB | 目录、章节和插图 | `sec2`、`img1` |
| 字幕（SRT、VTT、ASS） | 字幕正文和时间段 | `1:20-1:45` |
| 文本（TXT、Markdown、LOG、JSON） | 按标题或分段读正文，能识别 GBK 等旧编码 | `sec1`、`sec2.1` |

`@x,y,w,h` 的四个数是 0 到 1 的相对坐标，以图片或页面左上角为原点。一节超过 3,000 个字（`doc.textChunkChars`）会切成续段 `secN#2`、`secN#3`。加密的 PDF 和 zip 会提示需要密码。`.tar`、`.7z`、`.rar` 暂不支持。扩展名不属于以上几类的文件，先用 ffprobe 判断是不是音视频，不是再按图片处理。

视频下载只允许 `download.allowedHosts` 里的网站，默认是哔哩哔哩（bilibili.com、b23.tv）。仅需语音内容时，调用 `look_fetch` 并设置 `focus: 'audio'`，只下载音频；音频的时长上限单独设置（`download.maxAudioMinutes`，默认 600 分钟；视频为 `download.maxDurationMinutes`，默认 120 分钟），下载后对同一链接调用 `look` 即转写这份音频。在 DSH 中，当前模型不支持图片输入时，`look` 也优先只下载音频；没有单独音频的视频，下载低清晰度版本。MCP 入口无法判断模型是否支持图片。没有可复用的下载记录时，直接调用 `look` 查看视频链接会下载画面。只需语音时，请先用 `look_fetch` 并设置 `focus: 'audio'`。下载的视频、屏幕截图和解压出的 ZIP 条目保留 24 小时，帧图、转写、网页正文和截图等缓存保留 14 天，缓存总量上限 2 GB。移动硬盘等其他卷上的音视频和文档要先复制到本机。2 MB 以上的副本在最后一次使用 10 分钟后删除（`cache.sourceCopyMinutes`，0 表示用完即删；Windows 上用完即删）。这些副本不计入缓存总量上限，空闲的副本合计最多另占 4 GB（`maxInputGB`）。

## 四个工具

| 工具 | 做什么 |
| --- | --- |
| `look` | 查看目录、正文和预览。`about` 指定想找的内容，`dryRun` 只探测大小、时长和预计费用 |
| `look_zoom` | 按位置查看页、幻灯片、表格范围、文中插图、网页小节或时间段 |
| `look_find` | 按词搜索文档、网页、图片或音视频，返回页、区域、单元格、小节或时间；扫描页和图片会做文字识别 |
| `look_fetch` | 把本机文档导出为 Markdown，网页导出正文和截图，下载视频或文件直链。直链必须指定 `saveTo`；指定的保存位置不覆盖已有文件 |

每个结果包含类型和基本信息、素材文字、图片、可以直接复制的下一步调用和耗时。长视频转写、下载这类耗时任务，MCP 入口等待 `mcp.waitSeconds` 指定的时间（默认 40 秒）。任务尚未完成时，先返回“后台运行中”，用相同参数再调用即可取结果；DSH 入口最长等到接近工具超时（timeoutSeconds，默认 1800 秒），仍未完成时同样返回“后台运行中”。

转写文字超过 `look.budget.textChars`（默认 6,000 字）且可以确定续读位置时，结果写明返回到哪个时间，“下一步”的第一条调用用于继续读取，每次续读都保留原来的结束时间。单句过长、无法生成续读位置时，请在转写稿底稿中查看完整原句。

首选引擎支持说话人标注时（MOSS、MOSS Pro、Gemini），相邻分段默认重叠 60 秒（`audio.speakerOverlapSeconds`，0 表示不重叠）。分段上限取首选和备用引擎中的最短值。重叠时长的两倍不小于该上限时，不重叠。按两段都转写到的句子把说话人编号统一为 S1、S2…；在重叠部分未发言的说话人在下一分段可能使用新编号，结果中会写明。全程每个分段最多两人时（两人对话），一个分段边界上只能对应一人时，另一人按排除法也视为同一说话人，结果中写明是推断的；有一段出现第三个人就不推断。下载超过时长或大小上限时，报错写明视频的时长或预计大小、上限和对应的配置项（`download.maxDurationMinutes`、`download.maxFileMB`）。

用 `look_zoom` 换引擎重听时，只转写指定时间段内需要重听的部分。如果起点或终点落在原句中间，结果会注明该段有两个版本。录音和设置没有变化时，按“下一步”续读会沿用重听结果，不再转写或上传音频。如果更换了录音文件，请重新查看新文件，不要沿用以前的续读调用，否则会按新的请求转写，并可能上传新的音频。底稿、字幕和后续搜索保留原稿。

转写不完整时，`look`、`look_zoom` 和 `look_find` 会列出未转写的时段、原因和处理方法。搜索只涵盖已读取的内容。没有可搜索的对白时，结果会说明原因。

用 `look_find` 查询音视频时间点（如 `1:20`）时，工具按时长定位，不转写或上传音频。要查看该时段的对白和画面，可按提示调用 `look_zoom`。查词时，工具会按转写设置补齐缺少的部分，使用云端引擎会上传音频并计费。

搜索音视频时，结果会区分匹配总数和列出的时间段数。正文默认最多列出 4 处（`locate.maxWindows`）。超过上限时，可按“下一步”给出的时间范围查看其余内容。

转写不完整时，`transcript.md` 会在文首说明，正文和 `transcript.srt` 会在对应的时间标出未转写的时段和原因。交付前先核对“未转写”标记，再判断稿件是否完整。缺失内容尚未补齐时，逐字稿和整理稿都要保留文首说明和对应的时间标记。静音不计为缺失。

两个入口都带一份给模型的使用说明（`lib/look/guide.js`）：DSH 入口注册为技能“media-look”，模型按需读取；MCP 入口在连接时作为服务器说明交给客户端。说明写了先用 look 再按“下一步”查看、视频网站的链接交给 media look 下载、遇到上限按报错处理、长转写按时间段读完、如何选择转写引擎，以及说话人编号的统一方式和限制。

## 屏幕和窗口

`look(target="screen")` 截主屏，`screen:2` 截第二块显示器；`look(target="window")` 列出可见窗口，`window:3` 截第 3 个。用系统自带的 `screencapture`（仅支持 macOS）。截图会返回给当前会话的模型，默认缓存 24 小时。对截图缓存路径调用 `look_find` 搜索文字，或用 `look`、`look_zoom` 识别整图和选区时，默认只用本机，即使设置了“云端优先”。仅在明确传入 `assist="cloud"` 且允许上传时，才会发送截图或选区并计费。识别出的文字按 `cache.ttlDays` 缓存，默认 14 天。

需要 macOS 的屏幕录制权限：在“系统设置 → 隐私与安全性 → 屏幕与系统录音”里为运行 media look 的应用开启（DSH 入口是 DeepSeek Harness；MCP 入口是启动 MCP 客户端的应用，如终端），开启后重新打开该应用。配置页的“允许查看屏幕和窗口”（`look.screen.enabled`）默认开启。

## 文档和辅助识别

模型可直接查看页面图和已有文字。查找扫描件中的文字、解析公式、表格或插图时可使用识别功能，传 `assist` 参数请求文字识别或版面解析。模型不支持图片输入时，查看图片、无可用文字层的单页或可能含公式的单页会自动进行版面解析：

- `assist="ocr"`：提取文字，本机 PaddleOCR 返回逐行文字和行框。`look_find` 查找扫描页时自动进行。
- `assist="layout"`：解析公式、表格和带位置的插图。本机按 `ocr.layout.engines` 的顺序选版面引擎，默认先用 PaddleOCR-VL-1.8，它未安装或解析失败时用 LightOnOCR-3；只有设置和上传许可允许时，本机都没有结果才会改用云端。
- `assist="cloud"`：请求云端重新解析这一页，用于本机结果有误时。指定参数不能代替上传许可。

```text
look(target="/资料/论文.pdf")
look_zoom(target="/资料/论文.pdf", at="p3")
look_zoom(target="/资料/论文.pdf", at="p3@0,0.4,1,0.35", assist="layout")
look_find(target="/资料/论文.pdf", query="延期")
```

当前会话模型不支持图片输入时，查看单页会自动做版面解析。一次主动查词最多补识别 50 页（`ocr.maxPagesPerCall`），还有剩余时结果会给出续查调用，并保留指定的识别语言。随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎。Windows 使用云端引擎。Pages、Keynote、Numbers 仅支持 macOS，通过对应 App 导出，首次使用可能需要在“系统设置 → 隐私与安全性 → 自动化”里授权。

## 本机模型安装

PDF 文字层、网页、图片、文件夹这些不需要额外模型。下面两类本机模型需单独安装，均为可选；随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎；Windows 版的转写、文字识别和版面解析只使用云端，无需安装本机模型。

### 本机语音转写（speech）

| 内容 | 来源 | 体积 |
| --- | --- | --- |
| speech 0.0.29 | Homebrew | 约 82 MB |
| MOSS INT5（中文、英文等，默认引擎） | `speech transcribe /System/Library/Sounds/Glass.aiff --engine moss --backend mlx`，存到 `~/Library/Caches/qwen3-speech/models/` | 约 1.05 GB |
| Parakeet v3 CoreML INT8（欧洲语言，可选） | `speech transcribe /System/Library/Sounds/Glass.aiff --engine parakeet`，存到同一目录，模型 `aufklarer/Parakeet-TDT-v3-CoreML-INT8-30s` | 约 641 MB |

先运行 `brew install speech ffmpeg`，再运行表里的命令下载模型。media look 调用 speech 时禁用网络，不会自己下载；表里的命令转写一段系统自带的提示音，模型不在时 speech 会先下载。默认使用 `/opt/homebrew/bin/speech`，装在别处时在配置里改 `asr.moss.command` 和 `asr.parakeet.command`。下载视频网站的链接还要 `brew install yt-dlp`。没有 speech 时，视频仍可抽帧；视频和音频的转写只能使用云端引擎。

### 本机 OCR 和版面解析

需要 macOS arm64、Homebrew Python 3.13（`/opt/homebrew/bin/python3.13`）和 uv（`/opt/homebrew/bin/uv`），可以用 `brew install python@3.13 uv` 安装。

Claude Code、Codex 用户：

```sh
# 只核对清单和远端文件信息，不下载
media-look-mcp install-ocr
# 确认下面的清单后再下载；要 LightOnOCR-3 时在末尾加 --with-lighton
media-look-mcp install-ocr --install
```

DeepSeek Harness 用户：安装脚本位于插件目录，使用 App 自带的运行时运行，无需另装 Node.js：

```sh
cd ~/.dsh/profiles/desktop/node_modules/dsh-media-look
# 只核对清单和远端文件信息，不下载
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/install-ocr.mjs --preflight
# 确认下面的清单后再下载；要 LightOnOCR-3 时在末尾加 --with-lighton
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/install-ocr.mjs --install
```

需要使用代理时，在命令前加 `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=<你的代理地址>`。

安装目录默认是 `~/.media-look/ocr/`，可用 `--root <目录>` 指定其他目录。`--install` 安装下表中除最后一行以外的内容，下载约 2.78 GB；加 `--with-lighton` 再装 LightOnOCR-3-0.8B，合计约 4.51 GB：

| 内容 | 来源 | 体积 |
| --- | --- | --- |
| 行识别环境 `venv/`：PaddleOCR 3.7.0、ONNX Runtime 1.31.1 及依赖，共 67 个 wheel | PyPI | 约 141 MB |
| PP-OCRv6 small 检测与识别模型 | Hugging Face，`PaddlePaddle/PP-OCRv6_small_det_onnx`、`PP-OCRv6_small_rec_onnx` | 约 32 MB |
| 韩文检测与识别模型 | Hugging Face，`PaddlePaddle/PP-OCRv5_mobile_det_onnx`、`korean_PP-OCRv5_mobile_rec_onnx` | 约 18 MB |
| 版面解析环境 `vlm-venv/`：mlx-vlm 0.7.11 及依赖，共 73 个 wheel；PaddleOCR-VL 的块识别服务和 LightOnOCR-3 共用 | PyPI | 约 253 MB |
| PaddleOCR-VL 环境 `paddle-vl/venv/`：PaddlePaddle 3.2.1、`paddleocr[doc-parser]` 3.7.0（含 PaddleX 3.7.2）及依赖，共 100 个 wheel | PyPI | 约 271 MB |
| PaddleOCR-VL-1.8 和 PP-DocLayoutV3（版面解析） | Hugging Face，`PaddlePaddle/PaddleOCR-VL-1.8`、`PaddlePaddle/PP-DocLayoutV3` | 约 2.06 GB |
| LightOnOCR-3-0.8B（版面解析，加 `--with-lighton` 才装） | Hugging Face，`lightonai/LightOnOCR-3-0.8B` | 约 1.74 GB |

所有文件的版本和校验值固定在 `scripts/ocr-install-lock.json`（SHA-256，部分小模型文件为 Git blob SHA-1）；校验不符，或某组下载量超过预设值的 120% 时中止。安装记录按组写在安装目录的 `manifest.json`，旧版本留下的记录会原样换成按组的格式，不重新下载。安装目录里已有、尚未登记的组（例如已下载好的 `paddle-vl/`）先按清单核对：模型文件逐个核对字节数和哈希，环境里每个包的版本都要和清单相同，全部一致才登记，不下载；有一项不符就停止，不改动这一组的文件。新装或登记的组会自动复验一次；复验的内容更新后，再运行 `--install` 时已装好的组只重新复验，不重新下载。运行时不联网。处理耗时取决于设备和页面内容。

版面解析的模型从 PaddleOCR-VL-1.6 换成了 PaddleOCR-VL-1.8，环境和 PP-DocLayoutV3 不变。本机实测 1.8 识别英文公式更准确，中文无公式页的错字略多、每页慢约 6%，内存不变。已装 1.6 的（按上一版清单装好的，或者没登记、目录里有 `paddle-vl/models/PaddleOCR-VL-1.6` 的），再运行 `--install` 时只换模型：环境和 PP-DocLayoutV3 按清单核对、不重新下载，只下载 PaddleOCR-VL-1.8 的 7 个文件（约 1.93 GB），再复验一次。`PaddleOCR-VL-1.6` 目录留在原处，配置里没有指向它时可以删除。PaddleOCR-VL-1.8 的仓库里没有许可文本文件（模型卡写明 Apache-2.0），所以它的模型目录里没有 `LICENSE`。

解释器和模型路径默认在数据目录下的 `ocr/`（PaddleOCR-VL 的模型目录是 `ocr/paddle-vl/models/PaddleOCR-VL-1.8`），可用 `ocr.local.python`、`ocr.local.modelsDir`、`ocr.layout.lighton.python`、`ocr.layout.lighton.modelsDir` 和 `ocr.layout.paddle-vl` 下的 `python`、`serverPython`、`modelDir`、`layoutModelDir` 改；`modelDir` 指向 `PaddleOCR-VL-1.6` 目录的仍使用 1.6，配置页的“本机引擎”下面会写明更换为 1.8 的方法；安装目录不是数据目录下的 `ocr/` 时，需将上述路径指向实际位置。旧配置直接写在 `ocr.layout` 下的 `python`、`modelsDir` 照旧能读。设了 `MEDIA_LOOK_HOME` 时，新装可以加 `--root "$MEDIA_LOOK_HOME/ocr"`，装进数据目录，不用改这些路径；用前一版安装脚本装在 `~/.media-look/ocr/` 的，再运行 `--install` 时不加 `--root`，已有的组在原处保留、不重新下载，这些路径照旧指向那里。

## 设置

DSH 入口：插件页 → media look，分“本地和云端”（Windows 上为“云端”）“额度”“网页”三个选项卡。设置写在数据目录的 `config.json`，两个入口共用；保存前逐项校验，任一项不合格时全部不写入，旧文件留作 `config.json.prev`，配置文件损坏时可以在页面上恢复。打开页面后，如果当前文件或备份有变动，请先重新载入再恢复。DSH 入口在没有调用和后台任务时按新配置重新加载，MCP 入口下次启动时读取。

数据目录默认 `~/.media-look`，环境变量 `MEDIA_LOOK_HOME` 可以换。其中包括 `config.json`、`cache/`（缓存和用量记录）、`downloads/`（下载的音视频）、`private/`（cookie 副本和密钥文件，不会被当作媒体读取）、`sources.jsonl`（下载过的视频来源清单）、`ocr/`（本机 OCR）、`web-social/`（微博、小红书读取的停止记录和限速计数）。

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 运行位置（`router.runLocation`、`ocr.runLocation`、`ocr.layout.runLocation`），分别管语音转写、文字识别、版面解析 | 自动 | “只用本机”从不发起云端请求。“云端优先”在线时优先使用云端，未配置 API 密钥或超出每日上限时改用本机；电源供电且离线时改用可用的本机引擎，电池供电且离线时暂停新的转写、文字识别和版面解析。Windows 上转写、文字识别和版面解析使用云端引擎 |
| 仅本地处理（`offlineOnly`） | 关 | 优先于运行位置设置。停用云端转写、云端文字识别和版面解析、联网读取网页、网页存档及视频下载。已缓存的网页正文仍可查看，直至缓存过期。Windows 上开启后，云端转写与文字识别、LibreOffice 转换和 PDF 页面图均不可用，PDF 文字读取已验证，DOCX、XLSX、PPTX 文字有直接读取路径（Windows 上尚未实测） |
| 密钥来源（`dsh.keySource`） | DSH“模型”页 | 只管 DSH 入口：`models` 用 DSH“模型”页的 API 密钥和 API 地址，`file` 用密钥文件，和 Claude Code、Codex 中的 media look 共用；见下方“云端和密钥” |
| 版面解析的首选引擎（`ocr.layout.engines`） | PaddleOCR-VL-1.8 | 两个本机版面引擎都已安装时才显示；先用选中的引擎，它未安装或解析失败时改用另一个。配置文件里只写一个引擎时只用它 |
| 版面引擎闲置释放（`ocr.layout.idleSeconds`） | 300 秒 | 本机版面引擎闲置超过此时长后退出，释放内存（PaddleOCR-VL 运行时约占 5 GB）；配置页的说明按这个值显示 |
| 允许查看屏幕和窗口（`look.screen.enabled`） | 开 | 仅支持 macOS；关闭后 `screen`、`window` 写法报错 |
| 云端费用上限（`cloud.maxCostPerDay`） | 10 元 / 天 | 估算值，实际费用以提供方账单为准 |
| 音视频上传上限（`cloud.maxMinutesPerDay`） | 30 分钟 | 云端转写上传的音视频时长 |
| 时区（`cloud.timeZone`） | 跟随系统 | 每日 0 点重置 |
| 云端转写引擎（`router.cloudAsr`） | Gemini | 自动模式优先使用云端或改用云端时都使用此引擎 |
| 本机慢任务阈值（`router.slowSeconds`） | 40 秒 | 运行位置为“自动”并开启对应开关时，本机预计耗时超过此值会优先尝试云端。转写和文字识别共用此阈值。默认按各模型最近 5 次的单位耗时估算。上传仍受许可和每日上限限制 |
| 允许读取的目录（`allowedRoots`、`mcp.allowedRoots`） | DSH 工作区；MCP 为主目录 | 其他位置无法读取；自动授权的截图、下载和解压目录同样受下述限制 |
| `deniedPaths` | `[]` | 在默认清单（含 `~/.ssh`、`~/.aws` 等）之外禁止读写的路径，指向这些位置的符号链接同样受限 |
| `defaultDeniedPathExceptions` | `[]` | 按完整路径移除默认项。明确禁止的路径、私有目录、暂存目录和使用中的凭据仍受保护。手动添加此项前，请先更新已安装的入口。 |
| 文件夹最多列出项数（`look.folder.maxItems`） | 200 | 超过时写明还有多少项 |
| 最大页数 / 页面图 DPI / 表格预览行数（`doc.maxPages`、`doc.renderDpi`、`doc.sheetPreviewRows`） | 1000 / 144 / 30 | |
| 返回的图片数（`look.budget.lookImages`、`look.budget.zoomImages`） | 4 / 6 | `look` 和 `look_zoom` 每次返回的图片数上限 |
| 素材文字上限（`look.budget.textChars`） | 6000 字 | 每次结果 |
| 网页请求超时 / 页面大小上限 / 正文识别时限（`web.timeoutSeconds`、`web.maxPageMB`、`web.extractTimeoutSeconds`） | 15 秒 / 10 MB / 20 秒 | 超过识别时限时改为提取整页文字，并在结果中说明 |
| 网页正文缓存 / 读取级别记忆（`web.cacheMinutes`、`web.siteMemoryDays`） | 60 分钟 / 7 天 | 微博、小红书读取的停止记录也保留 `web.siteMemoryDays` 天，但至少 1 天，设为 0 时仍保留 1 天 |
| Cookie 副本（`web.cookies`、`download.cookiesFile`） | 空 | 需要登录的网站，登记 Netscape 格式的 cookie 副本文件；这两项只读取副本文件，不读浏览器的 Cookie 库 |
| 下载用的浏览器 Cookie（`download.cookiesFromBrowser`） | 空 | 下载视频时使用浏览器的 Cookie，与 `download.cookiesFile` 只能选一个。写一个浏览器，或按检测顺序写几个，例如 `["ego lite", "chrome", "safari", "edge"]`：`ego lite`、`chrome`、`edge`、`safari` 由 media look 读取（仅 macOS），每次下载前依次检查有没有允许下载的网站的登录 Cookie（只看本机 Cookie 的名称和到期时间，哔哩哔哩看 SESSDATA），使用第一个有的浏览器，都没有时不带 Cookie；只导出允许下载的网站的 Cookie，写入私有临时文件交给 yt-dlp，下载结束后删除。`ego lite`、`chrome`、`edge` 可在名称后指定个人资料，例如 `chrome:<个人资料名称>`，不写时用最近使用的个人资料；首次读取时钥匙串请求访问该浏览器的项目（如“Chrome Safe Storage”），选择“始终允许”后不再询问；`safari` 需要运行 media look 的应用有完全磁盘访问权限。其他浏览器名（如 `firefox`）只能单独写，交给 yt-dlp 读取。配置页“网页”中的“视频下载的 Cookie”显示每个浏览器的检查结果和下载时使用的那一个 |
| 允许 Fake IP（`web.allowFakeIpRange`） | 开 | 允许域名解析到 198.18.0.0/15：DNS 同时返回 198.18.0.0/15 中的地址和 IPv6 地址时，只连接该 IPv4 地址，同时返回的 IPv6 假地址既不检查也不连接，所以 Clash、sing-box、Xray 等代理的 IPv6 网段（如 `2001:2::/48`、`fc00::/18`、`fdfe:dcba:9876::/64`）都不影响读取；仅返回 IPv6 地址时，允许 2001:2::/48 中的 Fake IP。私有地址、回环地址、其他保留地址和 Fake IP 字面量仍受限制 |
| 网页存档（`web.archive.enabled`） | 关 | 仅当公开 HTTPS 网页返回 5xx 或读取超时且网址通过检查时，向 Internet Archive 查询已有快照，每天最多 20 次，不提交新存档 |
| 微博、小红书读取（`web.social.enabled`、`web.social.sites`、`web.social.maxPerMinute`） | 关 / 都不选 / 每分钟 6 次 | 开启、选择网站并为该网站登记 Cookie 副本后，使用用户本人账号的 Cookie 读取单条微博和小红书笔记；`web.social.maxPerMinute` 是同一网站每分钟的读取次数上限（1–30），超过时等待。在 Claude Code、Codex 中用 MCP 入口的，先更新 `media-look-mcp` 再开启，旧版本读到这一组会无法启动。见下方“网页读取”。风险声明：读取微博、小红书时使用用户本人账号的 Cookie，属于两个平台条款禁止的程序访问。账号被限制、封禁或产生其他后果，由用户自行承担。media look 不绕过平台的验证和风控。 |

主目录下以点开头的文件和文件夹，以及 `~/Library/Application Support`、`~/Library/Containers`、`~/Library/Group Containers` 和它们的子目录，默认只允许读取图片、音频、视频和 PDF。要读取其他类型，请在 `allowedRoots`（DSH）或 `mcp.allowedRoots`（MCP）中明确列出所在目录。禁止清单仍然优先。

**保存位置**

MCP 默认允许将 `saveTo` 指定在 `~/Downloads`、`~/Documents`、`~/Desktop`、`~/Movies`、`~/Music`、`~/Pictures` 和启动时的工作目录中。工作目录是主目录或根目录时不计入。手动设置 `mcp.allowedRoots` 后，按指定的目录读取和保存。DSH 使用工作区和 `allowedRoots`。

两个入口都会检查符号链接指向的实际位置。允许目录下的各级名称不能以点开头。主目录下以点开头的文件和文件夹以及 `~/Library` 禁止保存，云盘目录 `~/Library/Mobile Documents` 和 `~/Library/CloudStorage` 除外。数据目录中只有下载和媒体导出位置可用于保存，仍须符合上述规则。

其余字段（引擎地址、超时、并发等）见 `lib/config.js`。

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

## 云端和密钥

云端是可选的，用于语音转写、文字识别和版面解析。使用云端会上传音频或页面图并计费，结果里写明去向和估算费用。

| 用途 | 提供方 | 默认模型 |
| --- | --- | --- |
| 语音转写 | Gemini、OpenAI、MiMo、MOSS Pro | `gemini-3.5-transcribe`（Gemini）。其他提供方仅按配置或调用中明确指定的选择使用 |
| 文字识别、版面解析 | Gemini（默认）、OpenAI（`ocr.cloud.provider` 设为 `openai`） | `gemini-3.1-flash-lite`、`gpt-6.1-terra` |

在 DSH 中使用“模型”页的密钥时，首次向每个接收方上传前会显示接收方、内容类型、本次提交的估算费用和每日上限。选择“允许”或“只用本机”后，音频和页面图共用这一选择。可在 media look 配置页的“API 密钥 → 上传许可”中更改。接收方由提供方和 API 地址的协议、主机及端口确定。没有可用的提问界面、取消或等待超时时，本次只用本机，不保存回答。

DSH 选择“密钥文件”时和 MCP 入口一样，使用专为 media look 配置的密钥，不询问，也不使用“模型”页的上传许可。两种来源都遵守运行位置、“仅本地处理”和每日上限。默认每日最多上传 30 分钟音频，估算费用上限为 10 元，音频没有传出的请求不计入。MiMo、MOSS Pro 仅在配置或调用中明确指定时使用。

- **DSH 入口**按配置页“API 密钥”一组的“密钥来源”（`dsh.keySource`）取密钥，默认使用 DSH“模型”页（`models`）。云端转写和文字识别默认使用 Gemini，也可选择 OpenAI。转写还可明确选择 MiMo（在模型页中名为 Xiaomi）。每次请求都从 DSH“设置 → 模型”读取对应提供方的 API 密钥和 API 地址（含 MiMo 的 Token Plan 路由或自定义地址），不读密钥文件，也不再使用已废弃的 `dsh.keys`。“模型”页未添加某个提供方时，该提供方不可用，自动选择时会尝试其他可用引擎；如需禁止上传，请选择“只用本机”或开启“仅本地处理”。用“登录”方式接入的提供方（如 `openai-codex`）暂不支持。MOSS Pro 不在模型页里，DSH 入口从 DSH 凭据库按 `asr['moss-pro'].apiKeyEnv`（默认 `MOSS_API_KEY`）读取，可直接在 media look 设置页保存或移除。
- “密钥来源”选“密钥文件”（`file`）时，DSH 入口和 MCP 入口完全一样：按配置里的凭据名从密钥文件取四家（含 MOSS Pro）的密钥，API 地址和模型用 `config.json` 里的，不读模型页。这样 DSH、Claude Code、Codex 共用同一份密钥。此时配置页增加一行只读的“API 地址”，密钥在页面底部“密钥文件”一组填写；切换后点“保存”，DSH 按新配置重新加载 media look。
- **MCP 入口**一直从数据目录的 `private/keys.env`（可用顶层 `keysFile` 改）读，每行 `KEY=VALUE`，`#` 开头是注释，建议权限 600；API 地址使用配置中的默认值或自定义 `baseURL`。默认的 Gemini 使用 `GEMINI_API_KEY`。其他提供方使用 `OPENAI_API_KEY`、`MIMO_API_KEY` 或 `MOSS_API_KEY`。文件修改后下次调用就生效，值不会写进日志和结果。
- Gemini 请使用已开通结算的付费层密钥：免费层上传的内容会被用于改进模型。
- MiMo 支持按量计费密钥和 Token Plan 密钥：跟随模型页时用模型页里选用的 Xiaomi 路由或自定义 API 地址；用密钥文件时（MCP 入口，以及选了“密钥文件”的 DSH 入口），Token Plan 密钥（以 `tp-` 或 `ttp-` 开头）需将 `asr.mimo.baseURL` 改为所属集群的地址（例如 `https://token-plan-cn.xiaomimimo.com/v1`），配置页会提示。
- 转写与文字识别共用 `cloud.maxCostPerDay`：转写按选中模型在 `asr.<引擎>.models` 中的每分钟报价扣减；文字识别按选中模型在 `ocr.cloud.<提供方>.prices` 中的每页估算单价（例如 `gemini-3.1-flash-lite` 0.02 元、`gpt-6.1-terra` 0.15 元）扣减。DSH 入口跟随模型页时，若选中的文字识别模型已从模型页移除或不支持图片输入，将自动改用推荐模型并按推荐模型单价计费；用密钥文件时照配置里选的模型调用，配置页的模型菜单列推荐模型和单价表里的模型。

## 路由规则

选“自动”时，按电源和网络选引擎：

- 电源供电且在线：语音转写优先用本机（中文、英文、日文、韩文用 MOSS，其他欧洲语言用 Parakeet）；默认允许在本机预计耗时超过 `router.slowSeconds`（默认 40 秒）或转写失败时改用云端。续转写时保留已有文字，按剩余音频和必要的重叠时长估算耗时。选择引擎时优先使用本次指定的语言，未指定时沿用已有转写的语言。
- 电池供电且在线：默认优先使用云端（Gemini），本机作为备用。关闭 `router.batteryCloudFirst` 后，运行位置选“自动”的语音转写只用本机；调用明确指定云端引擎时仍可上传。关闭 `ocr.batteryCloudFirst` 后，运行位置选“自动”的文字识别只用本机，版面解析优先使用本机；明确请求云端版面解析时仍可上传。
- 电源供电时，关闭 `router.pluggedCloudWhenSlow` 后不自动上传音频。关闭 `ocr.pluggedCloudWhenSlow` 后，自动模式下的文字识别和版面解析只用本机。明确指定 `assist="cloud"` 仍可请求云端版面解析。
- 电源供电且离线：只用本机。
- 电池供电且离线时暂停新转写。仍可查看画面、按时间读取已有对白或搜索已转写的内容。

选“云端优先”时，在线优先使用云端；电源供电且离线时改用可用的本机引擎，电池供电且离线时暂停新的转写、文字识别和版面解析。

macOS 电池供电时，默认以 utility QoS 运行 ffmpeg 的抽帧和静音检测，更省电、更慢。DSH 和 MCP 仍会将文字和画面交给当前会话的模型（画面需要模型支持图片输入）。“仅本地处理”限制 media look 自己发起的联网请求。Windows 上没有本机语音转写、文字识别和版面解析引擎，这几项使用云端引擎；已通过配置接口确认云端模式与系统时区，Windows 桌面配置页尚未验证。

## 网页读取

依次尝试：直接请求 → 登记过的 cookie 副本 → 本机无头 Chrome（或 Edge）→ Chrome（或 Edge）加 cookie 副本，每种方式都检查是否取得正文，结果写明失败原因、最终使用的读取方式和抓取时间。遇到验证页不会绕过，也不解决验证码；识别出付费墙后，跳过不带 Cookie 的无头浏览器；登记了 Cookie 副本的读取方式仍会尝试。全部失败时，结果会说明改用另存 PDF、截图或登记 cookie 副本。单条微博和小红书笔记另有读取方式，默认关闭，见下方“微博、小红书”。Windows 上已用修复后的地址校验取到 IANA 示例页正文，也验证了自动找到并启动 Chrome、按指定路径启动 Edge；在桌面应用内读取网页及网页长截图尚未在 Windows 上验证。

网页请求使用 HTTP(S)，默认端口为 80 和 443。地址校验拒绝本机、内网和保留地址，Fake IP 例外由 `web.allowFakeIpRange` 控制。无头浏览器每次用临时空白配置，用完删除，网页不能下载文件。

`look` 默认不返回网页图片，正文超出预算时只给节选并列出小节位置；`look_zoom(at='sec2')` 继续读，`img1` 查看文中图片，`@0,0,1,0.3` 查看整页截图顶部。开启网页存档后得到的是历史快照，结果会标明日期和来源，只有正文和小节，没有图片和截图。

### 微博、小红书

> 读取微博、小红书时使用用户本人账号的 Cookie，属于两个平台条款禁止的程序访问。账号被限制、封禁或产生其他后果，由用户自行承担。media look 不绕过平台的验证和风控。

默认关闭。要读取单条微博或小红书笔记：

1. 在 Claude Code、Codex 中用 MCP 入口的，先把 `media-look-mcp` 更新到带这项功能的版本（见 [mcp/README.md](mcp/README.md) 的“更新和卸载”）：旧版本不支持 `web.social`，读到这一组会无法启动。数据目录内的旧版 MCP 入口不支持这组设置时，DSH 配置页会拒绝保存或恢复这组设置。
2. 在自己的浏览器里登录微博移动版（m.weibo.cn）或小红书网页版，把这个网站的 Cookie 导出成 Netscape 格式的文件，放在 `~/.media-look/private/` 下，权限设为 600。
3. 在 `config.json` 的 `web.cookies` 中登记这个文件：微博登记 `weibo.cn`，小红书登记 `xiaohongshu.com`，例如 `{ "hosts": ["weibo.cn"], "file": "~/.media-look/private/weibo.cookies.txt" }`。
4. 开启 `web.social.enabled`，在 `web.social.sites` 中选择 `weibo`、`xiaohongshu`。

支持的链接：微博 `weibo.com/<uid>/<id>`、`weibo.com/detail/<mid>`、`m.weibo.cn/detail/<id>`、`m.weibo.cn/status/<id>`、`m.weibo.cn/<uid>/<id>`；小红书 `xiaohongshu.com/explore/<id>`、`xiaohongshu.com/discovery/item/<id>`、`xiaohongshu.com/user/profile/<uid>/<id>` 和 `xhslink.com` 短链。小红书请使用分享得到的完整链接，不带 `xsec_token` 参数的链接可能被拒绝访问。media look 用本机无头 Chrome 加 Cookie 副本打开微博移动页或小红书笔记页，取正文、图片、作者和发布时间（小红书另有标题），并核对读到的是请求的那一条；不截取网页。

- 打开时，页面本身和页面里的框架（iframe）的每一次跳转都在发出之前检查：页面本身要跳到登录页、访客页、验证页或风控页，或者跳出这个网站（微博另外允许新浪的几个单点登录中转地址），框架要打开登录页、访客页或验证页，就停在这一步，那个页面不加载，它的脚本也不运行。页面自己弹出的新窗口由 Chrome 的弹出窗口拦截功能阻止；个别仍然开出来的新窗口会立即关闭，这时它的第一个请求可能已经发出。小红书页面写着没有登录（被登录墙遮挡的内容不读取），或者内容已删除、无法识别、不是请求的那一条，也都停止并写明原因，不换其他读取方式重试。页面加载超时时，先检查已加载的内容。能确认是请求的微博或笔记时返回已读取的部分，并说明页面未加载完成。无法取得内容时停止读取，并按下述规则记录。
- 停止记录在数据目录的 `web-social/` 里，DSH 入口和 MCP 入口共用：需要登录、验证和风控记在网站上，删除、无法识别、超时和跳出网站记在这条链接上（一条微博的 mid 和 bid 两种写法都记），保留 `web.siteMemoryDays`（默认 7 天，至少 1 天）。记在网站上的停止原因对这个网站的所有网址都有效，期间不再请求；只有“需要登录”在替换 Cookie 副本文件后解除，验证和风控要等满期限。网站一次都没有响应就超时的不记。小红书链接没有 `xsec_token` 或取值为空时，需要登录和按链接记的结果都不记，只提示改用完整链接。要提前清除停止记录，删除数据目录下的 `web-social/` 文件夹，再重启 DSH 和用到 MCP 入口的 Claude Code、Codex：运行中的入口在内存里另记了一份。
- 同一网站每分钟最多读取 `web.social.maxPerMinute` 次（默认 6，最多 30），超过时等待；同一网站同时只读取一条，DSH 入口和 MCP 入口共用计数。无法读取计数时按这一分钟的额度已满处理，等满一分钟。
- 小红书能否读取取决于平台风控，可能无法读取。不带 Cookie 打开小红书时，页面数据写的都是没有登录，media look 不读登录墙后面的内容，所以开关关着时读小红书基本都会停下；读取小红书需开启 `web.social.enabled` 并登记本人的 Cookie 副本。
- 只读取单条内容，不支持时间线、搜索和批量读取。开关关闭、没有选择该网站或没有登记 Cookie 副本时，这两个网站照常按上面的读取方式依次尝试，但不使用 Cookie 副本，并照同样的规矩停止：任何一种读取方式遇到登录页、访客页、验证页或删除提示（网站返回 401、403、429 这类状态码也算），或者小红书页面写着没有登录，就不再换下一种，读取失败时写明原因并附上风险声明。开关开着并选择了该网站时，不带 Cookie 的读取碰到验证页也记在网站上。
- 使用微博、小红书专用读取方式时，每个会话首次返回结果或报错时附风险声明。MCP 入口按服务进程计算。

## 已知限制

- Windows 支持情况（DSH 插件入口）：以下结果来自较早版本在 Windows 11、DSH 0.2.2-rc.5 上的验证。当前版本要求 DSH `>=0.3.0-rc.1 <0.5.0-0`。
  - **Windows 上能用**：PDF 文字层（PDF.js，开启“仅本地处理”时仍可读文字、PDF 页面图停用）与 App 自带 LibreOffice Kit 渲染的页面图（含扫描页、A0 大页、超 64 MiB 文件以及加密和损坏文件的报错）；PNG 图片；音频时长读取；云端模式接口与系统时区跟随；`transcript.md` 写出逻辑；经地址校验后读取到 IANA 示例页正文；自动找到并启动 Chrome，以及按指定路径启动 Edge。
  - **只在 macOS**：截取屏幕和窗口；本机语音转写（MOSS、Parakeet）；本机文字识别（PaddleOCR）与本机版面解析（PaddleOCR-VL-1.8、LightOnOCR-3）；iWork 文档（Pages、Keynote、Numbers）；RTF（依赖 macOS `textutil`）；需系统 `sips` 转换的图片格式（如 HEIC）；由插件直接读取浏览器 Cookie（`download.cookiesFromBrowser` 的 `ego lite`、`chrome`、`safari`、`edge` 与多浏览器顺序检测）；MCP 入口。
  - **尚未在 Windows 上验证**：桌面设置页界面；在应用内读取网页及无头浏览器网页长截图；云端实际调用（转写、文字识别、版面解析、视觉）；真实转写及缓存中生成的 `transcript.md`；Office 文档（现代 Office 直接读取与旧版 DOC/XLS/PPT 转换，开启“仅本地处理”时 LibreOffice 转换停用）；视频抽帧与宫格、视频网站下载；Windows 原生 `tar.exe` 解包复验。
- 随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎，其余功能尚未验证。屏幕和窗口需要 macOS 系统权限，本机模型需要另外安装。
- 视频下载默认只允许哔哩哔哩；其他网站需添加到 `download.allowedHosts`。单个视频上限 512 MB、时长上限 120 分钟；只下载音频时，时长上限为 600 分钟。
- 文件夹和压缩包的 `look_find` 只按名称搜索，不读内容。
- 在线 PDF 和 Office 文件要先用 `look_fetch(target, saveTo)` 保存到本机再查看。
- 在 DeepSeek Harness 里，为子智能体指定支持图片输入的模型，需要先在“插件 → 子智能体”开启“允许 Agent 为子智能体选择模型”；media look 自己不启动子智能体。

## 遇到问题

在 [GitHub Issues](https://github.com/Miint-Sunny/dsh-media-look/issues) 提交问题。请提供 DSH App 版本、插件名和版本、系统版本与架构（macOS 版本与芯片，或 Windows 版本）、操作步骤、实际结果和期望结果，以及“插件”页中未运行的行和报错原文；也可以附截图。请勿提交 API 密钥、令牌、Cookie 或私人聊天。

觉得有用，欢迎[点个 star](https://github.com/Miint-Sunny/dsh-media-look)。

## 开发

源码仓库里，插件的依赖装在根目录，MCP 入口的依赖装在 `mcp/`。克隆后先按锁文件安装依赖，再运行测试：

```sh
npm ci --legacy-peer-deps --ignore-scripts
npm ci --prefix mcp --ignore-scripts
npm test
cd mcp && npm test
```

必须加 `--legacy-peer-deps`：DSH 的 peer 依赖由 App 提供，不从 npm 安装。

发布到 npm 的包从干净的克隆打包：按上面的步骤安装根目录依赖，再运行 `npm pack`。`package.json` 的 `bundleDependencies` 让 npm 把 `node_modules` 里的 defuddle、linkedom、puppeteer-core 和它们的依赖打进包，所以打包前 `node_modules` 要和 `package-lock.json` 一致；开发依赖不进包。

## 许可

本插件以 [MIT 许可](LICENSE)发布。移植自 dsh-video-lens 的部分，上游许可和署名见 [NOTICE](NOTICE)。插件包里附带的第三方依赖各按自己的许可发布，清单也在 NOTICE 里。
