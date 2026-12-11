# Media Publisher

A Windows desktop assistant for **semi-automatic** multi-platform publishing: enter the content once, and it uploads the media and fills the title, description and tags in each platform's creator studio — then stops before publishing so you can review and click **Publish** yourself.

[中文说明](README.md) · [MIT License](LICENSE)

> 📺 **Intro video (Bilibili, Chinese)**: <https://www.bilibili.com/video/BV1ouCszsER9/>
>
> A few minutes of demo before you download.

> This tool only *fills in* the forms. It never clicks Publish for you and never bypasses platform risk controls or CAPTCHAs.

## Features

- One form, many platforms: media, title, description and tags entered once.
- 7 platforms: Douyin, Kuaishou, Bilibili, Xiaohongshu, WeChat Channels, YouTube, TikTok.
- Video and image-post modes: video works on all 7 platforms; image posts work on Douyin, Kuaishou, Xiaohongshu, WeChat Channels and TikTok.
- Per-platform text trimming: limits differ a lot (titles are 20 chars on Xiaohongshu, 80 on Bilibili, 100 on YouTube), so each platform gets its own truncated copy. Can be turned off to fail instead.
- Serial or concurrent processing (1 / 2 / 3 / all).
- Per-platform retry; retries are queued while a task is running.
- Local media preview and drag & drop; drag image thumbnails to set the publish order.
- Chinese / English UI, light / dark theme.
- Local-first: no telemetry, no cloud, no auto-update; sessions stay on your machine.

## Platform status

| Platform | Browser | Status | Video | Images | Notes |
| --- | --- | --- | :---: | :---: | --- |
| Douyin | embedded Chromium | verified | ✅ | ✅ up to 35 | title, description, tags |
| Kuaishou | embedded Chromium | verified | ✅ | ✅ up to 31 | title and body merged into the description field |
| Bilibili | embedded Chromium | verified | ✅ | ❌ | title, description, tags; choose category manually before publishing |
| Xiaohongshu | embedded Chromium | verified | ✅ | ✅ up to 18 | title, body, tags |
| WeChat Channels | embedded Chromium | experimental | ✅ | ✅ up to 9 | QR login required |
| YouTube | local Chrome window | experimental | ✅ | ❌ | Google blocks embedded sign-in |
| TikTok | local Chrome window | experimental | ✅ | ✅ up to 35 | Google / email / phone login |

Per-platform limits (title / description / tag count):

| Platform | Title | Description | Tags |
| --- | ---: | ---: | ---: |
| Douyin | 30 | 1000 | 5 |
| Kuaishou | 30 | 1000 | 5 |
| Bilibili | 80 | 2000 | 10 |
| Xiaohongshu | 20 | 1000 | 10 |
| WeChat Channels | 30 | 1000 | 10 |
| YouTube | 100 | 5000 | 30 |
| TikTok | 2200 | 2200 | 10 |

**Cover images are not automated yet** — set the cover manually in each platform. Covers use very different UIs (canvas crop, frame picker, AI covers), so a single injector cannot handle them.

## Requirements

- Windows 10 / 11 x64
- Node.js 20+ and pnpm when running from source
- Chrome or Edge installed for YouTube / TikTok, plus a working proxy for Google (switchable in settings: follow system proxy / direct)

## Quick start

Download `media-publisher-<version>-setup.exe` (currently 1.0.1) from Releases:

- GitHub: <https://github.com/zhc-orange/media-publisher/releases>
- Gitee: <https://gitee.com/SKZHC/media-publisher/releases>

**Install on Windows:**

1. Double-click the downloaded installer.
2. If SmartScreen shows "Unknown publisher", click **More info → Run anyway**.
3. Keep the default install folder and click **Next → Install**.
4. Launch from the desktop shortcut.
5. On first launch, click **Open** next to each platform and sign in.

From source:

```bash
git clone https://github.com/zhc-orange/media-publisher.git
cd media-publisher
pnpm install
pnpm start
```

If startup fails, try compatibility mode (disables the Chromium network sandbox to work around `0x5` errors):

```bash
pnpm start:compat
```

## Usage

Video mode:

1. Pick a video (or drag it into the window).
2. Fill in title, description and tags (press Enter to add a tag).
3. Tick the platforms you want on the left.
4. Click **Start** and choose serial / 2-way / 3-way / all concurrent.
5. Check each platform tab and click **Publish** yourself.

Image mode:

1. Switch to **Image**, then pick several images (drag to reorder — the order is the publish order).
2. Fill in title, description and tags.
3. Tick the platforms; ones that don't support image posts are moved to the end of the list.
4. Click **Start**; each platform receives the first N images up to its own limit.
5. Check each platform tab and click **Publish** yourself.

If a platform fails, the progress panel shows the reason and **Retry** re-runs just that platform. To debug selector breakage, open Settings → Developer options → **Scan all platforms** to export the current page structure.

Login status in the left sidebar refreshes automatically after page load or QR sign-in.

## Settings

| Setting | Description |
| --- | --- |
| Language | Follow system / Chinese / English |
| Theme | Follow system / light / dark |
| Network | Follow system proxy / direct |
| Concurrent platforms | 1 / 2 / 3 or all concurrent |
| Auto truncate | Trim text to platform limits instead of failing |
| Auto switch tabs | In serial mode, show each platform's tab while it runs |
| Restore draft | Restore the last form on startup |
| Data folder | Open the folder with sessions, logs and diagnostics |
| Developer options | Scan all platforms and export page structure |

## How it works

The Electron main process drives each platform in a `WebContentsView` through the Chrome DevTools Protocol: navigate, detect login, inject the media via `DOM.setFileInputFiles`, wait for upload, then fill title/description/tags. YouTube and TikTok use a dedicated local Chrome window over CDP because Google blocks sign-in inside embedded browsers.

- Uploads are injected through CDP, so no native file picker appears.
- Field lookup pierces Shadow DOM; login and upload completion both poll with timeouts.
- After clicking an entry point, the page state is verified (an image-capable file input appears, or the tab becomes selected); otherwise another candidate is tried.
- Every task closes the previous pages and reopens them, so stale state from a previous run cannot leak in.
- Platform behavior is data-driven: entry URLs, login selectors, upload inputs, field selectors and timeouts live in `src/config/platforms/*.json`.

## Development

```bash
pnpm test            # unit tests (node:test)
pnpm selftest        # end-to-end engine test against a local mock platform
pnpm selftest:retry  # slow-page retry test
pnpm selftest:parallel
pnpm selftest:chrome # Chrome channel test
pnpm build           # build Windows installer into dist/
```

## Privacy

No telemetry, no analytics, no auto-update requests. Login sessions, settings, logs and diagnostics are stored under `%LOCALAPPDATA%\MediaPublisher\`. Delete that folder to reset everything. Media is only injected into the platform's own upload page and never sent anywhere else.

> Early builds used `%APPDATA%\自媒体发布助手\`; that folder is no longer used and can be deleted.

## Known limitations

- Covers must be set manually.
- Platform pages change often and selectors may break; use **Scan all platforms** to export the current structure and update `src/config/platforms/*.json`.
- WeChat Channels only supports QR sign-in; YouTube / TikTok need Chrome and a working proxy.
- The Windows installer is not code-signed.
- Automation may violate some platforms' terms of service; assess the risk yourself.

## Disclaimer

This project is for learning and personal productivity. It is not affiliated with ByteDance, Kuaishou, Bilibili, Xiaohongshu, Tencent, Google or TikTok. Automation may violate some platforms' terms of service; you are responsible for your account and content.

## License

[MIT](LICENSE) © 2026 zhc-orange
