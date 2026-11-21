# media look (MCP entry)

[简体中文](README.md) | English

Lets the model in an MCP client such as Claude Code or Codex view images, audio and video, web pages, PDFs and Office documents directly, then zoom or search with the positions it returns. The MCP entry and the DeepSeek Harness plugin entry `@miint-sunny/dsh-media-look` share the same reading logic, budgets and data directory. Supported formats, position formats, local model installation and cloud settings are in the [repository README](../README.en.md).

Inside DeepSeek Harness use the plugin entry, not this MCP server, so the same tools do not appear twice.

## Install

macOS only. Windows is not supported yet. Intel Macs do not support local layout parsing, which needs Apple silicon; other features have not been verified on them. Requires Node.js 22.19 or later and an MCP client that supports stdio. This entry does not require DSH; the DSH plugin entry requires `>=0.2.2-rc.2 <0.3.0-0`. This directory is part of the `dsh-media-look` source repository and is not published as a standalone npm package. Obtain the complete source tree and install its dependencies from the repository root.

```sh
npm ci --legacy-peer-deps --ignore-scripts
npm ci --prefix mcp --ignore-scripts
```

Video and audio processing requires FFmpeg with ffprobe. Video-site downloads also require yt-dlp. macOS uses `/opt/homebrew/bin/` by default; explicit executable paths can be configured. The list, sizes and steps for the local OCR and speech models are in [Installing the local models](../README.en.md#installing-the-local-models).

## Connect a client

Replace `<repo>` below with the absolute path of this repository. Quote the full server path in shell commands if it contains spaces.

**Claude Code** (user level, available in every project):

```sh
claude mcp add media-look -- node "<repo>/mcp/server.js"
```

For one project only, put this in `.mcp.json` at the project root:

```json
{ "mcpServers": { "media-look": { "command": "node", "args": ["<repo>/mcp/server.js"] } } }
```

**Codex**: add a section to `~/.codex/config.toml`. The 300-second timeout is a safety margin; media look returns "running in the background" within 40 seconds.

```toml
[mcp_servers.media-look]
command = "node"
args = ["<repo>/mcp/server.js"]
tool_timeout_sec = 300
```

**ZCode**: in its MCP settings add a stdio server, with the command `node` and the argument `<repo>/mcp/server.js`.

Any other MCP client that supports stdio: set the command to `node` and the argument to `<repo>/mcp/server.js`.

## Update and uninstall

To update, stop the MCP server, replace the complete source tree with one release, run the dependency installation commands again, and restart the MCP client. Do not replace `mcp/` alone: it depends on the parent `lib/`. To uninstall, remove the `media-look` configuration from your MCP client, then delete the source directory. The data directory `~/.media-look/` is not removed automatically; keep it if the DSH entry still uses it.

## Tools

- `look(target, about?, dryRun?, language?, engine?, assist?)`: view one item. `target` is a local path, a public web page or a link from an allowed video site; it can also be `screen`, `screen:2`, `window` or `window:3` (screen capture needs macOS Screen Recording permission, granted to the client that runs this server, such as Terminal). `about` says what to look for; `dryRun` only probes size, duration, estimated time and cost.
- `look_zoom(target, at, language?, engine?, assist?)`: view detail by position. `at` formats: page `p3`, section `sec2.1`, image `img3`, region `@x,y,w,h` (four relative coordinates from 0 to 1, origin at top-left), time `1:20-1:45`, spreadsheet `Sheet1!A1:F20`, folder or archive entry `item3`.
- `look_find(target, query, language?, engine?)`: search a document, image, web page or audio/video and return pages, boxes, sections, cells or time ranges. Folders and ZIP archives are searched by file name only.
- `look_fetch(target, saveTo?, focus?)`: export a local document to Markdown; export a web page as Markdown plus screenshot; or download a video or save a direct file link (a direct link needs `saveTo`, and existing files are not overwritten). `focus` is `auto`, `speech` (low resolution) or `visual` (high resolution).

`engine` selects the audio/video transcription engine; when omitted it depends on power and network. Cloud engines upload audio and cost money. `assist` takes `ocr`, `layout` or `cloud`; see [Documents and assisted recognition](../README.en.md#documents-and-assisted-recognition).

A result is text plus image blocks, ending with "next steps" you can use directly. Long tasks (long-video transcription, downloads) return "running in the background" within `mcp.waitSeconds` (default 40) seconds and keep running; call again with the same arguments to get the result. Images from `look_zoom` carry `_meta` `codex/imageDetail: original` so Codex views them at original detail.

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
| `web.archive.enabled` | `false` | When on and a page fails to load, queries the Internet Archive for an existing snapshot, at most `web.archive.maxPerDay` (20) times a day |

Other fields are in `lib/config.js` and in [Settings](../README.en.md#settings) of the repository README.

## Cloud keys

The MCP entry reads keys from the file named by `keysFile`, `~/.media-look/private/keys.env` by default: one `KEY=VALUE` per line, `#` for comments, permission 600 recommended. Common names: `MIMO_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `MOSS_API_KEY`. Editing, replacing or deleting the file takes effect on the next call, and values are never written to logs, results or errors.

Without a key file, or without the needed key, cloud engines are unavailable and report errors such as "credential not configured: MIMO_API_KEY". When the engine is chosen automatically (for example the cloud preferred on battery), transcription falls back to local and states why; when a cloud engine is named explicitly, it falls back only if `fallback` is configured.

## Known limitations

Windows is not supported yet. Screen and window capture require macOS Screen Recording permission for the app that starts the MCP client. Local recognition requires separately installed models; cloud recognition requires keys and permission to upload. Local processing only restricts media look's own cloud requests; returned text and images still enter the MCP client's session. See the [repository README](../README.en.md#known-limitations) for other format and download limits.

## Get help

Contact the person who provided the source. Once the public repository is available, you can also open a [GitHub Issue](https://github.com/Miint-Sunny/dsh-media-look/issues). Include the client name and version, Node.js version, media look version, macOS version and chip, steps, actual and expected results, and the exact error. For DSH entry issues, also include the DSH App version and plugin rows that are not running. Do not include keys, tokens, cookies or private conversations.

## License

The MCP entry is part of this repository and is provided under the [MIT license](../LICENSE). See [NOTICE](../NOTICE) for third-party licenses and attribution.
