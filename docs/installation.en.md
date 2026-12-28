# Install media look

[简体中文](installation.md) | English

## Install in DSH

### Before installation

- Supports macOS (verified on Apple silicon; the bundled installer supports Apple silicon Macs only; Intel Macs cannot install the local text recognition or layout analysis components, so use cloud engines; other features are unverified) and Windows (verified on Windows 11 for PDF, PNG images, audio duration, fetching web body text with the fixed address guard, and the Cloud-only mode interface and system time zone; transcription, text recognition and layout analysis use cloud engines, with macOS-only features and items not yet verified on Windows listed under [Known limitations](../README.en.md#known-limitations)).
- DSH App must satisfy `>=0.3.0-rc.1 <0.5.0-0`.
- The plugin uses the App's runtime, so you do not need a separate Node.js installation.

### Install from the Plugins page

1. In DSH, open **Plugins → Add plugin**, enter `dsh-media-look` in **Package name or address**, then click **Install**.
2. When installation finishes, click **Enable now** or turn on the plugin in the list. Check that the `media-look` row shows Running on the Plugins page.

### Install from the command line

Open DSH Desktop once to initialize `desktop`, then fully quit the App and use the App-bundled `dsh`:

```sh
dsh plugin --profile desktop add dsh-media-look
```

Reopen the App and check the installation on the Plugins page.

### Update

Open the media look details on the Plugins page and click **Update**. If you also installed the MCP server, run `npm install -g media-look-mcp@latest`.

If you use the DSH plugin and the MCP server, update both to the same version. If you use only one, update just that one. Restart any sessions still running after the update. Version 0.4.0 can overwrite the “Not transcribed” markers in exported transcripts and subtitles. If you used both versions, reopen the recording or video with the new version and check the exported files.

Versions up to 0.3.0 that you installed from a `.tgz` link are named `@miint-sunny/dsh-media-look`. Uninstall that one first, then install `dsh-media-look` as described above. Your settings and cache in `~/.media-look/` are not affected.

### Uninstall

Open the plugin details on the Plugins page and select **Uninstall**. You can also fully quit the App and run `dsh plugin --profile desktop remove dsh-media-look`. Your settings and cache stay in the data directory `~/.media-look/` after uninstalling.

### First settings

Open the media look settings from the Plugins page to configure run location, daily limits and web access as needed. Readable folders must be set with `allowedRoots` in `config.json`. The default data directory is `~/.media-look/`; `MEDIA_LOOK_HOME` changes it. The DSH entry reads provider API keys from Settings → Models by default; in the API keys group of the settings page, set Key source to Key file to share `~/.media-look/private/keys.env` with media look in Claude Code and Codex.

Images, PDFs, Office documents, web pages and folders need no extra programs or models. Audio/video processing requires ffmpeg and ffprobe; video-site downloads require yt-dlp. Download sizes and steps for local speech transcription, text recognition and layout analysis are in [Installing the local models](../README.en.md#installing-the-local-models). These downloads enable optional features and are not required to install the plugin itself.

On macOS, screen and window capture require permission for DeepSeek Harness under macOS System Settings → Privacy & Security → Screen & System Audio Recording (grant it only if you need that feature), and iWork exports may require Automation permission for the corresponding app.

Use the same version for both entry points when they share a data directory.

### Troubleshoot installation

Check the DSH version, then inspect rows that are not running and their errors in the plugin details. If that does not solve it, open a [GitHub Issue](https://github.com/Miint-Sunny/dsh-media-look/issues).

Include the DSH App version, plugin name and version, OS version and architecture (macOS version and chip, or Windows version), steps, actual and expected results, rows that are not running, and exact errors. You can also attach screenshots instead of typing errors by hand. Do not include API keys, tokens, cookies or private conversations.

## MCP for Claude Code, Codex and other clients

```sh
npm install -g media-look-mcp
claude mcp add media-look -s user -- media-look-mcp   # Claude Code
codex mcp add media-look -- media-look-mcp            # Codex
```

Mac only, with Node.js 22.19 or later. For updates, uninstalling, other clients and settings, see the [MCP guide](../mcp/README.en.md).

## License

This plugin uses the [MIT license](../LICENSE). See [NOTICE](../NOTICE) for third-party attribution.
