# 更新说明 / Changelog

## 0.4.1

建议所有用户更新。0.4.0 使用 DSH“模型”页的密钥上传音频或页面图之前没有询问；MCP 入口默认可以读取主目录中未列入禁止清单的文本和 JSON 文件，其中可能有密钥。

DSH 插件和 MCP 入口都在使用的，请将两者都更新到 0.4.1，并重启仍在运行的会话。旧版本继续运行时，会清除底稿中的“未转写”标记。

- **上传前先询问**：使用 DSH“模型”页的密钥时，第一次上传前显示内容、接收方、预计费用和每日上限，可以选择允许或只用本机。回答会保存，可以在配置页修改。从 0.4.0 更新后也会询问一次。
- **云端默认使用 Gemini**：自动选择云端转写时，由 MiMo 改为 Gemini。MiMo、MOSS Pro 和 OpenAI 仍可明确指定。
- **截图默认只在本机识别**：搜索截图、识别截图或选区时不再自动上传。需要云端识别时须明确指定。
- **读取和保存的范围缩小**：主目录的隐藏文件夹和应用数据目录中，默认只读取图片、音频、视频和 PDF。MCP 默认只能保存到六个常用文件夹和启动时所在的文件夹。`deniedPaths` 由替换默认清单改为在默认清单上追加；需要移除默认项时，使用 `defaultDeniedPathExceptions`。
- **配置有误时仍能启动**：以前配置文件中有一处错误，两个入口就都无法启动。现在结果中写明错误和修改方法，改正后再次调用即可，也可以在配置页恢复上一版。无法识别的设置会列出；疑似拼写错误，或把设置名直接写成 `"router.runLocation"` 的，会暂停处理并给出正确写法。
- **转写时保留已有文字**：修复换引擎重听一小段时，前后几十秒的文字被删除的问题。现在显示两个版本，原稿不变。继续转写时只处理缺少的部分，底稿和字幕标出未转写的时段和原因。按时间点查找时不再转写或上传音频。
- **开关按说明生效**：关闭文字识别的“本机过慢或不可用时改用云端”后，版面解析不再上传。接通电源后继续转写时，按当前的电源状态和设置重新选择引擎，不再沿用之前的云端引擎。打开“仅本地处理”后，DSH 仍会向支持图片的会话模型提供画面。
- **读取网页**：修复关闭浏览器时偶尔报错 `kill EPERM`，导致已经读完的网页没有返回结果的问题。
- **网页存档**：只有公开的 HTTPS 网页超时或服务器出错时才查询存档，不发送内网地址和含有未知参数的网址。

---

- **Updating is recommended for everyone.** 0.4.0 used keys from the DSH Models page to upload audio or page images without asking first. Its MCP server could also read text and JSON files in your home folder that were not on the deny list, and some of those may contain keys.
- **Update both entry points**: if you use the DSH plugin and the MCP server, update both to 0.4.1 and restart sessions that are still running. An older version that keeps running removes the “Not transcribed” marks from transcripts.
- **Asks before the first upload**: when it uses a key from the DSH Models page, media look shows what will be sent, who receives it, the estimated cost and the daily limit before the first upload. You choose whether to allow it or stay on this Mac. Your answer is saved and can be changed in settings. You are also asked once after updating from 0.4.0.
- **Gemini is the default cloud engine**: automatic cloud transcription now uses Gemini instead of MiMo. You can still choose MiMo, MOSS Pro or OpenAI explicitly.
- **Screenshots stay local by default**: searching or reading text in a screenshot or a selected region no longer uploads it automatically. Ask for a cloud engine explicitly if you want one.
- **Reads and saves in fewer places**: in hidden folders in your home folder and in app data folders, only images, audio, video and PDFs are read by default. MCP saves only to six common folders and the folder it was started in. `deniedPaths` now adds to the default list instead of replacing it; use `defaultDeniedPathExceptions` to remove a default entry.
- **Starts even when the settings file has a problem**: one mistake used to stop both entry points. Results now tell you what is wrong and how to fix it, and the next call works once it is fixed. You can also restore the previous version on the settings page. Settings that aren't recognized are listed. Likely typos, and keys written as `"router.runLocation"` instead of nested objects, pause processing and show the correct form.
- **Transcription keeps the text you have**: listening again to a short part with another engine could delete text up to tens of seconds around it. It now shows both versions and leaves the original unchanged. Resuming processes only what is missing, and transcripts and subtitles mark the parts that were not transcribed and why. Looking up a point in time no longer transcribes or uploads audio.
- **Switches do what they say**: with the cloud fallback for text recognition turned off, page parsing no longer uploads. When you plug in and resume a transcription, the engine for the rest is chosen again from the current power state and settings instead of staying on the cloud. With “Local-only processing” on, DSH still shows images to session models that support them.
- **Reading web pages**: fixed an occasional `kill EPERM` error while closing the browser, which discarded a page that had already been read.
- **Web archive**: the archive is only used when a public HTTPS page times out or returns a server error. Private addresses and URLs with unknown parameters are never sent.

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
