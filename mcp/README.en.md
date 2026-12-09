# media look (MCP entry)

[简体中文](README.md) | English

Lets the model in an MCP client such as Claude Code or Codex view images, audio and video, web pages, PDFs and Office documents directly, then zoom or search with the positions it returns. The MCP entry and the DeepSeek Harness plugin entry `@miint-sunny/dsh-media-look` share the same reading logic, budgets and data directory. Supported formats, position formats, local model installation and cloud settings are in the [repository README](../README.en.md).

Inside DeepSeek Harness use the plugin entry, not this MCP server, so the same tools do not appear twice.

## Install

The standalone MCP package in this release is built for macOS on Apple silicon only; on Intel Macs, local layout parsing is unavailable and other features are unverified; on Windows, use the DeepSeek Harness plugin entry (`@miint-sunny/dsh-media-look`). You need an MCP client that supports stdio and Node.js 22.19 or later. With DeepSeek Harness installed you can use the runtime bundled with the App instead of installing Node. Word, slides and spreadsheets need the LibreOffice Kit bundled with the DeepSeek Harness App.

Download `media-look-mcp-<version>-darwin-arm64.tgz` and the `.sha256` file of the same name from [GitHub Releases](https://github.com/Miint-Sunny/dsh-media-look/releases). The package carries its dependencies, so installing needs no network. Check it, unpack it and install:

```sh
shasum -a 256 -c media-look-mcp-<version>-darwin-arm64.tgz.sha256
tar -xzf media-look-mcp-<version>-darwin-arm64.tgz
node media-look-mcp/mcp/cli.js install
```

`install` puts the package in `app/<version>+<commit>/` under the data directory (by default under `~/.media-look/app/`) and points `current` at it. A new build of the same version still goes into a new directory. Without Node, replace `node` in the commands with the runtime bundled with the App, here and below:

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" media-look-mcp/mcp/cli.js install
```

Audio and video need FFmpeg (including ffprobe), and downloads from video sites also need yt-dlp. On macOS they are looked up in `/opt/homebrew/bin/` by default; set absolute paths in the settings to change that. For the list, sizes and install steps of the local OCR and speech models, see [Installing the local models](../README.en.md#installing-the-local-models). After installing, run `node ~/.media-look/app/current/mcp/cli.js doctor`. It checks the runtime, external programs, the keys file and the client registrations, and prints how to add anything missing.

From source: after getting the full source, run `npm ci --legacy-peer-deps --ignore-scripts` and `npm ci --prefix mcp --ignore-scripts` in the repository root. To build an install package yourself, run `node scripts/pack-mcp.mjs --out <directory> --bundle`; it also builds the npm package without dependencies.

## Connect a client

```sh
node ~/.media-look/app/current/mcp/cli.js setup claude
node ~/.media-look/app/current/mcp/cli.js setup codex
```

- `setup claude` registers `media-look` as a user-level Claude Code server, available in every project, with `alwaysLoad: false`: at session start the model sees only the tool names and loads the descriptions and parameters when it needs them.
- `setup codex` adds a table to `~/.codex/config.toml` with a 300-second tool timeout; media look returns "running in the background" within 40 seconds.
- Both commands register the runtime that runs `setup`, and the entry goes through `current`, so later updates need no new registration. Before changing a configuration file, they copy it to `~/.media-look/app/backups/`, keeping the latest 3 copies of each.
- When `claude` or `codex` is not on PATH, they use the command line bundled with the Claude desktop app or the ChatGPT App.
- A registration applies to sessions and threads started afterwards. An existing registration is removed and added again.

**ZCode** and other MCP clients that support stdio: set the command to `node` and the argument to the absolute path of `~/.media-look/app/current/mcp/server.js`. With the runtime bundled with the App, set the command to its path and the environment variable `ELECTRON_RUN_AS_NODE=1`.

MCP clients usually start one server process per session. At startup the server loads only the protocol, the configuration and the tool descriptions, and stays at about 85 MB while idle. The part that processes media loads on the first tool call, which takes about 0.1 seconds longer.

## Update and uninstall

To update, download the new install package, unpack it as in "Install" and run `install`. The new version goes into a new directory and `current` points at it; the previous version is kept and older ones are removed. Servers that are running keep using their directory; clients switch to the new version when they start a new session.

To turn on Weibo and Xiaohongshu reading (`web.social`), update to an install package that includes it before writing the settings: older versions do not recognize `web.social` and fail to start when they read it. While the installed MCP entry is still an older version, the DSH entry's settings page refuses to save these fields and says to update first.

To uninstall, run `claude mcp remove media-look -s user` and `codex mcp remove media-look`, then delete `~/.media-look/app/`. The rest of the data directory `~/.media-look/` is not deleted automatically; keep it while the DSH entry still uses it.

## Tools

- `look(target, about?, dryRun?, language?, engine?, assist?)`: view one item. `target` is a local path, a public web page or a link from an allowed video site; it can also be `screen`, `screen:2`, `window` or `window:3` (screen capture needs macOS Screen Recording permission, granted to the client that runs this server, such as Terminal). `about` says what to look for; `dryRun` only probes size, duration, estimated time and cost.
- `look_zoom(target, at, language?, engine?, assist?)`: view detail by position. `at` formats: page `p3`, section `sec2.1`, image `img3`, region `@x,y,w,h` (four relative coordinates from 0 to 1, origin at top-left), time `1:20-1:45`, spreadsheet `Sheet1!A1:F20`, folder or archive entry `item3`.
- `look_find(target, query, language?, engine?)`: search a document, image, web page or audio/video and return pages, boxes, sections, cells or time ranges. Folders and ZIP archives are searched by file name only.
- `look_fetch(target, saveTo?, focus?)`: export a local document to Markdown; export a web page as Markdown plus screenshot; or download a video or save a direct file link (a direct link needs `saveTo`, and existing files are not overwritten). `focus` is `auto`, `speech` (low resolution), `visual` (high resolution) or `audio` (audio only, with its own duration limit `download.maxAudioMinutes`; call `look` on the same link afterwards to transcribe it).

`engine` selects the audio/video transcription engine; when omitted it depends on power and network. Cloud engines upload audio and cost money. `assist` takes `ocr`, `layout` or `cloud`; see [Documents and assisted recognition](../README.en.md#documents-and-assisted-recognition).

A result is text plus image blocks, ending with "next steps" you can use directly. Long tasks (long-video transcription, downloads) return "running in the background" within `mcp.waitSeconds` (default 40) seconds and keep running; call again with the same arguments to get the result. Images from `look_zoom` carry `_meta` `codex/imageDetail: original` so Codex views them at original detail.

On connect the server sends a usage guide to the client as its server instructions (`instructions`); the text is the same as the DSH entry's skill `media-look` (`lib/look/guide.js`).

## Settings

The settings file is `config.json` in the data directory, `~/.media-look` by default; the environment variable `MEDIA_LOOK_HOME` changes it. Without a file the defaults apply; a wrong field or type makes startup fail with the field name. Fields are shared with the DSH entry. Commonly changed ones:

| Field | Default | Notes |
| --- | --- | --- |
| `mcp.allowedRoots` | `["~"]` | Folders that may be read |
| `deniedPaths` | `~/.ssh`, `~/.dsh/.credentials.yaml`, `~/Library/Cookies`, etc. | Never read, including symlinks pointing there; the data directory's `private/` is always included |
| `mcp.waitSeconds` | 40 | Longest wait per call; if unfinished, "running in the background" is returned first |
| `mcp.keepMinutes` | 10 | How long finished results stay in memory |
| `keysFile` | `private/keys.env` | Cloud API key file, see below |
| `offlineOnly` | `false` | When on, media look makes no cloud transcription or recognition requests; content returned by tools still goes to the MCP client |
| `cloud.maxCostPerDay` / `cloud.maxMinutesPerDay` | 10 / 30 | Daily cloud cost (CNY estimate) and upload-minute limits |
| `router.power` | `auto` | Reads the macOS system power state. Set `ac` or `battery` to override it |
| `router.cloudAsr` | `mimo` | Cloud transcription engine preferred on battery while online |
| `ocr.cloud.provider` | `gemini` | Cloud provider for text recognition and layout parsing; can be `openai` |
| `look.screen.enabled` | `true` | Allow viewing the screen and windows |
| `look.detail` | `brief` | Video grid density: `brief`, `standard`, `dense` |
| `look.budget.lookImages` / `look.budget.zoomImages` | 4 / 6 | Maximum images per call |
| `web.cookies` | `[]` | For sites that need sign-in, register Netscape-format cookie copies by host; browser cookie stores are never read |
| `download.cookiesFile` / `download.cookiesFromBrowser` | empty / empty | Cookies for video downloads, one or the other: a Netscape-format copy, or browsers (one, or several in the order to check, for example `["ego lite", "chrome", "safari", "edge"]`; these four are read by media look, macOS only, which checks them before each download, uses the first browser with a sign-in cookie and exports only the cookies of the allowed download sites; other browser names work only on their own and are read by yt-dlp) |
| `web.archive.enabled` | `false` | When on and a page fails to load, queries the Internet Archive for an existing snapshot, at most `web.archive.maxPerDay` (20) times a day |
| `web.social.enabled` / `web.social.sites` / `web.social.maxPerMinute` | `false` / `[]` / 6 | Reads single Weibo posts and Xiaohongshu notes: turn it on, choose `weibo` and/or `xiaohongshu` in `sites`, and register the site's cookie copy in `web.cookies` (`weibo.cn` for Weibo, `xiaohongshu.com` for Xiaohongshu); at most `maxPerMinute` reads per site per minute (1–30), and media look waits beyond that. Update the MCP install package before turning it on (see Update and uninstall). See [Web reading](../README.en.md#web-reading) in the repository README for how it works and its limits. Risk statement: Reading Weibo and Xiaohongshu uses your own account's cookies, which is programmatic access prohibited by both platforms' terms. Any account restriction, ban or other consequence is the user's own responsibility. media look does not bypass the platforms' verification or risk controls. The first read of either site in each server process also carries this statement in its result |

Other fields are in `lib/config.js` and in [Settings](../README.en.md#settings) of the repository README.

## Cloud keys

The MCP entry reads keys from the file named by `keysFile`, `~/.media-look/private/keys.env` by default: one `KEY=VALUE` per line, `#` for comments, permission 600 recommended. Common names: `MIMO_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `MOSS_API_KEY`. Editing, replacing or deleting the file takes effect on the next call, and values are never written to logs, results or errors. The DSH plugin entry reads this file too when Key source in the API keys group of its settings page is set to Key file, so all three share one set of keys.

Without a key file, or without the needed key, cloud engines are unavailable and report errors such as "credential not configured: MIMO_API_KEY". When the engine is chosen automatically (for example the cloud preferred on battery), transcription falls back to local and states why; when a cloud engine is named explicitly, it falls back only if `fallback` is configured.

## Known limitations

The standalone MCP package in this release is built for macOS on Apple silicon only; on Intel Macs, local layout parsing is unavailable and other features are unverified; on Windows, use the DeepSeek Harness plugin entry. Screen and window capture require macOS Screen Recording permission for the app that starts the MCP client. Local recognition requires separately installed models; cloud recognition requires keys and permission to upload. Local processing only restricts media look's own cloud requests; returned text and images still enter the MCP client's session. See the [repository README](../README.en.md#known-limitations) for other format and download limits.

## Get help

Contact the person who provided the source. Once the public repository is available, you can also open a [GitHub Issue](https://github.com/Miint-Sunny/dsh-media-look/issues). Include the client name and version, Node.js version, media look version, macOS version and chip, steps, actual and expected results, and the exact error. For DSH entry issues, also include the DSH App version and plugin rows that are not running. Do not include keys, tokens, cookies or private conversations.

## License

The MCP entry is part of this repository and is provided under the [MIT license](../LICENSE). See [NOTICE](../NOTICE) for third-party licenses and attribution.
