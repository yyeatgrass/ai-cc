# AI CC — Real-Time Bilingual Closed Captions (Chrome MV3)

**AI CC** is a lean Chrome Manifest V3 extension that delivers real-time bilingual subtitles on web videos using two seamless caption sources:

1. **Native Closed Captions (Native CC)**: Detects HTML5 `video.textTracks` and player DOM caption overlays and translates them with **DeepSeek** (or automatically falls back to your configured **Vision API** if DeepSeek key is blank).
2. **Vision API Burned-in Subtitle Extraction**: When a video has hardcoded/burned-in subtitles (such as bold outlined Japanese, Chinese, or English text) and no native CC track, AI CC samples clean full-color JPEG frames from the video and uses any OpenAI-compatible **Vision API** in a single Extract + Translate call.

## Features

- **Smart Caption Source Modes**:
  - **Auto (Native CC + Video Vision)** *(default)*: Uses Native CC first; automatically switches to Video Vision when no native captions exist, and yields back to Native CC if native captions appear.
  - **Native CC only**: Monitors native tracks & DOM captions only.
  - **Video Vision (Burned-in Text)**: Forces Vision API frame capture even when native captions exist.
- **Vision API Provider Presets (OpenAI-Compatible Multimodal)**:
  - **OpenAI** (`gpt-4o-mini`, `https://api.openai.com/v1/chat/completions`)
  - **Google Gemini** (`gemini-2.5-flash`, `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`)
  - **OpenRouter** (`google/gemini-2.5-flash`, `https://openrouter.ai/api/v1/chat/completions`)
  - **Qwen / DashScope** (`qwen-vl-plus`, `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`)
  - **SiliconFlow** (`Qwen/Qwen2.5-VL-7B-Instruct`, `https://api.siliconflow.cn/v1/chat/completions`)
  - **Custom (OpenAI-compatible)**: Editable endpoint URL & model name (supports custom proxies and local Ollama / vLLM vision servers on `http://localhost` or `http://127.0.0.1` without an API key).
- **Single-Call Extract + Translate & Smart Cost Control**:
  - Captures clean full-color JPEG crops (max 1024px wide, quality 0.82) via `<canvas>`, with automatic `chrome.tabs.captureVisibleTab` fallback for cross-origin videos (temporarily hiding both the caption box and capture region box during each capture tick).
  - Default capture region covers `x: 3%..97%`, `y: 35%..99%` to catch both centered and bottom burned-in subtitles out of the box, plus an interactive **Adjust Capture Region** dashed cyan box with 8 resize handles and **Reset region** / **Done** buttons.
  - Samples every ~1000ms while playing, runs a fast 64×32 grayscale pixel-diff check to skip unchanged frames, enforces a strict single-in-flight request guard (coalescing to the latest frame), and deduplicates identical consecutive subtitles.
  - Instructs the vision model to read only burned-in subtitles (ignoring scenery, logos, timestamps like `1:13`, and player UI).
- **One Key or Two**:
  - Configure a **DeepSeek API Key** for fast, low-cost Native CC translation, or enter only a **Vision API Key** and let Native CC fall back to your Vision API endpoint automatically.
- **Lean MV3 Architecture**: Zero runtime dependencies, no WebAssembly downloads, no offscreen documents, and no audio capture. Permissions: `activeTab`, `storage`, `scripting`.

## Prerequisites

- Node.js 20+ (tested on Node 22)
- Google Chrome (Manifest V3)
- A Vision API key (OpenAI, Gemini, OpenRouter, DashScope, SiliconFlow, or local Ollama/vLLM) for burned-in video subtitles, and/or an optional DeepSeek API key for Native CC.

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
- `dist/content.js` (self-contained IIFE caption monitor, color JPEG frame capturer & Shadow DOM overlay)
- `dist/popup.html`, `dist/popup.js`, `dist/assets/*`, `dist/chunks/*`
- `dist/icons/*` (16, 48, 128 px icons)

