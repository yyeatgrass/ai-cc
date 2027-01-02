# AI CC — Real-Time Bilingual Closed Captions (Chrome MV3)

**AI CC** is a lightweight Chrome Manifest V3 extension that extracts captions from web videos—either from **native captions** (`video.textTracks` / player DOM overlays) or via **local on-device Video OCR** (`tesseract.js` WebAssembly) for burned-in hardcoded subtitles—and translates them in real time using the **DeepSeek API** (`deepseek-chat`).

## Features

- **Native Caption Detection (Zero Audio Capture)**:
  - Monitors HTML5 `video.textTracks` (`subtitles` / `captions` + `cuechange`), honoring your preferred **Source Language** and safely toggling disabled tracks to `hidden` (restoring them on stop).
  - Detects web player DOM caption overlays across YouTube (`.ytp-caption-segment` / `.caption-window`), Bilibili, Video.js, Plyr, JW Player, Netflix, Udemy, Shaka, and video-adjacent `[class*="caption"]` / `[class*="subtitle"]` containers, while ignoring the AI CC Shadow DOM overlay (`#ai-cc-overlay-host`) and non-caption UI elements.
  - Deduplicates rolling and repeated caption bursts via `OriginalCaptionDeduplicator` so only new lines are translated.
- **Local Video OCR for Burned-In Subtitles (100% MV3 CSP Compliant)**:
  - Runs `tesseract.js` LSTM WebAssembly completely locally inside a lightweight MV3 offscreen document (`offscreen.html`) using bundled `worker.min.js` and `tesseract-core-*-lstm.wasm.js`—**zero remote JS** and **zero audio capture**.
  - Downloads compact `4.0.0_fast` language data (`tessdata.projectnaptha.com/4.0.0_fast`) on first use per language and caches it automatically in IndexedDB for instant subsequent loads.
  - **Caption Source selector**:
    - **Auto (Native CC + Video OCR)** *(default)*: Uses Native CC whenever available, automatically falls back to Video OCR when no native captions exist, and yields back to Native CC immediately if native captions appear.
    - **Native CC only**: Monitors HTML5/DOM captions only.
    - **Video OCR (Burned-in Text)**: Always reads burned-in subtitles directly from video frames even if native CC exists.
  - **Draggable & resizable OCR Capture Region**: Click **Adjust OCR Region** in the popup (or **OCR region** on the overlay toolbar) to drag and resize a dashed selection box over centered or bottom burned-in subtitles. Coordinates are saved in normalized `0..1` units relative to `<video>` in `chrome.storage.local` and include a one-click **Reset** button.
  - **Smart Frame Change Detection & Preprocessing**: Samples playing video frames (~900ms) using fast downscaled grayscale diffing so OCR only runs when subtitle pixels change, preprocesses bright/dark subtitle text into high-contrast black-on-white for crisp recognition (including Japanese, Chinese, Korean, and Latin scripts), falls back smoothly to `chrome.tabs.captureVisibleTab` for cross-origin tainted `<video>` elements, and suppresses minor 1–2 character OCR jitter via fuzzy Levenshtein deduplication.
- **DeepSeek cleanup & translation**:
  - **Bilingual** (default): Cleaned original caption + natural translation (defaults to Simplified Chinese `zh-CN`).
  - **Translated only**: Target language subtitle only.
  - **Cleanup only**: Punctuated/cleaned original-language caption.
  - OCR-aware prompting gently fixes minor OCR misreads while translating, and degrades gracefully to extracted captions if the DeepSeek API key is missing or an API request fails.
- **Minimal MV3 permissions**: `activeTab`, `storage`, `scripting`, `offscreen`, `https://api.deepseek.com/*`, and `https://tessdata.projectnaptha.com/*`—no `tabCapture` or audio recording.
- **Draggable, fullscreen-ready caption overlay**: Isolated inside a Shadow DOM container anchored near the bottom of the active `<video>` element (with viewport-bottom fallback), automatically reparented in fullscreen mode, draggable with pointer capture, double-click/button to reset position, and live font-size control.

## Prerequisites

- Node.js 20+ (tested on Node 22/24)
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

