# AI CC — Real-Time Bilingual Closed Captions (Chrome MV3)

English | [简体中文](./README.zh-CN.md)

**AI CC** is a lean Chrome Manifest V3 extension that delivers real-time translated subtitles on web videos using one unified OpenAI-compatible Vision & Translation API key across two seamless caption sources:

1. **Native Closed Captions (Native CC)**: Detects HTML5 `video.textTracks` and player DOM caption overlays and translates them in real time.
2. **Vision API Burned-in Subtitle Extraction**: When a video has hardcoded/burned-in subtitles (such as bold outlined Japanese, Chinese, or English text) and no native CC track, AI CC samples clean full-color JPEG frames from the video and extracts + translates them in a single streaming Vision API call.

## Features

- **Smart Caption Source Modes**:
  - **Auto (Native CC + Video Vision)** *(default)*: Uses Native CC first; automatically switches to Video Vision when no native captions exist, and yields back to Native CC if native captions appear.
  - **Native CC only**: Monitors native tracks & DOM captions only.
  - **Video Vision (Burned-in Text)**: Forces Vision API frame capture even when native captions exist.
- **One Unified API Key & Provider Presets (OpenAI-Compatible)**:
  - **DeepSeek** *(default)* (`deepseek-flash`, `https://api.deepseek.com/chat/completions`)
  - **OpenAI** (`gpt-4o-mini`, `https://api.openai.com/v1/chat/completions`)
  - **Google Gemini** (`gemini-2.5-flash`, `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`)
  - **OpenRouter** (`google/gemini-2.5-flash`, `https://openrouter.ai/api/v1/chat/completions`)
  - **Qwen / DashScope** (`qwen-vl-plus`, `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`)
  - **SiliconFlow** (`Qwen/Qwen2.5-VL-7B-Instruct`, `https://api.siliconflow.cn/v1/chat/completions`)
  - **Custom (OpenAI-compatible)**: Editable endpoint URL & model name (supports custom proxies and local Ollama / vLLM vision servers on `http://localhost` or `http://127.0.0.1` without an API key).
- **Low-Latency Streaming, Stable Deduplication & Smart Cost Control**:
  - Captures clean full-color JPEG crops (max 768×480, quality 0.72) via `<canvas>`, with automatic `chrome.tabs.captureVisibleTab` fallback for cross-origin videos (temporarily hiding overlapping overlay elements only during capture).
  - Default capture region covers `x: 3%..97%`, `y: 35%..99%` to catch both centered and bottom burned-in subtitles out of the box, plus an interactive **Adjust Capture Region** dashed cyan box with 8 resize handles and **Reset region** / **Done** buttons.
  - Samples every ~300ms while playing (~550ms in tab-capture fallback) with a fast 64×32 grayscale pixel-diff check to skip unchanged frames, streams SSE responses token-by-token, enforces a strict single-in-flight Vision request queue, short-circuits unchanged subtitles with `SAME`, and caches translations by normalized source text (tolerating minor OCR jitter) so the same subtitle keeps one consistent translation without flickering.
  - Instructs the vision model to read only burned-in subtitles (ignoring scenery, logos, timestamps like `1:13`, and player UI).
- **Lean MV3 Architecture**: Zero runtime dependencies, no WebAssembly downloads, no offscreen documents, and no audio capture. Permissions: `activeTab`, `storage`, `scripting`.

## Install from Prebuilt Binary (Recommended)

