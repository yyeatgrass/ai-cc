# AI CC — Real-Time Bilingual Closed Captions (Chrome MV3)

**AI CC** is a lightweight Chrome Manifest V3 extension that detects native/original closed captions on web videos and translates them in real time using the **DeepSeek API** (`deepseek-chat`).

## Features

- **Native Caption Detection (Zero Audio Capture)**:
  - Monitors HTML5 `video.textTracks` (`subtitles` / `captions` + `cuechange`), honoring your preferred **Source Language** and safely toggling disabled tracks to `hidden` (restoring them on stop).
  - Detects web player DOM caption overlays across YouTube (`.ytp-caption-segment` / `.caption-window`), Bilibili, Video.js, Plyr, JW Player, Netflix, Udemy, Shaka, and video-adjacent `[class*="caption"]` / `[class*="subtitle"]` containers, while ignoring the AI CC Shadow DOM overlay (`#ai-cc-overlay-host`) and non-caption UI elements.
  - Deduplicates rolling and repeated caption bursts via `OriginalCaptionDeduplicator` so only new lines are translated.
  - Keeps monitoring actively if captions are not yet enabled, showing a friendly `Waiting for native captions… (enable CC on the video)` status and starting translation automatically as soon as captions appear.
- **Source Language & Target Language controls**: Set **Source Language** (`Auto-detect` by default, or English, Chinese, Japanese, Korean, Spanish, French, German, Portuguese, Russian) to prefer matching `video.textTracks` and guide DeepSeek translation.
- **DeepSeek cleanup & translation**:
  - **Bilingual** (default): Cleaned original caption + natural translation (defaults to Simplified Chinese `zh-CN`).
  - **Translated only**: Target language subtitle only.
  - **Cleanup only**: Punctuated/cleaned original-language caption.
  - **Graceful fallback**: If the DeepSeek API key is missing or a request fails, displays the native caption as-is with a subtle status note instead of crashing.
- **Minimal MV3 permissions**: Requires only `activeTab`, `storage`, `scripting`, and `https://api.deepseek.com/*`—no audio capture, no offscreen documents, and no WebAssembly model downloads.
- **Draggable, fullscreen-ready caption overlay**: Isolated inside a Shadow DOM container anchored near the bottom of the active `<video>` element (with viewport-bottom fallback), automatically reparented in fullscreen mode, draggable with pointer capture, double-click/button to reset position, and live font-size control.

## Prerequisites

- Node.js 20+ (tested on Node 22)
- Google Chrome (Manifest V3)
- Optional: a [DeepSeek API key](https://platform.deepseek.com/) (stored locally in `chrome.storage.local`)

## Build & Verify

Install dependencies:

```bash
npm install
```

Run typecheck, unit tests, and production build:

```bash
npm run typecheck
npm test
npm run build
```

The production build outputs a lean, self-contained Chrome extension in `dist/`:
- `dist/manifest.json`
- `dist/background.js` (MV3 service worker)
- `dist/content.js` (self-contained IIFE caption monitor & overlay script)
- `dist/popup.html`, `dist/popup.js`, `dist/assets/*`, `dist/chunks/*`
- `dist/icons/*` (16, 48, 128 px icons)

## Load in Chrome

1. Run `npm run build` to generate the `dist/` directory.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the `dist/` folder inside this repository.
5. Pin **AI CC** to your Chrome toolbar for quick access.

## Usage

1. Open any webpage with a video that provides captions (e.g., YouTube, Bilibili, Coursera, Udemy, HTML5 `<video>` with `<track>`).
2. Click the **AI CC** toolbar icon.
3. (Optional) Paste your **DeepSeek API Key** (`sk-...`). It is auto-saved immediately in `chrome.storage.local` (with an explicit **Save** button and **Show/Hide** toggle) and pre-populated when reopening the popup.
4. Choose your **Caption Mode** (`Bilingual`, `Translated only`, or `Cleanup only`), **Source Language** (default `Auto-detect`), **Target Language** (default `Simplified Chinese`), and **Font Size**.
5. Click **Start Captions on This Tab**.
   - If the player's native CC isn't turned on yet, enable CC on the video player—AI CC will detect captions automatically and begin translating immediately.
   - Drag the caption pill anywhere on screen; double-click it (or hover and click **Reset pos**) to snap back to the video's bottom edge.
   - Click **Stop Captions** in the popup to stop monitoring and remove the overlay.

## Project Structure

```text
├── public/
│   ├── manifest.json         # Chrome MV3 manifest (minimal permissions)
│   └── icons/                # 16, 48, 128 px PNG icons
├── scripts/
│   ├── build.mjs             # Multi-target Vite build & artifact verification
│   └── generate-icons.mjs    # Zero-dependency PNG icon generator
├── src/
│   ├── types/protocol.ts     # Shared settings, status, and runtime message types
│   ├── lib/
│   │   ├── constants.ts      # Default settings, languages, status copy, endpoints
│   │   ├── storage.ts        # chrome.storage.local persistence & sanitization
│   │   ├── original-cc.ts    # TextTrack & DOM caption extraction, deduplication, status helper
│   │   ├── deepseek.ts       # DeepSeek API client, JSON/text parser, graceful fallback
│   │   └── captions.ts       # Noise filter, mode formatter, rolling state manager
│   ├── background/index.ts   # MV3 service worker (scripting, native CC translation pipeline)
│   ├── content/index.ts      # Native CC monitor + Shadow DOM overlay with fullscreen support
│   └── popup/                # Popup UI (start/stop, API key, settings, live status)
└── tests/
    ├── original-cc.test.ts   # Native CC extraction, Shadow DOM exclusion, deduplication & status tests
    ├── captions.test.ts      # Caption formatting, noise filtering, and state tests
    ├── deepseek.test.ts      # DeepSeek prompt, parser, and fallback tests
    └── storage.test.ts       # Local settings & API key persistence tests
```

## Troubleshooting

- **Waiting for native captions**: Turn on CC/Subtitles in the video player (for example, press `C` on YouTube). AI CC stays active and begins translating automatically as soon as captions appear.
- **Restricted pages**: Chrome blocks content-script injection on `chrome://`, `edge://`, `about:`, and Chrome Web Store pages.
- **No DeepSeek key or quota error**: Captions continue working automatically using the native caption text with a subtle status note beneath the caption.
