# AI CC — Real-Time Bilingual Closed Captions (Chrome MV3)

**AI CC** is a Chrome Manifest V3 extension that adds real-time bilingual Closed Captions (CC) to any playing video in the active tab. Speech-to-text runs locally in the browser via **Whisper** (`@huggingface/transformers` + bundled ONNX Runtime Web WASM), and text cleanup & translation are powered by the **DeepSeek API** (`deepseek-chat`).

## Features

- **Smart Caption Source Detection (Original CC first, Speech fallback)**:
  - Automatically inspects HTML5 `video.textTracks` (`subtitles` / `captions` + `cuechange`) and common web player DOM caption overlays (YouTube `.ytp-caption-segment` / `.caption-window`, Bilibili, Video.js, Plyr, and video-adjacent `[class*="caption"]` / `[class*="subtitle"]` containers, ignoring the AI CC Shadow DOM overlay).
  - When original captions are present, deduplicates and translates them via DeepSeek **without** loading Whisper or capturing tab audio.
  - When no original captions are present, seamlessly falls back to tab audio capture + local Whisper STT (and dynamically upgrades to Original CC if captions appear later).
  - Displays the active source clearly in the popup (`Listening (Original CC)` vs `Listening (Speech / Whisper)`).
- **Source Language & Target Language controls**: Set **Source Language** (`Auto-detect` by default, or English, Chinese, Japanese, Korean, Spanish, French, German, Portuguese, Russian) to prefer matching `video.textTracks`, guide Whisper speech recognition, and inform DeepSeek translation.
- **Real-time tab audio capture without muting playback**: Uses `chrome.tabCapture.getMediaStreamId` + an MV3 `offscreen` document whose `MediaStreamAudioSourceNode` stays routed to `audioContext.destination` while tapping PCM frames through an `AudioWorkletProcessor`.
- **Smart PCM chunking & RMS silence detection (VAD)**: Downsamples captured audio to 16 kHz mono, skips silent segments, and emits short 3.5-second speech windows (with early flush on trailing pauses).
- **100% MV3-compliant local Whisper STT**: Runs `@huggingface/transformers` inside a dedicated Web Worker with local bundled `onnxruntime-web` WASM/JS glue files (`assets/ort/`) and `wasm-unsafe-eval` CSP—no remote code execution.
- **DeepSeek cleanup & translation**:
  - **Bilingual** (default): Cleaned original caption + natural translation (defaults to Simplified Chinese `zh-CN`).
  - **Translated only**: Target language subtitle only.
  - **Cleanup only**: Punctuated/cleaned original-language transcript.
  - **Graceful fallback**: If the DeepSeek API key is missing or a request fails, displays the raw Whisper transcript with a subtle status note instead of crashing.
- **Draggable, fullscreen-ready caption overlay**: Isolated inside a Shadow DOM container anchored near the bottom of the active `<video>` element (with viewport-bottom fallback), automatically reparented in fullscreen mode, draggable with pointer capture, double-click/button to reset position, and live font-size control.

## Prerequisites

- Node.js 20+ (tested on Node 22)
- Google Chrome 116+ (for Manifest V3 `offscreen`, `tabCapture.getMediaStreamId`, and WebAssembly SIMD)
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

The production build outputs a self-contained, ready-to-load Chrome extension in `dist/`, including:
- `dist/manifest.json`
- `dist/background.js` (MV3 service worker)
- `dist/offscreen.html`, `dist/offscreen.js`, `dist/whisper-worker.js`, `dist/pcm-worklet.js`
- `dist/content.js` (self-contained IIFE overlay script)
- `dist/popup.html`, `dist/popup.js`
- `dist/assets/ort/*` (bundled ONNX Runtime Web WASM assets)

## Load in Chrome

1. Run `npm run build` to generate the `dist/` directory.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the `dist/` folder inside this repository.
5. Pin **AI CC** to your Chrome toolbar for quick access.

## Usage

1. Open any webpage with a playing video (e.g., YouTube, Bilibili, Coursera, Twitch, HTML5 videos).
2. Click the **AI CC** toolbar icon.
3. (Optional) Paste your **DeepSeek API Key** (`sk-...`). It is auto-saved immediately in `chrome.storage.local` (with an explicit **Save** button and **Show/Hide** toggle) and pre-populated when reopening the popup.
4. Choose your **Caption Mode** (`Bilingual`, `Translated only`, or `Cleanup only`), **Source Language** (default `Auto-detect`), **Target Language** (default `Simplified Chinese`), **Whisper Model** (used in Speech fallback), and **Font Size**.
5. Click **Start Captions on This Tab**.
   - On first run, the chosen Whisper ONNX model weights are downloaded from Hugging Face Hub and cached in the browser's Cache API (live progress is shown in the popup and overlay).
   - Drag the caption pill anywhere on screen; double-click it (or hover and click **Reset pos**) to snap back to the video's bottom edge.
   - Click **Stop Captions** in the popup to stop audio capture and remove the overlay.

## Project Structure

```text
├── public/
│   ├── manifest.json         # Chrome MV3 manifest & CSP
│   ├── pcm-worklet.js        # AudioWorkletProcessor for mono PCM capture
│   └── icons/                # 16, 48, 128 px PNG icons
├── scripts/
│   ├── build.mjs             # Multi-target Vite build + ORT WASM bundling
│   └── generate-icons.mjs    # Zero-dependency PNG icon generator
├── src/
│   ├── types/protocol.ts     # Shared settings, status, and runtime message types
│   ├── lib/
│   │   ├── constants.ts      # Default settings, languages, Whisper models, endpoints
│   │   ├── storage.ts        # chrome.storage.local persistence & sanitization
│   │   ├── audio.ts          # 16 kHz resampler, RMS VAD, and AudioChunker
│   │   ├── deepseek.ts       # DeepSeek API client, JSON/text parser, graceful fallback
│   │   └── captions.ts       # Hallucination filter, mode formatter, rolling state
│   ├── background/index.ts   # MV3 service worker (tabCapture, offscreen, scripting)
│   ├── offscreen/
│   │   ├── index.ts          # Tab audio graph (unmuted playback) + transcription pipeline
│   │   └── whisper.worker.ts # Dedicated Web Worker for local Whisper WASM inference
│   ├── content/index.ts      # Shadow DOM overlay with video tracking & fullscreen support
│   └── popup/                # Popup UI (start/stop, API key, settings, live status)
└── tests/
    ├── audio.test.ts         # Audio resampling, RMS VAD, and chunker tests
    ├── deepseek.test.ts      # DeepSeek client, parser, and fallback tests
    └── captions.test.ts      # Caption formatting, deduplication, and state tests
```

## Troubleshooting

- **First-run delay**: The initial run downloads the quantized Whisper model (~40 MB for `whisper-tiny`) from Hugging Face and caches it locally. Subsequent runs start almost immediately.
- **Restricted pages**: Chrome blocks `tabCapture` and content-script injection on `chrome://`, `edge://`, `about:`, and Chrome Web Store pages.
- **No DeepSeek key or quota error**: Captions continue working automatically using raw Whisper output with a subtle status note beneath the caption.