1. Go to the [GitHub Releases](https://github.com/yyeatgrass/ai-cc/releases) page and download the latest `ai-cc-v*.zip`.
2. Unzip the archive to a local folder (containing `manifest.json`).
3. Open Chrome and navigate to `chrome://extensions`.
4. Enable **Developer mode** (toggle in the top-right corner).
5. Click **Load unpacked** and select the extracted folder.
6. Pin **AI CC** to your Chrome toolbar for quick access.

## Build from Source

### Prerequisites

- Node.js 20+ (tested on Node 22)
- Google Chrome (Manifest V3)
- An API key for DeepSeek, OpenAI, Google Gemini, OpenRouter, Qwen/DashScope, SiliconFlow, or a local Ollama/vLLM server.

### Build, Test & Package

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

Package a distributable `.zip` binary into `release/`:

```bash
npm run package
```

The production build outputs a lean, self-contained Chrome extension in `dist/`:
- `dist/manifest.json`
- `dist/background.js` (MV3 service worker)
- `dist/content.js` (self-contained IIFE caption monitor, color JPEG frame capturer & Shadow DOM overlay)
- `dist/popup.html`, `dist/popup.js`, `dist/assets/*`, `dist/chunks/*`
- `dist/icons/*` (16, 48, 128 px icons)

To load your local build in Chrome, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `dist/` folder.

## Usage

1. Open any webpage with a video (YouTube, Bilibili, Coursera, HTML5 `<video>`, etc.).
2. Click the **AI CC** toolbar icon.
3. Choose **Caption Source** (`Auto` by default).
4. Under **Vision & Translation API**, pick your provider preset (**DeepSeek** by default, or **OpenAI**, **Google Gemini**, **OpenRouter**, **Qwen / DashScope**, **SiliconFlow**, or **Custom**) and paste your **API Key**. All settings are auto-saved locally in `chrome.storage.local` (and any previously saved DeepSeek key is migrated automatically).
5. Choose **Caption Mode** (`Translated only` by default — Video Vision omits the redundant burned-in source-language second line unless set to `Cleanup only`), **Source Language** (`Auto-detect` or a specific language like `Japanese`), **Target Language**, and **Font Size**.
6. Click **Start Captions on This Tab**.
   - Click **Adjust Capture Region** in the popup (or hover the caption box and click **Capture region**) to drag/resize the dashed cyan capture box over your video's subtitle area; click **Done** for an immediate frame capture even when paused.
   - Drag the caption overlay anywhere on screen; double-click it (or click **Reset pos**) to snap back to the video bottom.

## Project Structure

```text
├── .github/workflows/
│   └── release.yml           # Tag-triggered Chrome extension zip release workflow
├── public/
│   ├── manifest.json         # Chrome MV3 manifest (activeTab, storage, scripting)
│   └── icons/                # 16, 48, 128 px PNG icons
├── scripts/
│   ├── build.mjs             # Multi-target Vite build & artifact verification
│   ├── package.mjs           # Builds dist/ and packages release/ai-cc-v*.zip + SHA-256
│   └── generate-icons.mjs    # Zero-dependency PNG icon generator
├── src/
│   ├── types/protocol.ts     # Shared settings, status, capture region, and message types
│   ├── lib/
│   │   ├── constants.ts      # Defaults, Vision provider presets, languages, status copy
│   │   ├── storage.ts        # chrome.storage.local persistence & legacy key migration
│   │   ├── sse.ts            # OpenAI-compatible SSE stream reader with abort support
│   │   ├── original-cc.ts    # TextTrack & DOM caption extraction, deduplication
│   │   ├── video-frame.ts    # Capture region math, 64x32 frame diff, source dedupe & LRU cache
│   │   ├── vision.ts         # OpenAI-compatible multimodal Vision API client & S:/T:/SAME parser
│   │   ├── deepseek.ts       # Text-only Native CC translation client
│   │   └── captions.ts       # Noise filter, mode formatter, rolling state manager
│   ├── background/index.ts   # MV3 service worker (Native CC + Vision API pipeline)
│   ├── content/index.ts      # Native CC monitor, color JPEG capturer & Shadow DOM overlay
│   └── popup/                # Popup UI (unified provider presets, API key, settings, status)
└── tests/
    ├── vision.test.ts        # Vision API prompts, SSE streaming, SAME/S:/T: parser tests
    ├── video-frame.test.ts   # Region clamping, viewport crop, 64x32 diff, dedupe & cache tests
    ├── original-cc.test.ts   # Native CC extraction, Shadow DOM exclusion, deduplication tests
    ├── captions.test.ts      # Caption formatting, noise filtering, and state tests
    ├── deepseek.test.ts      # Native CC text translation tests
    ├── popup.test.ts         # Popup UI, presets, persistence, and resilience tests
    └── storage.test.ts       # Local settings, unified API key, migration & region tests
```

## Troubleshooting

- **Missing API key warning**: Open the popup, choose a provider (e.g. DeepSeek), and paste your API key. Local `http://localhost` / `http://127.0.0.1` endpoints work without an API key.
- **Subtitle outside the default area**: Click **Adjust Capture Region**, drag/resize the cyan box over the burned-in subtitle text, and click **Done**.
- **Restricted pages**: Chrome blocks content-script injection on `chrome://`, `edge://`, `about:`, and Chrome Web Store pages.
