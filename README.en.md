# media look

[简体中文](README.md) | English

Lets a model watch videos, listen to recordings and read PDFs and photos, **and say which second, page or spot the answer came from**. For DeepSeek Harness, Claude Code and Codex.

![Asking about a video in DeepSeek Harness: the tool pulls frames, transcribes the audio, and the model answers with a time](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/demo.en.gif)

## Install

**DeepSeek Harness**: open **Plugins → Add plugin**, enter `dsh-media-look`, click **Install**, then **Enable now**.

**Claude Code and Codex** (Mac, Node.js 22.19 or later):

```sh
npm install -g media-look-mcp
claude mcp add media-look -s user -- media-look-mcp   # Claude Code
codex mcp add media-look -- media-look-mcp            # Codex
```

Images, PDFs, Office documents, web pages and folders work right away. Audio and video require FFmpeg. Local transcription also requires speech and its model, about 1.1 GB:

```sh
brew install ffmpeg speech
# downloads the transcription model
speech transcribe /System/Library/Sounds/Glass.aiff --engine moss --backend mlx
```

Local text recognition for scans and photos requires an additional download of about 2.8 GB ([local OCR and layout analysis](#local-ocr-and-layout-analysis)). Cloud engines do not require the corresponding local models. You can also skip these until you need them: when something is missing, the tool gives the model the exact command to run, and the model asks you first.

**Does it upload anything?** In Auto mode, media look may send audio or page images to Google (Gemini) for paid processing when online and running on battery, or when local processing fails or takes too long. With keys from the DeepSeek Harness Models page, it asks before the first upload to each recipient. A dedicated key file requires no prompt. To disable cloud processing, online page loads, archive lookups and video downloads, turn on **Local-only processing**. You can still read cached page text until it expires. Tool results, including images and text, still go to your session model.

**Updating**  If you use the DSH plugin and the MCP server, update both to the same version. If you use only one, update just that one. Restart any sessions still running after the update. Version 0.4.0 can overwrite the “Not transcribed” markers in exported transcripts and subtitles. If you used both versions, reopen the recording or video with the new version and check the exported files.

In DeepSeek Harness, install only the plugin. Do not also connect the MCP server, or the same tools appear twice. For updates, uninstalling and troubleshooting, see the [installation guide](https://github.com/Miint-Sunny/dsh-media-look/blob/main/docs/installation.en.md).

The settings page and cards in DeepSeek Harness are in English and Chinese. The messages the tools return to the model are in Chinese for now.

## What it does

### Video: sees the picture, hears the narration

It pulls key frames, stamps each one with its time, and turns the audio into timed text. An answer that exists only in the narration is still found.

![Asking which temperature to use for light roasts; the answer comes from the narration at 0:12](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/video.en.webp)

### PDF: open the page, then zoom in

Start with the outline and thumbnails, open one page, then zoom into a small area. Small print, footnotes and charts stay readable.

![Asking why September revenue is lower; the answer is in a footnote on page 3](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/pdf.en.webp)

### Photos and scans: find that line of text

Search for a word, get its position in the image, then zoom in there to check.

![Finding the Wi-Fi password in a photo of a receipt](https://raw.githubusercontent.com/Miint-Sunny/dsh-media-look/main/docs/media/photo.en.webp)

It also reads web pages, Word, slides, spreadsheets, e-books, folders, ZIP archives, and the screen and windows on a Mac. The full list is under [Supported inputs](#supported-inputs).

The video, report and receipt were made for this demo. The images, transcripts and positions are what the tools actually returned; the questions and answers are examples written from those results.

## Requirements

- **DeepSeek Harness**: `>=0.3.0-rc.1 <0.5.0-0` (see `engines.dsh` in `package.json`; versions outside this range do not load the plugin). Verified on 0.3.0-rc.5 and 0.4.0-rc.1. The plugin uses the App's runtime.
- **MCP entry**: Mac only.
- **System**: verified on Apple silicon Macs. The bundled installer supports Apple silicon Macs only; Intel Macs cannot install the local text recognition or layout analysis components, so use cloud engines; other features are unverified. On Windows, use the DeepSeek Harness plugin; transcription and text recognition go to the cloud. What has and has not been verified is under [Known limitations](#known-limitations).
- **Web pages**: fetched directly. Browser rendering uses a local Chrome or Edge installation.
- **Audio and video**: need ffmpeg and ffprobe; links from video sites need yt-dlp. Programs are looked up in `/opt/homebrew/bin/` on macOS and on PATH on Windows; you can set absolute paths.
- **Office documents**: text in DOCX, PPTX and XLSX is read directly. Rendered pages of Word and slide files, older Office formats, and PDF page images on Windows need the LibreOffice Kit bundled with the DeepSeek Harness App (`doc.office.kit`). iWork documents are macOS only and need Pages, Keynote or Numbers.
- **Cloud features**: optional, and need the provider's API key. See [Cloud and keys](#cloud-and-keys).

## Supported inputs

| Type | What the model gets | Position format |
| --- | --- | --- |
| Images: png, jpg, webp, gif, heic, avif, svg, tiff, bmp | A resized image on a white background; long screenshots split into segments; animated images give the first frame only | `@x,y,w,h` |
| Video: a local file (mp4, mov, mkv, webm, m4s and more), or a link from an allowed site (downloaded first) | A keyframe grid (each frame stamped with its time) and dialogue excerpts | `1:20`, `1:20-1:45`, optionally plus `@x,y,w,h` |
| Audio (mp3, m4a, wav, flac, opus and more) | A timed transcript | Same |
| Web pages and articles | Body text split by heading, a table of contents and an image list; a screenshot when needed | `sec2.1`, `img3`, `@x,y,w,h` |
| Web images | Downloaded and viewed as images | `@x,y,w,h` |
| Screen and windows (macOS only) | A screenshot of the main display, a chosen display or one window | `@x,y,w,h` |
| Folders | A listing with the type and overview of each item; subfolders show only name and item count | `item3` |
| ZIP archives | An entry listing; zooming into one entry extracts it to a private temporary folder | `item3` |
| Text-layer and scanned PDF | Text layer, page count and outline; body text or page images by page | `p3`, `p3-5`, `p3@0,0,1,0.3` |
| Word (DOCX, DOC, ODT, RTF, Pages) | Body by heading and images in the text; laid-out pages | `sec2.1`, `img1`, `p2` |
| Slides (PPTX, PPT, ODP, Keynote) | Title, body, speaker notes and single-slide images | `s5`, `s5@0,0,1,0.5` |
| Spreadsheets (XLSX, XLS, ODS, CSV, TSV, Numbers) | Per-sheet preview; search returns cells | `Sheet1!B3`, `Sheet1!A1:F20` |
| EPUB | Contents, chapters and illustrations | `sec2`, `img1` |
| Subtitles (SRT, VTT, ASS) | Subtitle text and time ranges | `1:20-1:45` |
| Text (TXT, Markdown, LOG, JSON) | Body by heading or segment; older encodings such as GBK are detected | `sec1`, `sec2.1` |

The four numbers in `@x,y,w,h` are relative coordinates from 0 to 1, with the origin at the top-left of the image or page. A section longer than 3,000 characters (`doc.textChunkChars`) is split into continuations `secN#2`, `secN#3`. Encrypted PDFs and zip files report that a password is required. `.tar`, `.7z` and `.rar` are not supported. A file whose extension fits none of these kinds is first checked with ffprobe for audio or video, and is treated as an image otherwise.

Video download is limited to the sites in `download.allowedHosts`; the default is Bilibili (bilibili.com, b23.tv). When only the dialogue matters, `look_fetch` with `focus: 'audio'` downloads the audio alone under its own duration limit (`download.maxAudioMinutes`, 600 minutes by default; video uses `download.maxDurationMinutes`, 120 minutes), and a later `look` on the same link transcribes that audio. In DSH, when the current model does not accept images, `look` also downloads only the audio, or a low-resolution version if the video has no separate audio. The MCP server cannot determine whether the model accepts images. When no reusable download is available, `look` downloads the video. For audio only, first call `look_fetch` with `focus: 'audio'`. Downloaded videos, screenshots and extracted ZIP entries are kept for 24 hours. Frames, transcripts, web text and web screenshots are cached for 14 days, with a 2 GB total limit. Media and documents on another volume, such as an external drive, are copied to this computer first. Copies of 2 MB or more are deleted 10 minutes after their last use (`cache.sourceCopyMinutes`, 0 deletes them right after each use; on Windows they are always deleted right after use). These copies do not count toward the cache limit: copies not in use take up to another 4 GB in total (`maxInputGB`).

## The four tools

| Tool | What it does |
| --- | --- |
| `look` | Shows the listing, body text and a preview. `about` names what to look for; `dryRun` only probes size, duration and estimated cost |
| `look_zoom` | Shows a page, slide, spreadsheet range, in-text image, web section or time range by position |
| `look_find` | Searches a document, web page, image or audio/video by keyword and returns pages, regions, cells, sections or times; scanned pages and images get text recognition |
| `look_fetch` | Exports a local document to Markdown, exports a web page as text plus screenshot, or downloads a video or a direct file link. A direct link needs `saveTo`; a given save path never overwrites an existing file |

Each result contains the type and basic information, the extracted text, images, next calls you can copy, and the elapsed time. For long tasks such as long-video transcription or downloads, the MCP server waits for `mcp.waitSeconds` (40 seconds by default). If the task is still running, it returns "running in the background"; call again with the same arguments to get the result. The DSH entry waits until just before the tool times out (`timeoutSeconds`, 1800 seconds by default); a task still unfinished then also returns "running in the background".

When a transcript exceeds `look.budget.textChars` (6,000 characters by default) and a continuation point is available, the result says up to which time it was returned, and the first next step continues reading from there. Each call keeps the original end time. If a single sentence is too long to provide a continuation point, check the transcript file for the full sentence.

When the primary engine labels speakers (MOSS, MOSS Pro, Gemini), adjacent chunks overlap by 60 seconds by default (`audio.speakerOverlapSeconds`; 0 turns this off). The shortest chunk limit among the primary and fallback engines applies. Overlap is disabled if twice the overlap duration is at least that limit. Speaker numbers are unified as S1, S2… from the sentences both chunks transcribed. A speaker who says nothing in an overlap may get a new number in the next chunk; the result says so. When every chunk has at most two speakers (a two-person conversation) and only one of them matches across a boundary, the other is taken to be the same speaker by elimination, and the result says this was inferred; a third speaker in any chunk turns this off. When a download exceeds the duration or size limit, the error gives the video's duration or estimated size, the limit and its setting (`download.maxDurationMinutes`, `download.maxFileMB`).

When you switch engines in `look_zoom`, media look transcribes only the parts that need another pass within the requested range. If either boundary falls inside a sentence, the result flags two versions and shows the new one. As long as the recording and settings stay the same, the suggested `look_zoom` call continues that version without transcribing or uploading the audio again. If you replace the recording, view the new file again instead of reusing an earlier call, which counts as a new request and can upload the new audio. The transcript file, subtitles and subsequent searches keep the original.

If transcription is incomplete, `look`, `look_zoom` and `look_find` list the missing times, the cause and what to do next. Searches cover only the available material. If there is no dialogue to search, the result explains why.

For a timestamp such as `1:20`, `look_find` uses the media duration to locate the time range without transcribing or uploading audio. Follow the `look_zoom` step to review dialogue and frames. Keyword searches can transcribe missing audio according to your settings. Cloud engines upload audio and incur charges.

Audio and video searches report the total number of matches and list up to four time ranges by default (`locate.maxWindows`). If there are more matches, the next step gives a time range to review them.

An incomplete `transcript.md` starts with a notice. Both the transcript and `transcript.srt` mark missing passages at their original times and explain why they are missing. Check the “Not transcribed” markers before treating a transcript as complete. Keep the notice and timestamps in both verbatim and edited transcripts until the gaps are filled. Silence does not count as a gap.

Both entries carry a usage guide for the model (`lib/look/guide.js`): the DSH entry registers it as the skill `media-look`, which the model reads when needed; the MCP entry sends it to the client as server instructions on connect. It covers looking first and then following the next steps, handing video-site links to media look for download, handling limits as the error says, reading long transcripts range by range, choosing a transcription engine, and how speaker numbers are unified and where they may not be.

## Screen and windows

`look(target="screen")` captures the main display and `screen:2` the second one. `look(target="window")` lists visible windows and `window:3` captures the third. It uses the system `screencapture` (macOS only). The session model receives the screenshot, which stays in the cache for 24 hours by default. On that cached path, `look_find` searches text locally. Recognition of the whole image or a region also stays local, even in Cloud first mode. Uploading the screenshot or region for paid analysis requires an explicit `assist="cloud"` and permission to upload. Recognized text is cached for `cache.ttlDays` (14 days by default).

macOS Screen Recording permission is required. In System Settings → Privacy & Security → Screen & System Audio Recording, enable it for the app that runs media look (DeepSeek Harness for the DSH entry; for the MCP entry, the app that starts the MCP client, such as Terminal), then reopen that app. The setting "Allow viewing the screen and windows" (`look.screen.enabled`) is on by default.

## Documents and assisted recognition

The model can read page images and existing text directly. Recognition is available for text searches, formulas, tables and figures; pass the `assist` argument to request text recognition or layout analysis. If the model does not accept images, layout analysis runs automatically for images and for individual pages without usable text or with possible formulas:

- `assist="ocr"`: extracts text. The local PaddleOCR returns text per line with line boxes. `look_find` does this automatically for scanned pages.
- `assist="layout"`: parses formulas, tables and figures with positions. Local layout engines are tried in the order of `ocr.layout.engines`: PaddleOCR-VL-1.8 first by default, then LightOnOCR-3 when it is not installed or fails. If both fail, cloud fallback requires your settings and upload permission to allow it.
- `assist="cloud"`: requests cloud analysis when the local result is wrong. This parameter cannot grant upload permission.

```text
look(target="/docs/paper.pdf")
look_zoom(target="/docs/paper.pdf", at="p3")
look_zoom(target="/docs/paper.pdf", at="p3@0,0.4,1,0.35", assist="layout")
look_find(target="/docs/paper.pdf", query="deadline")
```

When the session model does not accept image input, viewing a single page runs layout analysis automatically. One active search recognises at most 50 more pages (`ocr.maxPagesPerCall`); if pages remain, the suggested follow-up call keeps the language you specified. The bundled installer supports Apple silicon Macs only; Intel Macs cannot install the local text recognition or layout analysis components, so use cloud engines. Windows uses cloud engines. Pages, Keynote and Numbers are macOS only and are exported through the matching app; the first use may ask for permission in System Settings → Privacy & Security → Automation.

## Installing the local models

PDF text layers, web pages, images and folders need no extra models. Both groups of local models below are installed separately and optional; the bundled installer supports Apple silicon Macs only; Intel Macs cannot install the local text recognition or layout analysis components, so use cloud engines; on Windows, transcription, text recognition and layout analysis use the cloud only and need no local model installation.

### Local speech transcription (speech)

| Item | Source | Size |
| --- | --- | --- |
| speech 0.0.29 | Homebrew | about 82 MB |
| MOSS INT5 (Chinese, English and others; the default engine) | `speech transcribe /System/Library/Sounds/Glass.aiff --engine moss --backend mlx`, saved to `~/Library/Caches/qwen3-speech/models/` | about 1.05 GB |
| Parakeet v3 CoreML INT8 (European languages, optional) | `speech transcribe /System/Library/Sounds/Glass.aiff --engine parakeet`, saved to the same folder; model `aufklarer/Parakeet-TDT-v3-CoreML-INT8-30s` | about 641 MB |

Run `brew install speech ffmpeg` first, then the commands in the table to download the models. media look runs speech with the network blocked, so it never downloads anything itself; the commands transcribe a sound that ships with macOS, and speech downloads the model first if it is missing. The default program is `/opt/homebrew/bin/speech`; if yours is elsewhere, change `asr.moss.command` and `asr.parakeet.command`. Downloading from video sites also needs `brew install yt-dlp`. Without speech, videos can still get frames; transcription of video and audio is only available through cloud engines.

### Local OCR and layout analysis

Needs macOS arm64, Homebrew Python 3.13 (`/opt/homebrew/bin/python3.13`) and uv (`/opt/homebrew/bin/uv`), available with `brew install python@3.13 uv`.

With Claude Code or Codex:

```sh
# checks the list and remote file info only; downloads nothing
media-look-mcp install-ocr
# download after you have reviewed the list below; add --with-lighton at the end for LightOnOCR-3
media-look-mcp install-ocr --install
```

With DeepSeek Harness, the install script is in the plugin directory and runs on the App's bundled runtime, so no separate Node is needed:

```sh
cd ~/.dsh/profiles/desktop/node_modules/dsh-media-look
# checks the list and remote file info only; downloads nothing
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/install-ocr.mjs --preflight
# download after you have reviewed the list below; add --with-lighton at the end for LightOnOCR-3
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/install-ocr.mjs --install
```

If you need a proxy, put `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=<your proxy address>` before the command.

The install directory is `~/.media-look/ocr/` by default; `--root <directory>` installs somewhere else. `--install` installs every row below except the last one, about 2.78 GB; `--with-lighton` adds LightOnOCR-3-0.8B, about 4.51 GB in total:

| Item | Source | Size |
| --- | --- | --- |
| Line-recognition environment `venv/`: PaddleOCR 3.7.0, ONNX Runtime 1.31.1 and dependencies, 67 wheels | PyPI | about 141 MB |
| PP-OCRv6 small detection and recognition models | Hugging Face, `PaddlePaddle/PP-OCRv6_small_det_onnx`, `PP-OCRv6_small_rec_onnx` | about 32 MB |
| Korean detection and recognition models | Hugging Face, `PaddlePaddle/PP-OCRv5_mobile_det_onnx`, `korean_PP-OCRv5_mobile_rec_onnx` | about 18 MB |
| Layout environment `vlm-venv/`: mlx-vlm 0.7.11 and dependencies, 73 wheels; shared by the PaddleOCR-VL block-recognition server and LightOnOCR-3 | PyPI | about 253 MB |
| PaddleOCR-VL environment `paddle-vl/venv/`: PaddlePaddle 3.2.1, `paddleocr[doc-parser]` 3.7.0 (with PaddleX 3.7.2) and dependencies, 100 wheels | PyPI | about 271 MB |
| PaddleOCR-VL-1.8 and PP-DocLayoutV3 (layout analysis) | Hugging Face, `PaddlePaddle/PaddleOCR-VL-1.8`, `PaddlePaddle/PP-DocLayoutV3` | about 2.06 GB |
| LightOnOCR-3-0.8B (layout analysis; only with `--with-lighton`) | Hugging Face, `lightonai/LightOnOCR-3-0.8B` | about 1.74 GB |

Versions and checksums of every file are pinned in `scripts/ocr-install-lock.json` (SHA-256; some small model files use a Git blob SHA-1). The install stops on a mismatch, or when a group downloads more than 120% of the preset value. The install record is kept per group in `manifest.json` in the install directory; a record left by an earlier version is converted to the per-group format as is, without downloading again. A group whose files are already in the install directory but not recorded (for example a `paddle-vl/` you downloaded yourself) is checked against the list first: the size and checksum of every model file, and the version of every package in its environment. It is recorded only if everything matches, with nothing downloaded; on any mismatch the install stops and leaves that group's files unchanged. Newly installed or recorded groups are checked once; when the checks are updated, running `--install` again rechecks the installed groups without downloading them again. Nothing is fetched at run time. Processing time depends on the device and page content.

The layout model changed from PaddleOCR-VL-1.6 to PaddleOCR-VL-1.8; the environment and PP-DocLayoutV3 are unchanged. In local tests 1.8 reads English formulas more accurately, makes slightly more character errors on Chinese pages without formulas and takes about 6% longer per page, with the same memory use. If 1.6 is already installed (recorded by the previous version of the list, or not recorded with `paddle-vl/models/PaddleOCR-VL-1.6` in the directory), running `--install` again only replaces the model: the environment and PP-DocLayoutV3 are checked against the list and not downloaded again, only the 7 files of PaddleOCR-VL-1.8 are downloaded (about 1.93 GB), and the group is checked once more. The `PaddleOCR-VL-1.6` directory stays where it is; you can delete it if your configuration does not point to it. The PaddleOCR-VL-1.8 repository has no license text file (the model card states Apache-2.0), so its model directory has no `LICENSE`.

The interpreter and model paths default to `ocr/` in the data directory (the PaddleOCR-VL model directory is `ocr/paddle-vl/models/PaddleOCR-VL-1.8`) and can be changed with `ocr.local.python`, `ocr.local.modelsDir`, `ocr.layout.lighton.python`, `ocr.layout.lighton.modelsDir`, and `python`, `serverPython`, `modelDir` and `layoutModelDir` under `ocr.layout.paddle-vl`. A `modelDir` that points to a `PaddleOCR-VL-1.6` directory keeps using 1.6, and the settings page shows under Local engines how to switch to 1.8. If the install directory is not `ocr/` in the data directory, point them there. Older configs that put `python` and `modelsDir` directly under `ocr.layout` are still read. With `MEDIA_LOOK_HOME` set, a new install can use `--root "$MEDIA_LOOK_HOME/ocr"` to go into the data directory, with no path changes needed. If an earlier version of the install script put it in `~/.media-look/ocr/`, run `--install` again without `--root`: the installed groups stay where they are and are not downloaded again, and these paths keep pointing there.

## Settings

DSH entry: Plugins → media look, with three tabs: "Local and cloud" ("Cloud" on Windows), "Budget" and "Web". Settings are stored in `config.json` in the data directory and shared by both entries. Every field is validated before saving, and if one fails nothing is written. The previous file is kept as `config.json.prev`, and you can restore it on this page if the config is damaged. If either file changes while the page is open, reload the page before restoring. The DSH entry reloads with the new settings when no call or background task is running; the MCP entry reads them at its next start.

The data directory is `~/.media-look` by default; the environment variable `MEDIA_LOOK_HOME` changes it. It holds `config.json`, `cache/` (cache and usage records), `downloads/` (downloaded audio and video), `private/` (cookie copies and the key file; never read as media), `sources.jsonl` (list of downloaded video sources), `ocr/` (local OCR) and `web-social/` (stop records and rate counts of Weibo and Xiaohongshu reading).

| Setting | Default | Notes |
| --- | --- | --- |
| Run location (`router.runLocation`, `ocr.runLocation`, `ocr.layout.runLocation`) for transcription, text recognition and layout analysis | Auto | "Local only" never sends cloud requests. "Cloud first" prefers the cloud when online and falls back to local without a key or over the daily limit; when offline, it uses available local engines on external power and pauses new transcription, text recognition and layout analysis on battery. On Windows, transcription, text recognition and layout analysis use cloud engines |
| Local processing only (`offlineOnly`) | Off | Overrides run locations. Disables cloud transcription, cloud text recognition and layout analysis, online page loads, archive lookups and video downloads. You can still read cached page text until it expires. On Windows, turning this on disables cloud transcription and text recognition, LibreOffice conversion and PDF page images; PDF text reading is verified, and modern Office formats (DOCX, XLSX, PPTX) have a direct text-reading path (untested on Windows) |
| Key source (`dsh.keySource`) | DSH Models page | DSH entry only: `models` uses the API keys and base URLs on the DSH Models page; `file` uses the key file shared with media look in Claude Code and Codex; see Cloud and keys below |
| Preferred layout engine (`ocr.layout.engines`) | PaddleOCR-VL-1.8 | Shown only when both local layout engines are installed; the chosen engine is tried first, and the other one is used when it is not installed or fails. With one engine listed in the config file, only that one is used |
| Layout engine idle release (`ocr.layout.idleSeconds`) | 300 seconds | A local layout engine exits after being idle this long and frees its memory (PaddleOCR-VL uses about 5 GB while running); the note on the settings page shows this value |
| Allow viewing the screen and windows (`look.screen.enabled`) | On | macOS only; when off, `screen` and `window` return an error |
| Daily cloud cost limit (`cloud.maxCostPerDay`) | 10 CNY / day | An estimate; the provider's bill is authoritative |
| Audio and video upload limit (`cloud.maxMinutesPerDay`) | 30 minutes | Audio/video length uploaded for cloud transcription |
| Time zone (`cloud.timeZone`) | System time zone | Resets at 00:00 |
| Cloud transcription engine (`router.cloudAsr`) | Gemini | Used for cloud-first transcription and cloud fallback in Auto mode |
| Local slow-task threshold (`router.slowSeconds`) | 40 seconds | In Automatic mode, with the corresponding switch on, the cloud is tried first when the estimated local processing time exceeds this threshold. Transcription and text recognition share the threshold. Estimates use the last 5 samples per model by default. Upload permissions and daily limits still apply |
| Readable folders (`allowedRoots`, `mcp.allowedRoots`) | DSH workspace; home folder for MCP | Other places are unreadable; the restrictions below also apply to automatically allowed screenshot, download and extraction folders |
| `deniedPaths` | `[]` | Adds paths to the default list, which includes `~/.ssh` and `~/.aws`. The restrictions also apply to symbolic links. |
| `defaultDeniedPathExceptions` | `[]` | Removes exact entries from the default list. Explicit denials, private data, temporary files and active credentials stay protected. Update the entry points you use before adding this setting by hand. |
| Max folder items listed (`look.folder.maxItems`) | 200 | Beyond that the result says how many remain |
| Max pages / page image DPI / spreadsheet preview rows (`doc.maxPages`, `doc.renderDpi`, `doc.sheetPreviewRows`) | 1000 / 144 / 30 | |
| Images returned (`look.budget.lookImages`, `look.budget.zoomImages`) | 4 / 6 | Per `look` / `look_zoom` call |
| Extracted text limit (`look.budget.textChars`) | 6000 characters | Per result |
| Web request timeout / page size limit / article detection time limit (`web.timeoutSeconds`, `web.maxPageMB`, `web.extractTimeoutSeconds`) | 15 s / 10 MB / 20 s | Past the detection limit, the text of the whole page is returned and the result says so |
| Web text cache / reading-level memory (`web.cacheMinutes`, `web.siteMemoryDays`) | 60 minutes / 7 days | Stop records of Weibo and Xiaohongshu reading are also kept for `web.siteMemoryDays`, but at least 1 day; with 0 they are still kept for 1 day |
| Cookie copies (`web.cookies`, `download.cookiesFile`) | Empty | For sites that need sign-in, register a Netscape-format cookie copy; these two settings only read the copy file, not browser cookie stores |
| Browser cookies for downloads (`download.cookiesFromBrowser`) | Empty | Uses a browser's cookies when downloading videos; use either this or `download.cookiesFile`. Give one browser, or several in the order to check, for example `["ego lite", "chrome", "safari", "edge"]`: `ego lite`, `chrome`, `edge` and `safari` are read by media look (macOS only), which checks them in order before each download for a sign-in cookie of the allowed download sites (only the names and expiry times of local cookies; SESSDATA for Bilibili) and uses the first browser that has one, or no cookies when none has. Only the cookies of the allowed download sites are exported, into a private temporary file handed to yt-dlp and deleted when the download ends. `ego lite`, `chrome` and `edge` take a profile name as in `chrome:<profile name>`, otherwise the most recently used profile; the first read asks for keychain access to that browser's item (such as "Chrome Safe Storage"), and choosing "Always Allow" stops further prompts; `safari` needs Full Disk Access for the app that runs media look. Other browser names (such as `firefox`) work only on their own and are read by yt-dlp. "Cookies for video downloads" under Web on the settings page shows each browser's result and the one downloads use |
| Allow Fake IP (`web.allowFakeIpRange`) | On | Allows DNS answers in 198.18.0.0/15. When DNS returns an address in 198.18.0.0/15 alongside IPv6 addresses, only the IPv4 address is used: IPv6 fake addresses returned with it are neither checked nor connected to, so the IPv6 ranges of Clash, sing-box, Xray and other proxies (such as `2001:2::/48`, `fc00::/18` and `fdfe:dcba:9876::/64`) do not affect reading. For IPv6-only responses, Fake IP addresses in 2001:2::/48 are allowed. Private, loopback and other reserved addresses and Fake IP literals remain blocked. |
| Web archive (`web.archive.enabled`) | Off | After a 5xx response or timeout on an eligible public HTTPS URL, queries the Internet Archive for an existing snapshot, up to 20 times a day; nothing is submitted for archiving |
| Weibo and Xiaohongshu reading (`web.social.enabled`, `web.social.sites`, `web.social.maxPerMinute`) | Off / none / 6 per minute | When on, with the site chosen and a cookie copy registered for it, reads single Weibo posts and Xiaohongshu notes with your own account's cookies; `web.social.maxPerMinute` caps the reads per site per minute (1–30), and media look waits beyond it. If you use the MCP entry in Claude Code or Codex, update `media-look-mcp` before turning it on: older versions fail to start when they read these fields. See Web reading below. Risk statement: Reading Weibo and Xiaohongshu uses your own account's cookies, which is programmatic access prohibited by both platforms' terms. Any account restriction, ban or other consequence is the user's own responsibility. media look does not bypass the platforms' verification or risk controls. |

By default, only images, audio, video and PDFs are readable in hidden items directly under the home folder and in `~/Library/Application Support`, `~/Library/Containers` and `~/Library/Group Containers`. This includes their subfolders. To read other file types, explicitly list the folder in `allowedRoots` (DSH) or `mcp.allowedRoots` (MCP). Denied paths still take precedence.

**Saving files.** By default, MCP accepts `saveTo` in `~/Downloads`, `~/Documents`, `~/Desktop`, `~/Movies`, `~/Music`, `~/Pictures` and the server’s startup folder, excluding the home folder and filesystem root as startup folders. Setting `mcp.allowedRoots` replaces those defaults for both reading and saving. DSH uses the workspace and `allowedRoots`.

Both entry points check symbolic links. Names below an allowed folder cannot start with a dot. Hidden items in the home folder and `~/Library` are off limits, except for `~/Library/Mobile Documents` and `~/Library/CloudStorage`. Within the media look data folder, only downloads and media exports can qualify, and all other restrictions still apply.

Other fields (engine addresses, timeouts, concurrency) are defined in `lib/config.js`.

Dots in setting names indicate levels in a nested object. For example, to run transcription locally and set your Documents folder as the MCP allowed root, use these settings in `config.json`.

```json
{
  "router": { "runLocation": "local" },
  "mcp": { "allowedRoots": ["~/Documents"] }
}
```

If `config.json` is invalid at startup, both entry points still load. All four tools return a configuration error until you fix the file or restore the backup on the DSH settings page. The next call retries with the corrected settings. An entry point that already loaded valid settings keeps them until it reloads.

Unrecognized settings are ignored. Their names appear in the first tool result, in `media-look-mcp doctor` and on the DSH settings page. A name within one or two edits of a setting in the same group counts as a spelling error and stops processing.

Update the entry points you use before adding new fields by hand. Version 0.4.0 cannot start with unrecognized fields. Saving other settings preserves existing fields. If a backup contains newer settings, update the entry points you use before restoring the file manually.

## Cloud and keys

The cloud is optional and covers speech transcription, text recognition and layout analysis. Using it uploads audio or page images and costs money; the result states the destination and the estimated cost.

| Use | Provider | Default model |
| --- | --- | --- |
| Speech transcription | Gemini, OpenAI, MiMo, MOSS Pro | `gemini-3.5-transcribe` (Gemini). Other providers require an explicit setting or tool argument |
| Text recognition, layout analysis | Gemini (default), OpenAI (set `ocr.cloud.provider` to `openai`) | `gemini-3.1-flash-lite`, `gpt-6.1-terra` |

When using keys from the DSH Models page, media look asks before the first upload to each recipient. The prompt shows the recipient, type of content, estimated charge for this request and daily limits. **Allow** and **Local only** apply to both audio and page images. Change your choice under **API keys → Upload permission** in media look settings. The provider, protocol, host and port identify the recipient. If no interface is available, you dismiss the prompt or the wait times out, the operation stays local and no decision is saved.

The DSH **Key file** option and the MCP entry use dedicated keys. They skip this prompt and the permissions for the Models page. Both key sources respect run locations, Local-only processing and daily limits. The default limits are 30 minutes of audio and ¥10 in estimated charges per day; requests rejected before any audio is uploaded don't count. MiMo and MOSS Pro require an explicit configuration or tool argument.

- **The DSH entry** takes keys from Key source (`dsh.keySource`) in the API keys group of the settings page. With the default DSH Models page option (`models`), cloud transcription and text recognition use Gemini unless you select another provider. Both support OpenAI. For transcription you can also select MiMo (listed as Xiaomi). Each request reads the selected provider’s API key and base URL (including MiMo Token Plan routes or custom URLs) from the Models page, without reading a key file or the removed `dsh.keys` field. If a provider is not added on the Models page, it is unavailable; automatic selection tries other available engines. Select Local only or turn on Local-only processing to prevent uploads. Providers connected through OAuth sign-in (such as `openai-codex`) are not supported. MOSS Pro is not on the Models page, so the DSH entry reads it from the DSH credential store via `asr['moss-pro'].apiKeyEnv` (default `MOSS_API_KEY`), editable directly on media look's settings page.
- With Key source set to Key file (`file`), the DSH entry works exactly like the MCP entry: it reads all four providers' keys (MOSS Pro included) from the key file by the credential names in the configuration and takes base URLs and models from `config.json`, without reading the Models page. DSH, Claude Code, and Codex then share one set of keys. The settings page adds a read-only Base URL row, and keys are entered in the Key file group at the bottom; after switching, press Save and DSH reloads media look with the new settings.
- **The MCP entry** always reads `private/keys.env` in the data directory (change it with the top-level `keysFile`), one `KEY=VALUE` per line, `#` for comments, permission 600 recommended, and uses the configured base URL `baseURL`. The default provider, Gemini, uses `GEMINI_API_KEY`. Other providers use `OPENAI_API_KEY`, `MIMO_API_KEY` or `MOSS_API_KEY`. Edits take effect on the next call, and values are never written to logs or results.
- For Gemini, use a paid-tier key with billing enabled: content uploaded on the free tier is used to improve the model.
- MiMo supports pay-as-you-go keys and Token Plan keys: following the Models page, the DSH entry uses the Xiaomi route or custom base URL selected there; with the key file (the MCP entry, and the DSH entry with Key file selected), a Token Plan key (starting with `tp-` or `ttp-`) needs `asr.mimo.baseURL` set to its cluster’s base URL (for example `https://token-plan-cn.xiaomimimo.com/v1`), and the settings page points this out.
- Transcription and text recognition share `cloud.maxCostPerDay`: transcription deducts by the selected model's per-minute rate in `asr.<engine>.models`, and text recognition deducts by the selected model's per-page estimate in `ocr.cloud.<provider>.prices` (e.g., 0.02 CNY for `gemini-3.1-flash-lite` and 0.15 CNY for `gpt-6.1-terra`). When the DSH entry follows the Models page and the selected text-recognition model is removed from the Models page or no longer accepts images, it automatically falls back to the recommended model and uses its rate; with the key file it calls the model selected in the configuration, and the settings page's model menu lists the recommended model and the models in the price table.

## Routing rules

In Auto mode the engine depends on power and network:

- On power and online: speech transcription runs locally first (MOSS for Chinese, English, Japanese and Korean; Parakeet for other European languages) and can use the cloud if the local estimate exceeds `router.slowSeconds` (40 seconds by default) or transcription fails. When you resume, media look keeps the existing text and estimates processing time for the remaining audio, including any overlap needed to match speakers. It selects an engine using the language you specify or, if you omit it, the language of the existing transcript.
- On battery and online: the cloud (Gemini) runs first by default, with local as the fallback. With `router.batteryCloudFirst` off, Automatic transcription uses only the local engine; explicit requests for a cloud engine can still upload audio. With `ocr.batteryCloudFirst` off, automatic text recognition uses only the local engine and automatic layout analysis tries the local engine first; explicit requests for cloud layout analysis can still upload page images.
- On power, turning off `router.pluggedCloudWhenSlow` disables automatic audio uploads. Turning off `ocr.pluggedCloudWhenSlow` keeps text recognition and layout analysis local in Auto mode. An explicit `assist="cloud"` can still request cloud layout analysis.
- On power and offline: local only.
- On battery and offline, transcription pauses. You can still view frames, read existing dialogue by time or search the available transcript.

With Cloud first, the cloud runs first when online; when offline, available local engines are used on external power, and new transcription, text recognition and layout analysis pause on battery.

On macOS on battery, frame extraction and silence detection run ffmpeg at utility QoS by default, which saves energy and is slower. DSH and MCP still pass text and images to the session model if it supports those inputs. Local-only processing restricts the network requests media look makes itself. Windows has no local speech transcription, text-recognition or layout-analysis engines, so those use cloud engines; Cloud-only mode and system time zone were verified through the config interface, while the Windows desktop settings page is not yet verified.

## Web reading

Tried in order: direct request → registered cookie copy → local headless Chrome (or Edge) → Chrome (or Edge) with the cookie copy. Each step checks whether body text was obtained, and the result lists each failure reason, the level finally used and the fetch time. Verification pages are not bypassed and CAPTCHAs are not solved; once a paywall is detected, the headless browser without cookies is skipped; read methods with a registered cookie copy are still tried. When everything fails, the result suggests saving the page as PDF, taking a screenshot, or registering a cookie copy. Single Weibo posts and Xiaohongshu notes have their own reading method, off by default; see Weibo and Xiaohongshu below. On Windows, fetching the IANA example page body text with the fixed address guard was verified, along with finding and launching Chrome automatically and launching Edge with an explicit path; calling media look from the desktop app to read web pages and full-page web screenshots are not yet verified on Windows.

Web requests use HTTP(S) on ports 80 and 443 by default. The address guard refuses local, private and reserved addresses, with the Fake IP exception controlled by `web.allowFakeIpRange`. The headless browser uses a blank temporary profile, removes it afterwards and refuses page-triggered downloads.

`look` does not return web images by default. When the text exceeds the budget it returns an excerpt with section positions; continue with `look_zoom(at='sec2')`, view an in-text image with `img1`, and the top of the full-page screenshot with `@0,0,1,0.3`. With the web archive on, the result is a historical snapshot with its date and source, containing text and sections only, without images or screenshots.

### Weibo and Xiaohongshu

> Reading Weibo and Xiaohongshu uses your own account's cookies, which is programmatic access prohibited by both platforms' terms. Any account restriction, ban or other consequence is the user's own responsibility. media look does not bypass the platforms' verification or risk controls.

Off by default. To read a single Weibo post or Xiaohongshu note:

1. If you use the MCP entry in Claude Code or Codex, first update `media-look-mcp` to a version that includes this feature (see Update and uninstall in [mcp/README.en.md](mcp/README.en.md)): older versions do not recognize `web.social` and fail to start when they read it. If the data folder contains a legacy MCP server without this feature, DSH blocks saving or restoring these settings.
2. Sign in to Weibo's mobile site (m.weibo.cn) or the Xiaohongshu website in your own browser, export that site's cookies as a Netscape-format file, put it under `~/.media-look/private/` and set its permission to 600.
3. Register the file in `web.cookies` in `config.json`: `weibo.cn` for Weibo, `xiaohongshu.com` for Xiaohongshu, for example `{ "hosts": ["weibo.cn"], "file": "~/.media-look/private/weibo.cookies.txt" }`.
4. Turn on `web.social.enabled` and choose `weibo` and/or `xiaohongshu` in `web.social.sites`.

Supported links: Weibo `weibo.com/<uid>/<id>`, `weibo.com/detail/<mid>`, `m.weibo.cn/detail/<id>`, `m.weibo.cn/status/<id>` and `m.weibo.cn/<uid>/<id>`; Xiaohongshu `xiaohongshu.com/explore/<id>`, `xiaohongshu.com/discovery/item/<id>`, `xiaohongshu.com/user/profile/<uid>/<id>` and `xhslink.com` short links. For Xiaohongshu, use the full shared link: links without the `xsec_token` parameter may be refused. media look opens Weibo's mobile page or the Xiaohongshu note page in the local headless Chrome with the cookie copy, takes the text, images, author and publish time (plus the title on Xiaohongshu), and checks that it got the post that was asked for; it takes no page screenshot.

- While opening the page, every redirect of the page itself and of the frames (iframes) in it is checked before it is sent: if the page itself heads to a sign-in, visitor, verification or risk-control page, or leaves the site (Weibo also allows a few Sina single sign-on relay addresses), or a frame opens a sign-in, visitor or verification page, reading stops at that step, so that page is not loaded and its scripts do not run. New windows the page opens are blocked by Chrome's pop-up blocker; a new window that still opens is closed at once, though its first request may already have been sent. If the Xiaohongshu page data says the session is not signed in (content behind a sign-in wall is not read), or if the content is deleted, unrecognized or not the requested post, reading also stops with the reason, and no other reading method is tried. If loading times out, media look checks the content already loaded. If it can verify the requested post or note, it returns the available content with a warning. Otherwise, reading stops and the recording rules below apply.
- Stop records are kept in `web-social/` in the data directory and shared by the DSH and MCP entries: sign-in, verification and risk-control stops per site; deleted, unrecognized, timed-out and off-site content per link (both the mid and bid forms of a Weibo post); for `web.siteMemoryDays` (7 days by default, at least 1). A per-site stop applies to every address on that site, and no request is sent meanwhile. Only a sign-in stop is lifted by replacing the cookie copy file; verification and risk-control stops run their full period. A timeout with no response at all from the site is not recorded. For Xiaohongshu links without `xsec_token`, or with an empty one, sign-in and per-link results are not recorded; the result only suggests the full shared link. To clear the stop records early, delete the `web-social/` folder in the data directory, then restart DSH and the Claude Code or Codex that uses the MCP entry: a running entry keeps its own copy in memory.
- At most `web.social.maxPerMinute` reads per site per minute (6 by default, up to 30); beyond that media look waits. Only one read per site runs at a time, and the DSH and MCP entries share the count. If the count cannot be read, media look treats this minute as used up and waits a full minute.
- Whether Xiaohongshu can be read depends on its risk controls; reading may fail. Without cookies, Xiaohongshu page data always says the session is not signed in, and media look does not read content behind a sign-in wall, so with the switch off Xiaohongshu reading almost always stops; to read Xiaohongshu, turn the switch on and register your own cookie copy.
- Only single posts are read; timelines, search and batch reading are not supported. With the switch off, the site not chosen, or no cookie copy registered, these two sites go through the reading methods above as usual but without the cookie copy, and stop by the same rules: once any reading method meets a sign-in, visitor, verification or deleted page (including one the site signals with a status code such as 401, 403 or 429), or Xiaohongshu page data that says the session is not signed in, no further method is tried, and a failure states why and carries the risk statement. With the switch on and the site chosen, a verification page met without cookies is also recorded for the site.
- For the dedicated Weibo and Xiaohongshu readers, the first result or error in each session includes the risk statement. The MCP server tracks this once per process.

## Known limitations

- Windows support (DSH plugin entry): the results below were obtained with an earlier release on Windows 11 and DSH 0.2.2-rc.5. The current release requires DSH `>=0.3.0-rc.1 <0.5.0-0`.
  - **Works on Windows**: PDF text layers (PDF.js; text remains readable when Local processing only is on while PDF page images stop) and page images rendered with the App's bundled LibreOffice Kit (including scanned pages, A0 pages, files over 64 MiB and encrypted/corrupted file errors); PNG images; audio duration detection; Cloud-only mode interface and system time-zone following; `transcript.md` draft-writing logic; fetching the IANA page body text with the fixed address guard; and finding/launching Chrome automatically and launching Edge with an explicit path.
  - **macOS only**: screen and window capture; local speech transcription (MOSS, Parakeet); local text recognition (PaddleOCR) and local layout analysis (PaddleOCR-VL-1.8, LightOnOCR-3); iWork documents (Pages, Keynote, Numbers); RTF (relies on macOS `textutil`); image formats requiring system `sips` conversion (such as HEIC); plugin-side browser cookie reading (`download.cookiesFromBrowser` for `ego lite`, `chrome`, `safari`, `edge` and multi-browser checks); and the MCP entry.
  - **Not yet verified on Windows**: the desktop settings page UI; calling media look from the app to read web pages and headless-browser full-page web screenshots; live cloud calls (transcription, text recognition, layout analysis and vision); actual transcription and `transcript.md` generated in the cache; Office documents (direct reading for modern Office and conversion for legacy DOC/XLS/PPT; LibreOffice conversion stops when Local processing only is on); video keyframe/grid extraction and video-site downloads; and re-checking archive unpacking with built-in Windows `tar.exe`.
- The bundled installer supports Apple silicon Macs only; Intel Macs cannot install the local text recognition or layout analysis components, so use cloud engines. Other features have not been verified on them. Screen and window capture require macOS permissions, and local models must be installed separately.
- Video download is limited to Bilibili by default; add other sites to `download.allowedHosts`. A single video is limited to 512 MB and 120 minutes; audio-only downloads are limited to 600 minutes.
- `look_find` on folders and archives searches names only, not contents.
- Remote PDF and Office files must first be saved locally with `look_fetch(target, saveTo)`.
- In DeepSeek Harness, choosing an image-capable model for a subagent requires turning on "Allow Agent to choose models for subagents" under Plugins → Subagents first; media look does not start subagents itself.

## Get help

Open a [GitHub Issue](https://github.com/Miint-Sunny/dsh-media-look/issues). Include the DSH App version, plugin name and version, OS version and architecture (macOS version and chip, or Windows version), steps, actual and expected results, and any plugin rows that are not running with their exact errors. Screenshots are welcome. Do not include API keys, tokens, cookies or private conversations.

If media look is useful to you, [a star](https://github.com/Miint-Sunny/dsh-media-look) helps others find it.

## Development

In the source repository the plugin's dependencies live in the root and the MCP entry's in `mcp/`. After cloning, install from the lockfiles, then run the tests:

```sh
npm ci --legacy-peer-deps --ignore-scripts
npm ci --prefix mcp --ignore-scripts
npm test
cd mcp && npm test
```

Keep `--legacy-peer-deps`: the DSH App provides the peer dependencies, which are not installed from npm.

Build the package published to npm from a clean clone: install the root dependencies as above, then run `npm pack`. `bundleDependencies` in `package.json` makes npm pack defuddle, linkedom, puppeteer-core and their dependencies from `node_modules` into the package, so `node_modules` must match `package-lock.json` when you pack; development dependencies stay out.

## License

This plugin is released under the [MIT license](LICENSE). The parts ported from dsh-video-lens carry the upstream license and attribution in [NOTICE](NOTICE). The third-party dependencies bundled in the plugin package keep their own licenses; NOTICE lists them as well.
