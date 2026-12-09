# Install media look

[简体中文](installation.md) | English

This guide covers the DeepSeek Harness plugin `@miint-sunny/dsh-media-look`. For an MCP client, use the [MCP installation instructions](../mcp/README.en.md).

## Before installation

- Supports macOS (verified on Apple silicon; Intel Macs do not support local layout parsing and other features are unverified) and Windows (verified on Windows 11 for PDF, PNG images, audio duration, fetching web body text with the fixed address guard, and the Cloud-only mode interface and system time zone; transcription, text recognition and layout parsing use cloud engines, with macOS-only features and items not yet verified on Windows listed under [Known limitations](../README.en.md#known-limitations)). The standalone MCP package in this release is built for macOS on Apple silicon only; on Intel Macs, local layout parsing is unavailable and other features are unverified; on Windows, use the DeepSeek Harness plugin entry.
- DSH App must satisfy `>=0.2.2-rc.2 <0.3.0-0`.
- The plugin uses the App's runtime, so you do not need a separate Node.js installation.
- Download the `.tgz` file for this release from [GitHub Releases](https://github.com/Miint-Sunny/dsh-media-look/releases). The package has not been published to npm yet; installation by package name becomes available after publication.

## Install from the Plugins page

1. Open the DSH Plugins page.
2. Add the archive's absolute path, for example `/Users/alice/Downloads/miint-sunny-dsh-media-look-0.3.0.tgz`. This path is fictional; replace it with the actual path of your downloaded file.
3. Wait for installation to finish and reload if the App requests it.
4. Open the plugin details and confirm that the `media-look` row shows Running.

After publication on npm, enter `@miint-sunny/dsh-media-look` in step 2 instead. You do not need to connect a separate MCP server.

## Install from the command line

You can also use the `dsh` bundled with the App. In this example, `desktop` is the target profile; replace it if you use another profile. The example username is fictional.

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add \
  "/Users/alice/Downloads/miint-sunny-dsh-media-look-0.3.0.tgz"
```

After publication on npm, replace the file path with `@miint-sunny/dsh-media-look`. Return to the Plugins page after installation to check the running state.

## First settings

Open the media look settings from the Plugins page to configure run location, daily limits, web access and readable folders. The default data directory is `~/.media-look/`; `MEDIA_LOOK_HOME` changes it. The DSH entry reads provider API keys from Settings → Models by default; in the API keys group of the settings page, set Key source to Key file to share `~/.media-look/private/keys.env` with media look in Claude Code and Codex.

Images, text, PDF text layers and folders need no extra models. Audio/video processing requires ffmpeg and ffprobe; video-site downloads require yt-dlp. Download sizes and steps for local speech transcription, text recognition and layout parsing are in [Installing the local models](../README.en.md#installing-the-local-models). These downloads enable optional features and are not required to install the plugin itself.

On macOS, screen and window capture require permission for DeepSeek Harness under macOS System Settings → Privacy & Security → Screen & System Audio Recording (grant it only if you need that feature), and iWork exports may require Automation permission for the corresponding app.

## Update and uninstall

- Installed by npm package name: after publication, use the update button on the Plugins page.
- Installed from a local `.tgz`: uninstall the old package on the Plugins page, then add the new archive's absolute path. Local packages do not have an update button.
- Uninstall: remove `@miint-sunny/dsh-media-look` from the Plugins page. Its data directory is not deleted automatically. Keep `~/.media-look/` if you want to retain settings, models or cached files, or if you still use the MCP entry.

Do not install multiple copies of the same plugin. When both entries use the same data directory, use the same source version for each.

## Troubleshoot installation

Check the DSH version and the archive's absolute path, then inspect rows that are not running and their errors in the plugin details. Contact the person who provided the plugin. Once the public repository is available, you can also report a [GitHub Issue](https://github.com/Miint-Sunny/dsh-media-look/issues).

Include the DSH App version, plugin name and version, OS version and architecture (macOS version and chip, or Windows version), steps, actual and expected results, rows that are not running, and exact errors. Screenshots can replace transcribed errors. Do not include API keys, tokens, cookies or private conversations.

## License

This plugin uses the [MIT license](../LICENSE). See [NOTICE](../NOTICE) for third-party attribution.
