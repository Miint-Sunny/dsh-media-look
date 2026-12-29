# 更新说明 / Changelog

## 0.4.4

此版本加快关键帧宫格的生成，并完善卡片的键盘操作和读屏标注。配置和已保存的数据不变。

- **关键帧宫格**：生成更快，图片内容不变。用 640×360 的画面生成 8 张宫格，由约 199 毫秒减至约 140 毫秒。
- **键盘操作**：用键盘选中卡片中的文件名、图片缩略图和设置页的下拉菜单时，显示焦点边框。
- **“复制”按钮**：复制完成后，以状态消息向读屏软件提示“已复制”。

---

This version generates keyframe grids faster and improves keyboard and screen reader support in cards. Settings and saved data are unchanged.

- **Keyframe grids**: grids are generated faster and the images are identical. Eight grids of 640×360 frames take about 140 ms instead of about 199 ms.
- **Keyboard**: file names and image thumbnails in cards, and the menus on the settings page, show a focus outline when you reach them with the keyboard.
- **Copy button**: after copying, **Copied** is announced to screen readers as a status message.

## 0.4.3

此版本修改界面文字，并更正几处与实际情况不符的说明。功能、配置和已保存的数据不变。

- **文字**：界面、报错、配置说明和说明文档统一使用书面语。补充部分配置错误和超限提示，写明相关配置项、取值限制或处理方法。
- **查找**：`look_find` 的卡片标题由“搜索”改为“查找”，与 DSH 0.4 一致。
- **Intel Mac**：安装脚本只支持 Apple 芯片的 Mac，因此 Intel Mac 不能在本机识别文字和解析版面，请使用云端引擎。0.4.2 的说明把本机文字识别写成尚未验证。
- **电池供电的两个开关**：说明写明了关闭后的做法。运行位置为“自动”时，语音转写和文字识别只用本机，版面解析优先使用本机；调用中明确指定云端的，仍会上传。
- **卡片**：跳过转写时，卡片提示到“说明”中查看原因，不再一律写成电池供电且离线。
- **时间轴**：`timeline.md` 中的“听到”和“看到”标签改为“语音”和“画面”。时间码和字幕格式不变。

---

This version revises the wording and corrects a few descriptions that didn't match what actually happens. Features, settings and saved data are unchanged.

- **Wording**: the interface, error messages, setting descriptions and documentation use consistent terms. Several configuration and limit errors now identify the relevant setting, its allowed values or how to resolve the issue.
- **Find**: in the Chinese interface, the `look_find` card title changed from 搜索 to 查找, matching DSH 0.4. The English title remains Find.
- **Intel Macs**: the installer supports Apple silicon only, so Intel Macs can't recognize text or analyze layouts locally. Use cloud engines instead. The 0.4.2 documentation described local text recognition as unverified.
- **The two battery switches**: each one now says what happens when it is off. In Automatic mode, transcription and text recognition run only on this Mac, and layout analysis tries this Mac first. Calls that explicitly ask for the cloud still upload.
- **Cards**: when transcription is skipped, the card points to the reason under **Notes** instead of always attributing it to being offline on battery power.
- **Timeline**: in `timeline.md`, the Chinese labels 听到 and 看到 are now 语音 and 画面. Timecodes and subtitle formatting are unchanged.

## 0.4.2

更新 DeepSeek Harness 到 0.4.0 之前，请先更新 media look，否则 DSH 会跳过它。DSH 插件和 MCP 入口都在使用的，请将两者都更新到 0.4.2，并重启仍在运行的会话。

- **支持 DeepSeek Harness 0.4.0**：同一个版本也继续支持 0.3.0，可用的版本范围为 `>=0.3.0-rc.1 <0.5.0-0`。
- **长视频打开更快**：超过 30 分钟的视频第一次查看时不再检测场景切换，改为均匀取帧。需要检测时，可以调大 `frames.sceneMaxMinutes`。
- **处理期间不用排队**：视频正在转写时，按时间放大，或者用其他参数查看同一个视频，会先返回画面和已有的文字，不再等待 30 秒后报错。同一会话中参数完全相同的再次调用，仍会等待原来的任务完成。扫描件的不同页可以同时识别。
- **云端转写更快**：录音分段转写，第一段成功后，其余分段可以同时提交，默认最多同时 3 段，可用 `asr.<引擎>.concurrency` 修改。每段的长度由首选引擎和备用引擎中较短的上限决定。使用默认设置自动选择 Gemini 时，录音超过 18 分钟才会同时提交，最多 2 段；调用时指定了德语、法语等由 Parakeet 备用的语言的，每段不超过 30 秒，较短的录音也会同时提交。提供方返回请求过多时会稍后重发，最多两次；密钥被拒绝时不再提交其余分段。上传前的询问和费用上限不变。
- **读大文件时 DSH 不再停顿**：查看、放大和查找网页、Office 文档、电子书和大文本时，改在后台线程中解析，期间其他会话和界面照常响应，也可以随时取消。用 `look_fetch` 导出大文本和大表格时仍会短暂停顿，文件越大停顿越长。20 秒内识别不出正文范围的网页，会改为返回整页文字，并在结果中说明。
- **文件夹和压缩包**：文件很多的文件夹和条目很多的 ZIP 打开更快。
- **不支持图片的模型只下载音频**：在 DSH 中使用不支持图片的模型查看视频网站的链接时，优先只下载音频，不再下载不需要的画面；没有单独音频的视频，下载低清晰度版本。换成支持图片的模型后，再次查看同一链接会下载画面，音轨相同时沿用已有的转写，不再次上传。MCP 入口无法判断模型是否支持图片，只需要语音时，请调用 `look_fetch` 并设置 `focus: 'audio'`。
- **移动硬盘上的文件**：其他卷上的大文件只复制一次，副本在最后一次使用 10 分钟后删除。可以用 `cache.sourceCopyMinutes` 修改，0 表示用完即删。副本另外占用磁盘空间，不计入 2 GB 的缓存上限，空闲的副本合计最多 4 GB。Windows 上仍然每次复制，用完即删。
- **网页截图**：修复有图片一直加载不完时没有截图的问题，例如英文维基百科的条目。现在等待几秒后照常截图，并说明有几张图片没有加载完。截图最高 16,384 像素，修复超出这个高度的部分重复显示网页顶部的问题。
- **云端转写的断句**：修复连续说话、没有长停顿时，Gemini 的转写合成几分钟一大句的问题。现在遇到句末标点就断句，查找能定位到实际说话的时间，跨分段的说话人编号也能对上。已经转写过的录音不会重新上传，仍保留原来的断句。Gemini 转写的韩语、德语等语言，转写稿的句子之间不再缺少空格。
- **云端额度**：Gemini 开始上传音频之前就被拒绝（例如密钥无效）或取消的请求，不再扣除当天的额度，也不再显示已经上传。密钥被拒绝时写明在哪里更新：DSH“模型”页、media look 配置页或密钥文件。