## Load in Chrome

1. Run `npm run build` to generate the `dist/` directory.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the `dist/` folder inside this repository.
5. Pin **AI CC** to your Chrome toolbar for quick access.

## Usage

1. Open any webpage with a video (YouTube, Bilibili, Coursera, HTML5 `<video>`, etc.).
2. Click the **AI CC** toolbar icon.
3. Choose **Caption Source** (`Auto` by default).
4. Under **Vision API**, pick your provider preset (e.g. **Google Gemini**, **OpenAI**, **OpenRouter**, **Qwen / DashScope**, **SiliconFlow**, or **Custom**) and paste your **Vision API Key**. All settings and keys are auto-saved locally in `chrome.storage.local`.
5. (Optional) Add a **DeepSeek API Key** if you want Native CC to use `deepseek-chat`.
6. Choose **Caption Mode** (`Translated only` by default — Video Vision always omits the redundant burned-in source-language second line unless set to `Cleanup only`), **Source Language** (`Auto-detect` or a specific language like `Japanese`), **Target Language**, and **Font Size**.
7. Click **Start Captions on This Tab**.
   - Click **Adjust Capture Region** in the popup (or hover the caption box and click **Capture region**) to drag/resize the dashed cyan capture box over your video's subtitle area; click **Done** for an immediate frame capture even when paused.
   - Drag the caption overlay anywhere on screen; double-click it (or click **Reset pos**) to snap back to the video bottom.

## Project Structure

```text
├── public/
│   ├── manifest.json         # Chrome MV3 manifest (activeTab, storage, scripting)
│   └── icons/                # 16, 48, 128 px PNG icons
├── scripts/
│   ├── build.mjs             # Multi-target Vite build & artifact verification
│   └── generate-icons.mjs    # Zero-dependency PNG icon generator
├── src/
│   ├── types/protocol.ts     # Shared settings, status, capture region, and message types
│   ├── lib/
│   │   ├── constants.ts      # Defaults, Vision provider presets, languages, status copy
│   │   ├── storage.ts        # chrome.storage.local persistence & sanitization
│   │   ├── original-cc.ts    # TextTrack & DOM caption extraction, deduplication
│   │   ├── video-frame.ts    # Capture region math, 64x32 grayscale frame diff, Vision dedupe
│   │   ├── vision.ts         # OpenAI-compatible multimodal Vision API client & parser
│   │   ├── deepseek.ts       # DeepSeek / Vision-fallback text translation client
│   │   └── captions.ts       # Noise filter, mode formatter, rolling state manager
│   ├── background/index.ts   # MV3 service worker (Native CC + Vision API pipeline)
│   ├── content/index.ts      # Native CC monitor, color JPEG capturer & Shadow DOM overlay
│   └── popup/                # Popup UI (provider presets, keys, settings, live status)
└── tests/
    ├── vision.test.ts        # Vision API prompts, multimodal payload, 400 fallback, parser tests
    ├── video-frame.test.ts   # Region clamping, viewport crop, 64x32 diff, dedupe tests
    ├── original-cc.test.ts   # Native CC extraction, Shadow DOM exclusion, deduplication tests
    ├── captions.test.ts      # Caption formatting, noise filtering, and state tests
    ├── deepseek.test.ts      # DeepSeek & Vision text fallback tests
    ├── popup.test.ts         # Popup UI, presets, persistence, and resilience tests
    └── storage.test.ts       # Local settings, API keys, and capture region persistence tests
```

## Troubleshooting

- **Missing Vision API key warning**: Open the popup, choose a Vision provider, and paste your Vision API key. Local `http://localhost` / `http://127.0.0.1` endpoints work without an API key.
- **Subtitle outside the default area**: Click **Adjust Capture Region**, drag/resize the cyan box over the burned-in subtitle text, and click **Done**.
- **Restricted pages**: Chrome blocks content-script injection on `chrome://`, `edge://`, `about:`, and Chrome Web Store pages.
