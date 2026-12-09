# 安装 media look

简体中文 | [English](installation.en.md)

本指南适用于 DeepSeek Harness 插件 `@miint-sunny/dsh-media-look`。MCP 客户端请使用 [MCP 安装说明](../mcp/README.md)。

## 安装前

- 支持 macOS（已验证 Apple 芯片；Intel Mac 不支持本机版面解析，其余功能尚未验证）和 Windows（已在 Windows 11 上验证 PDF、PNG 图片、音频时长、用修复后的地址校验取到网页正文及云端模式接口与系统时区；转写、文字识别和版面解析使用云端引擎，仅 macOS 功能与还没在 Windows 上验过的项见 [README 的已知限制](../README.md#已知限制)）。本次发布的 MCP 独立安装包仅提供 macOS Apple 芯片版；Intel Mac 的本机版面解析不可用，其余功能未验证；Windows 使用 DeepSeek Harness 插件入口。
- DSH App 版本需满足 `>=0.2.2-rc.2 <0.3.0-0`。
- 插件使用 App 自带的运行时，无需单独安装 Node.js。
- 先从 [GitHub Releases](https://github.com/Miint-Sunny/dsh-media-look/releases) 下载与本指南对应的 `.tgz` 文件。当前尚未发布到 npm；包发布后才可按包名安装。

## 在插件页安装

1. 打开 DSH「插件」页。
2. 添加 `.tgz` 的绝对路径，例如 `/Users/alice/Downloads/miint-sunny-dsh-media-look-0.3.0.tgz`。这是虚构路径，请换成下载文件的实际路径。
3. 等待安装结束，按 App 提示重新加载。
4. 打开插件详情，确认 `media-look` 行显示「运行中」。

发布到 npm 后，第 2 步改为填写 `@miint-sunny/dsh-media-look`。无需连接另一个 MCP 服务器。

## 用命令行安装

也可以使用 App 自带的 `dsh`。下面的 `desktop` 是目标 profile 名称；使用其他 profile 时替换它。路径示例中的用户名是虚构的。

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add \
  "/Users/alice/Downloads/miint-sunny-dsh-media-look-0.3.0.tgz"
```

发布到 npm 后，可将文件路径替换为 `@miint-sunny/dsh-media-look`。安装后返回「插件」页确认运行状态。

## 首次设置

在「插件」页打开 media look 配置，按需要设置运行位置、每日上限、网页访问和允许读取的目录。默认数据目录为 `~/.media-look/`，可用 `MEDIA_LOOK_HOME` 修改。DSH 入口默认从「设置 → 模型」读取对应提供方的 API 密钥；也可以在配置页「API 密钥」一组把「密钥来源」改成「密钥文件」，和 Claude Code、Codex 中的 media look 共用 `~/.media-look/private/keys.env`。

图片、文本、PDF 文字层和文件夹读取不需要额外模型。音视频处理需要 ffmpeg 和 ffprobe；下载视频网站内容需要 yt-dlp。本机语音转写、文字识别和版面解析的安装量与步骤见 [README 的本机模型安装](../README.md#本机模型安装)。这些下载属于可选功能，不是安装插件本身的前提。

在 macOS 上，屏幕和窗口需要在「系统设置 → 隐私与安全性 → 屏幕与系统录音」中允许 DeepSeek Harness，仅在需要该功能时授予权限；iWork 导出可能需要对应应用的自动化权限。

## 更新和卸载

- 按 npm 包名安装：发布后可在「插件」页使用更新按钮。
- 按本地 `.tgz` 安装：在「插件」页卸载旧包，再添加新 `.tgz` 的绝对路径。本地包不提供更新按钮。
- 卸载：在「插件」页卸载 `@miint-sunny/dsh-media-look`。数据目录不会自动删除；需要保留设置、模型或缓存，或仍使用 MCP 入口时，请保留 `~/.media-look/`。

不要同时添加同一插件的多份包。两个入口使用同一数据目录时，应使用同一版本源码。

## 排查安装问题

先核对 DSH 版本和 `.tgz` 的绝对路径，再查看插件详情中未运行的行和错误。请直接联系提供插件的人；公开仓库开放后，也可在 [GitHub Issues](https://github.com/Miint-Sunny/dsh-media-look/issues) 报告。

请附 DSH App 版本、插件名和版本、系统版本与架构（macOS 版本与芯片，或 Windows 版本）、操作步骤、实际结果、期望结果、未运行的行和错误原文。截图可以代替抄写错误。请勿附 API 密钥、令牌、Cookie 或私人聊天。

## 许可

本插件使用 [MIT 许可](../LICENSE)，第三方署名见 [NOTICE](../NOTICE)。