---

Update media look before you update DeepSeek Harness to 0.4.0; otherwise DSH skips it. If you use both the DSH plugin and the MCP server, update both to 0.4.2 and restart sessions that are still running.

- **Works with DeepSeek Harness 0.4.0**: the same version still works with 0.3.0. The supported range is `>=0.3.0-rc.1 <0.5.0-0`.
- **Long videos open faster**: videos over 30 minutes no longer go through scene detection the first time you look at them. Frames are spaced evenly instead. Raise `frames.sceneMaxMinutes` if you want scene detection on longer videos.
- **No more waiting in line**: while a video is being transcribed, zooming in on a time range or looking at the video with different parameters returns the images and the text so far, instead of failing after 30 seconds. Repeating a call with exactly the same parameters in the same session still waits for the original one. Different pages of a scanned document can be recognized at the same time.
- **Faster cloud transcription**: recordings are transcribed in segments. Once the first one succeeds, the rest can be sent in parallel, up to 3 at a time by default. Change this with `asr.<engine>.concurrency`. Segments are as long as the shorter limit of the chosen engine and its fallback allows. With the default settings and Gemini chosen automatically, only recordings over 18 minutes are sent in parallel, at most 2 segments at a time. When the call specifies a language that falls back to Parakeet, such as German or French, segments are at most 30 seconds, so shorter recordings are sent in parallel too. If the provider is limiting requests, media look tries again up to twice. If the key is rejected, the remaining segments aren't sent. The upload question and spending limits work as before.
- **DSH stays responsive with large files**: when you look at, zoom into or search web pages, Office documents, e-books and large text files, they are now parsed on a background thread. Other sessions and the interface keep working, and you can cancel at any time. Exporting large text files and spreadsheets with `look_fetch` still causes a short pause, longer for larger files. If the article can't be found within 20 seconds, the text of the whole page is returned and the result says so.
- **Folders and archives**: folders with many files and ZIP archives with many entries open faster.
- **Audio only for models that can't see images**: in DSH, looking at a link to a video site with a model that can't see images downloads only the audio, not video the model can't use. If the video has no separate audio, a low-resolution version is downloaded. After you switch to a model that supports images, looking at the same link downloads the video. If the sound track is the same, the existing transcript is reused and nothing is uploaded again. The MCP server can't tell whether a model supports images; when you only need the speech, call `look_fetch` with `focus: 'audio'`.
- **Files on external drives**: a large file on another volume is copied once and the copy is deleted 10 minutes after its last use. Change this with `cache.sourceCopyMinutes`; 0 deletes it after each use. These copies take extra disk space: they don't count toward the 2 GB cache limit, and copies not in use take up to 4 GB in total. On Windows, files are still copied every time and deleted right after use.
- **Web page screenshots**: fixed missing screenshots on pages where an image never finishes loading, such as articles on English Wikipedia. media look now waits a few seconds, takes the screenshot and tells you how many images didn't load. Screenshots are at most 16,384 pixels tall; the part below that used to show the top of the page again.
- **Sentences in cloud transcripts**: fixed Gemini transcripts running together into one sentence several minutes long when someone speaks without a long pause. Text now breaks at the end of each sentence, so searches point to the right time and speaker labels line up across segments. Recordings you've already transcribed aren't uploaded again and keep their old sentence breaks. Gemini transcripts in languages such as Korean and German no longer miss the space between sentences.
- **Cloud limits**: a Gemini request that is cancelled or rejected before any audio is uploaded, for example because the key isn't valid, no longer counts toward the daily limits and is no longer reported as an upload. When a key is rejected, the message says where to update it: the DSH Models page, media look settings or the key file.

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

- **改从 npm 安装**：DeepSeek Harness 在“插件 → 添加插件”中输入 `dsh-media-look`；Claude Code、Codex 运行 `npm install -g media-look-mcp`。此前通过链接安装的 `@miint-sunny/dsh-media-look` 先卸载再装，设置和缓存不受影响。
- **支持 DeepSeek Harness 0.3.0**：需要 `>=0.3.0-rc.1 <0.4.0-0`。仍使用 0.2.x 的用户，请继续使用 media look 0.3.0。
- **缺什么就写出怎么装**：没有转写模型、FFmpeg、yt-dlp 或本机文字识别时，结果中直接给出安装命令，由模型征求同意后运行。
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