The production build outputs a self-contained Chrome extension in `dist/`:
- `dist/manifest.json`
- `dist/background.js` (MV3 service worker)
- `dist/content.js` (self-contained IIFE native CC monitor, Video OCR capture loop, region editor & overlay)
- `dist/offscreen.html`, `dist/offscreen.js` (MV3 offscreen local Tesseract.js worker host)
- `dist/assets/tesseract/*` (local `worker.min.js` + LSTM WASM core files)
- `dist/popup.html`, `dist/popup.js`, `dist/assets/*`, `dist/chunks/*`
- `dist/icons/*` (16, 48, 128 px icons)

## Load in Chrome

1. Run `npm run build` to generate the `dist/` directory.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the `dist/` folder inside this repository.
5. Pin **AI CC** to your Chrome toolbar for quick access.

## Usage

1. Open any webpage with a video (native captions or burned-in hardcoded subtitles).
2. Click the **AI CC** toolbar icon.
3. (Optional) Paste your **DeepSeek API Key** (`sk-...`). It is auto-saved immediately in `chrome.storage.local`.
4. Choose **Caption Source** (`Auto`, `Native CC only`, or `Video OCR`), **Caption Mode**, **Source Language** (pick the video's language such as **Japanese** when using Video OCR for best accuracy), **Target Language**, and **Font Size**.
5. Click **Start Captions on This Tab**.
   - For videos with burned-in subtitles (such as centered Japanese text), click **Adjust OCR Region** (in the popup or on the overlay toolbar), drag and resize the dashed cyan box over the subtitle area, and click **Done** (or press `Enter`).
   - Drag the caption pill anywhere on screen; double-click it (or hover and click **Reset pos**) to snap back to the video's bottom edge.
   - Click **Stop Captions** in the popup to stop monitoring, close the offscreen OCR worker, and remove the overlay.

## Project Structure

```text
├── public/
│   ├── manifest.json         # Chrome MV3 manifest (offscreen + wasm-unsafe-eval CSP)
│   └── icons/                # 16, 48, 128 px PNG icons
├── offscreen.html            # MV3 offscreen document hosting local Tesseract.js WASM
├── scripts/
│   ├── build.mjs             # Multi-target Vite build, Tesseract bundling & artifact checks
│   └── generate-icons.mjs    # Zero-dependency PNG icon generator
├── src/
│   ├── types/protocol.ts     # Shared settings, OCR region, status & runtime message types
│   ├── lib/
│   │   ├── constants.ts      # Default settings, languages, caption sources, endpoints
│   │   ├── storage.ts        # chrome.storage.local settings, API key & OCR region persistence
│   │   ├── original-cc.ts    # TextTrack & DOM caption extraction, deduplication, status helper
│   │   ├── video-ocr.ts      # Pure OCR frame diffing, preprocessing, region math & fuzzy dedup
│   │   ├── deepseek.ts       # DeepSeek API client (native CC & OCR-aware prompts) + fallback
│   │   └── captions.ts       # Noise filter, mode formatter, rolling state manager
│   ├── offscreen/index.ts    # Local Tesseract.js WASM worker lifecycle & progress reporting
│   ├── background/index.ts   # MV3 service worker (native CC + Video OCR orchestration)
│   ├── content/index.ts      # Native CC monitor, OCR frame capture, region editor & Shadow DOM UI
│   └── popup/                # Popup UI (start/stop, OCR region controls, settings, live progress)
└── tests/
    ├── video-ocr.test.ts     # Preprocessing, frame diffing, region math, fuzzy dedup & language tests
    ├── original-cc.test.ts   # Native CC extraction, Shadow DOM exclusion, deduplication & status tests
    ├── captions.test.ts      # Caption formatting, noise filtering, and state tests
    ├── deepseek.test.ts      # DeepSeek prompt (native CC & OCR), parser, and fallback tests
    ├── popup.test.ts         # Popup resilience, caption source, language & OCR region control tests
    └── storage.test.ts       # Local settings, API key & OCR region persistence tests
```

## Troubleshooting

- **Burned-in non-English subtitles look garbled**: Select the video's **Source Language** (e.g. **Japanese**) in the popup instead of `Auto-detect`, and use **Adjust OCR Region** to frame the subtitle text cleanly without overlapping logos or timestamps.
- **Waiting for native captions**: In `Native CC only` mode, turn on CC/Subtitles in the video player (or switch **Caption Source** to `Auto` / `Video OCR`).
- **Restricted pages**: Chrome blocks content-script injection on `chrome://`, `edge://`, `about:`, and Chrome Web Store pages.
- **No DeepSeek key or quota error**: Captions continue working automatically using the native or OCR-extracted text with a subtle status note beneath the caption.
