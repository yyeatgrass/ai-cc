# AI CC — Real-Time Bilingual Closed Captions / 网页视频实时双语字幕插件 (Chrome MV3)

[English](#english) | [简体中文](#简体中文) | [Standalone Chinese README (`README.zh-CN.md`)](./README.zh-CN.md)

---

<a id="english"></a>

## English

**AI CC** is a lean Chrome Manifest V3 extension that delivers real-time translated subtitles on web videos using one unified OpenAI-compatible Vision & Translation API key across two seamless caption sources:

1. **Native Closed Captions (Native CC)**: Detects HTML5 `video.textTracks` and player DOM caption overlays and translates them in real time.
2. **Vision API Burned-in Subtitle Extraction**: When a video has hardcoded/burned-in subtitles (such as bold outlined Japanese, Chinese, or English text) and no native CC track, AI CC samples clean full-color JPEG frames from the video and extracts + translates them in a single streaming Vision API call.

### Features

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

### Install from Prebuilt Binary (Recommended)

1. Go to the [GitHub Releases](https://github.com/yyeatgrass/ai-cc/releases) page and download the latest `ai-cc-v*.zip`.
2. Unzip the archive to a local folder (containing `manifest.json`).
3. Open Chrome and navigate to `chrome://extensions`.
4. Enable **Developer mode** (toggle in the top-right corner).
5. Click **Load unpacked** and select the extracted folder.
6. Pin **AI CC** to your Chrome toolbar for quick access.

### Build from Source

Prerequisites: Node.js 20+ (tested on Node 22), Google Chrome (Manifest V3), and an API key for a supported provider (or a local Ollama/vLLM server).

```bash
npm install
npm run typecheck
npm test
npm run build
npm run package   # creates release/ai-cc-v*.zip + SHA-256 checksum
```

To load your local build in Chrome, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `dist/` folder.

### Usage

1. Open any webpage with a video (YouTube, Bilibili, Coursera, HTML5 `<video>`, etc.).
2. Click the **AI CC** toolbar icon.
3. Choose **Caption Source** (`Auto` by default).
4. Under **Vision & Translation API**, pick your provider preset (**DeepSeek** by default, or **OpenAI**, **Google Gemini**, **OpenRouter**, **Qwen / DashScope**, **SiliconFlow**, or **Custom**) and paste your **API Key**. All settings are auto-saved locally in `chrome.storage.local` (and any previously saved DeepSeek key is migrated automatically).
5. Choose **Caption Mode** (`Translated only` by default — Video Vision omits the redundant burned-in source-language second line unless set to `Cleanup only`), **Source Language** (`Auto-detect` or a specific language like `Japanese`), **Target Language**, and **Font Size**.
6. Click **Start Captions on This Tab**.
   - Click **Adjust Capture Region** in the popup (or hover the caption box and click **Capture region**) to drag/resize the dashed cyan capture box over your video's subtitle area; click **Done** for an immediate frame capture even when paused.
   - Drag the caption overlay anywhere on screen; double-click it (or click **Reset pos**) to snap back to the video bottom.

### Troubleshooting

- **Missing API key warning**: Open the popup, choose a provider (e.g. DeepSeek), and paste your API key. Local `http://localhost` / `http://127.0.0.1` endpoints work without an API key.
- **Subtitle outside the default area**: Click **Adjust Capture Region**, drag/resize the cyan box over the burned-in subtitle text, and click **Done**.
- **Restricted pages**: Chrome blocks content-script injection on `chrome://`, `edge://`, `about:`, and Chrome Web Store pages.

---

<a id="简体中文"></a>

## 简体中文

**AI CC** 是一款轻量级 Chrome Manifest V3 扩展，只需配置一个统一的 OpenAI 兼容视觉与翻译 API Key，即可为网页视频提供低延迟实时翻译字幕，自动覆盖两种字幕来源：

1. **原生字幕（Native CC）**：自动监听 HTML5 `video.textTracks` 与常见视频播放器 DOM 字幕层，实时流式翻译。
2. **视觉识别硬字幕（Video Vision）**：当视频只有烧录在画面里的硬字幕（如日文、中文、英文描边字幕）而没有原生字幕轨时，插件会截取清晰的彩色 JPEG 视频帧，通过单次多模态视觉 API 流式完成识别与翻译。

### 核心特性

- **智能字幕源切换**：
  - **Auto (Native CC + Video Vision)** *(默认)*：优先使用原生字幕；检测不到原生字幕时自动切换为视觉识别硬字幕；若后续出现原生字幕会自动切回。
  - **Native CC only**：仅监听原生字幕轨与播放器 DOM 字幕。
  - **Video Vision (Burned-in Text)**：强制使用视觉 API 识别画面硬字幕。
- **统一单 Key + 常见服务商预设（OpenAI 兼容接口）**：
  - **DeepSeek** *(默认)*（`deepseek-flash`，`https://api.deepseek.com/chat/completions`）
  - **OpenAI**（`gpt-4o-mini`，`https://api.openai.com/v1/chat/completions`）
  - **Google Gemini**（`gemini-2.5-flash`，`https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`）
  - **OpenRouter**（`google/gemini-2.5-flash`，`https://openrouter.ai/api/v1/chat/completions`）
  - **Qwen / DashScope（通义千问）**（`qwen-vl-plus`，`https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions`）
  - **SiliconFlow（硅基流动）**（`Qwen/Qwen2.5-VL-7B-Instruct`，`https://api.siliconflow.cn/v1/chat/completions`）
  - **Custom（自定义 OpenAI 兼容接口）**：可自由填写 Endpoint URL 和模型名（支持自建代理以及无需 API Key 的本地 `http://localhost` / `http://127.0.0.1` Ollama、vLLM 视觉服务）。
- **低延迟流式输出、稳定去重与省流量设计**：
  - 通过 `<canvas>` 直接裁剪彩色 JPEG 字幕区域（最大 768×480，质量 0.72）；遇到跨域受限视频时自动回退到 `chrome.tabs.captureVisibleTab`（仅在浮层与选区重叠时瞬时隐藏浮层）。
  - 默认捕获区域覆盖 `x: 3%..97%`、`y: 35%..99%`，开箱即覆盖居中与底部硬字幕；也可点击 **Adjust Capture Region** 拖动/缩放青色虚线框自定义区域，点击 **Done** 即使在暂停状态也会立即触发一次识别。
  - 播放时每约 300ms 检测一次（标签页截图回退模式下约 550ms），使用快速的 64×32 灰度帧差过滤静止画面；开启 SSE 逐字流式渲染；严格单并发请求队列 + 最新帧合并；通过 `SAME` 短路跳过未变化的字幕，并按归一化源文本缓存翻译结果（兼容轻微 OCR 抖动），保证同一句字幕只翻译一次、不反复闪烁改写。
  - 提示词明确指示模型仅读取画面硬字幕，忽略背景文字、台标、时间戳（如 `1:13`）及播放器控件。
- **极简 MV3 架构**：零运行时依赖，无需下载 WebAssembly，无需 Offscreen Document，也不采集音频。仅申请最小权限：`activeTab`、`storage`、`scripting`。

### 直接安装预编译安装包（推荐）

1. 前往 [GitHub Releases](https://github.com/yyeatgrass/ai-cc/releases) 页面下载最新版本的 `ai-cc-v*.zip`。
2. 将压缩包解压到本地文件夹（确保目录内包含 `manifest.json`）。
3. 在 Chrome 地址栏打开 `chrome://extensions`。
4. 打开右上角的 **开发者模式（Developer mode）**。
5. 点击 **加载已解压的扩展程序（Load unpacked）**，选择刚刚解压出来的文件夹。
6. 建议将 **AI CC** 固定（Pin）到浏览器工具栏方便随时开启。

### 从源码构建

环境要求：Node.js 20+（已在 Node 22 验证）、Google Chrome（支持 Manifest V3），以及任一支持服务商的 API Key（或本地 Ollama / vLLM 视觉服务）。

```bash
npm install
npm run typecheck
npm test
npm run build
npm run package   # 打包生成 release/ai-cc-v*.zip 及 SHA-256 校验文件
```

本地构建完成后，打开 `chrome://extensions` → 开启 **开发者模式** → 点击 **加载已解压的扩展程序** → 选择仓库中的 `dist/` 目录即可。

### 使用说明

1. 打开任意包含视频的网页（如 YouTube、Bilibili、Coursera 或任意 HTML5 `<video>` 页面）。
2. 点击工具栏中的 **AI CC** 图标。
3. 选择 **Caption Source**（默认 `Auto`）。
4. 在 **Vision & Translation API** 中选择服务商预设（默认 **DeepSeek**，也可选 OpenAI、Google Gemini、OpenRouter、Qwen / DashScope、SiliconFlow 或 Custom），粘贴你的 **API Key**。所有配置都会自动保存在本地 `chrome.storage.local`（之前保存的旧版 DeepSeek Key 会自动迁移）。
5. 按需设置 **Caption Mode**（默认 `Translated only`；视觉模式下由于原视频已显示硬字幕，除 `Cleanup only` 外会自动省略重复的原文行）、**Source Language**（`Auto-detect` 或指定语言如 `Japanese`）、**Target Language** 与 **Font Size**。
6. 点击 **Start Captions on This Tab** 开始实时字幕。
   - 点击弹窗中的 **Adjust Capture Region**（或将鼠标悬停在字幕框上点击 **Capture region**），即可拖动/调整青色虚线框精准框住视频字幕区；点击 **Done** 立即识别当前帧。
   - 字幕浮层支持自由拖拽定位；双击字幕框（或点击 **Reset pos**）可恢复默认底部位置。

### 常见问题

- **提示缺少 API Key**：打开插件弹窗，选择对应服务商（如 DeepSeek）并填写 API Key。本地 `http://localhost` / `http://127.0.0.1` 服务无需 API Key。
- **硬字幕不在默认识别区域内**：点击 **Adjust Capture Region**，将青色虚线框拖放到字幕位置并调整大小，点击 **Done** 保存。
- **受限页面无法开启**：Chrome 出于安全策略会禁止扩展向 `chrome://`、`edge://`、`about:` 以及 Chrome 应用商店页面注入脚本。

---

## Project Structure / 项目结构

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
