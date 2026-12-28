# 安装 media look

简体中文 | [English](installation.en.md)

## 在 DeepSeek Harness 中安装

### 安装前

- 支持 macOS（已在 Apple 芯片上验证；随附的安装脚本只支持 Apple 芯片的 Mac；Intel Mac 无法安装本机文字识别和版面解析的组件，请使用云端引擎，其余功能尚未验证）和 Windows（已在 Windows 11 上验证 PDF、PNG 图片、音频时长、用修复后的地址校验取到网页正文及云端模式接口与系统时区；转写、文字识别和版面解析使用云端引擎，仅 macOS 功能与尚未在 Windows 上验过的项见 [README 的已知限制](../README.md#已知限制)）。
- DSH App 版本需满足 `>=0.3.0-rc.1 <0.5.0-0`。
- 插件使用 App 自带的运行时，无需单独安装 Node.js。

### 在插件页安装

1. 在 DSH 打开“插件 → 添加插件”，在“包名或地址”中输入 `dsh-media-look`，点“安装”。
2. 安装成功后点“立即启用”，或在插件列表打开对应开关。在“插件”页确认 `media-look` 组件显示“运行中”。

### 用命令行安装

先启动一次 DSH 桌面端，以初始化 `desktop` 配置（profile），然后完全退出 App，用 App 自带的 `dsh` 执行：

```sh
dsh plugin --profile desktop add dsh-media-look
```

安装后重新打开 App，在“插件”页核对状态。

### 更新

在“插件”页打开 media look 的详情，点“更新”。如果还安装了 MCP 入口，请运行 `npm install -g media-look-mcp@latest`。

同时使用 DSH 插件和 MCP 入口时，请将两者都更新到同一版本。只安装了一个入口时，更新该入口即可。更新后，请重启仍在运行的会话。0.4.0 重新导出底稿和字幕时会覆盖“未转写”标记。如果混用过两个版本，请用新版重新查看该录音或视频，再核对导出的文件。

0.3.0 以前用 `.tgz` 链接装的版本叫 `@miint-sunny/dsh-media-look`：先卸载它，再按上面的步骤安装 `dsh-media-look`。设置和缓存在 `~/.media-look/`，不受影响。

### 卸载

在“插件”页打开插件详情，点“卸载”。也可以完全退出 App 后运行 `dsh plugin --profile desktop remove dsh-media-look`。卸载后，设置和缓存仍保存在原数据目录 `~/.media-look/`。

### 首次设置

在“插件”页打开 media look 配置，按需设置运行位置、每日上限和网页访问。允许读取的目录需在 `config.json` 中用 `allowedRoots` 设置。默认数据目录为 `~/.media-look/`，可用 `MEDIA_LOOK_HOME` 修改。DSH 入口默认从“设置 → 模型”读取对应提供方的 API 密钥；也可以在配置页“API 密钥”一组把“密钥来源”改成“密钥文件”，和 Claude Code、Codex 中的 media look 共用 `~/.media-look/private/keys.env`。

图片、PDF、Office 文档、网页和文件夹不需要额外的程序和模型。音视频处理需要 ffmpeg 和 ffprobe；下载视频网站内容需要 yt-dlp。本机语音转写、文字识别和版面解析的安装量与步骤见 [README 的本机模型安装](../README.md#本机模型安装)。这些下载属于可选功能，不是安装插件本身的前提。

在 macOS 上，屏幕和窗口需要在“系统设置 → 隐私与安全性 → 屏幕与系统录音”中允许 DeepSeek Harness，仅在需要该功能时授予权限；iWork 导出可能需要对应应用的自动化权限。

两个入口使用同一数据目录时，请使用同一版本。

### 排查安装问题

先核对 DSH 版本，再查看插件详情中未运行的行和错误。仍无法解决时，在 [GitHub Issues](https://github.com/Miint-Sunny/dsh-media-look/issues) 报告。

请附 DSH App 版本、插件名和版本、系统版本与架构（macOS 版本与芯片，或 Windows 版本）、操作步骤、实际结果、期望结果、未运行的行和错误原文。也可以附截图，代替手动抄写报错。请勿附 API 密钥、令牌、Cookie 或私人聊天。

## 供 Claude Code、Codex 等使用的 MCP 入口

```sh
npm install -g media-look-mcp
claude mcp add media-look -s user -- media-look-mcp   # Claude Code
codex mcp add media-look -- media-look-mcp            # Codex
```

仅支持 Mac，需要 Node.js 22.19 以上。更新、卸载、其他客户端和配置见 [MCP 说明](../mcp/README.md)。

## 许可

本插件使用 [MIT 许可](../LICENSE)，第三方署名见 [NOTICE](../NOTICE)。
