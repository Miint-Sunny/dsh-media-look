# 更新说明 / Changelog

## 0.4.0

- **改从 npm 安装**：DeepSeek Harness 里输入 `dsh-media-look`；Claude Code、Codex 用 `npm install -g media-look-mcp`。以前用链接装的 `@miint-sunny/dsh-media-look` 先卸载再装，设置和缓存不受影响。
- **支持 DeepSeek Harness 0.3.0**：需要 `>=0.3.0-rc.1 <0.4.0-0`。还在用 0.2.x 的，请继续用 media look 0.3.0。
- **缺什么就写出怎么装**：没有转写模型、FFmpeg、yt-dlp 或本机文字识别时，结果里直接写出要运行的命令，由模型来问你。
- **MCP 命令行**：新增 `media-look-mcp install-ocr`，安装本机文字识别；`media-look-mcp doctor` 认得 npm 安装，并检查转写模型。
- **日语**：修复搜索、引擎选择和词间空格。
- **英文界面**：卡片标题里的类型、有没有声音、页数有了英文。
- **其他修复**：带空格的文件名、表格和压缩包的读取上限、每日额度跨日计算、网页跳转检查等。

---

- **Install from npm**: enter `dsh-media-look` in DeepSeek Harness, or run `npm install -g media-look-mcp` for Claude Code and Codex. If you installed `@miint-sunny/dsh-media-look` from a link, uninstall it first. Your settings and cache are kept.
- **DeepSeek Harness 0.3.0**: needs `>=0.3.0-rc.1 <0.4.0-0`. If you are still on 0.2.x, stay on media look 0.3.0.
- **Missing something? The result says how to add it**: when the transcription model, FFmpeg, yt-dlp or local text recognition is missing, the result gives the exact command to run, and the model asks you first.
- **MCP command line**: `media-look-mcp install-ocr` installs local text recognition, and `media-look-mcp doctor` recognizes npm installs and checks the transcription model.
- **Japanese**: fixes to search, engine choice and spacing between words.
- **English interface**: card titles now show the type, whether there is sound, and page counts in English.
- **Other fixes**: file names with spaces, reading limits for spreadsheets and archives, daily quota across midnight, redirect checks for web pages, and more.
