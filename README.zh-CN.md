# AI CC — 网页视频实时双语字幕插件（Chrome MV3）

[English](./README.md) | 简体中文

**AI CC** 是一款轻量级 Chrome Manifest V3 扩展，只需配置一个统一的 OpenAI 兼容视觉与翻译 API Key，即可为网页视频提供低延迟实时翻译字幕，自动覆盖两种字幕来源：

1. **原生字幕（Native CC）**：自动监听 HTML5 `video.textTracks` 与常见视频播放器 DOM 字幕层，实时流式翻译。
2. **视觉识别硬字幕（Video Vision）**：当视频只有烧录在画面里的硬字幕（如日文、中文、英文描边字幕）而没有原生字幕轨时，插件会截取清晰的彩色 JPEG 视频帧，通过单次多模态视觉 API 流式完成识别与翻译。

## 核心特性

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

## 直接安装预编译安装包（推荐）

1. 前往 [GitHub Releases](https://github.com/yyeatgrass/ai-cc/releases) 页面下载最新版本的 `ai-cc-v*.zip`。
2. 将压缩包解压到本地文件夹（确保目录内包含 `manifest.json`）。
3. 在 Chrome 地址栏打开 `chrome://extensions`。
4. 打开右上角的 **开发者模式（Developer mode）**。
5. 点击 **加载已解压的扩展程序（Load unpacked）**，选择刚刚解压出来的文件夹。
6. 建议将 **AI CC** 固定（Pin）到浏览器工具栏方便随时开启。

## 从源码构建

### 环境要求

- Node.js 20+（已在 Node 22 验证）
- Google Chrome（支持 Manifest V3）
- DeepSeek、OpenAI、Google Gemini、OpenRouter、通义千问 / DashScope、硅基流动 API Key，或本地运行的 Ollama / vLLM 视觉服务。

### 构建、测试与打包

安装依赖：

```bash
npm install
```

运行类型检查、单元测试与生产构建：

```bash
npm run typecheck
npm test
npm run build
```

打包可直接分发的 `.zip` 安装包（输出至 `release/`）：

```bash
npm run package
```

生产构建产物位于 `dist/` 目录：
- `dist/manifest.json`
- `dist/background.js`（MV3 Service Worker）
- `dist/content.js`（自包含 IIFE：原生字幕监听、彩色 JPEG 帧捕获与 Shadow DOM 字幕浮层）
- `dist/popup.html`、`dist/popup.js`、`dist/assets/*`、`dist/chunks/*`
- `dist/icons/*`（16、48、128 px 图标）

本地构建完成后，打开 `chrome://extensions` → 开启 **开发者模式** → 点击 **加载已解压的扩展程序** → 选择仓库中的 `dist/` 目录即可。

## 使用说明

1. 打开任意包含视频的网页（如 YouTube、Bilibili、Coursera 或任意 HTML5 `<video>` 页面）。
2. 点击工具栏中的 **AI CC** 图标。
3. 选择 **Caption Source**（默认 `Auto`）。
4. 在 **Vision & Translation API** 中选择服务商预设（默认 **DeepSeek**，也可选 OpenAI、Google Gemini、OpenRouter、Qwen / DashScope、SiliconFlow 或 Custom），粘贴你的 **API Key**。所有配置都会自动保存在本地 `chrome.storage.local`（之前保存的旧版 DeepSeek Key 会自动迁移）。
5. 按需设置 **Caption Mode**（默认 `Translated only`；视觉模式下由于原视频已显示硬字幕，除 `Cleanup only` 外会自动省略重复的原文行）、**Source Language**（`Auto-detect` 或指定语言如 `Japanese`）、**Target Language** 与 **Font Size**。
6. 点击 **Start Captions on This Tab** 开始实时字幕。
   - 点击弹窗中的 **Adjust Capture Region**（或将鼠标悬停在字幕框上点击 **Capture region**），即可拖动/调整青色虚线框精准框住视频字幕区；点击 **Done** 立即识别当前帧。
   - 字幕浮层支持自由拖拽定位；双击字幕框（或点击 **Reset pos**）可恢复默认底部位置。

## 项目结构

```text
├── .github/workflows/
│   └── release.yml           # 打标签自动构建并发布 Chrome 扩展 zip 的工作流
├── public/
│   ├── manifest.json         # Chrome MV3 清单（activeTab、storage、scripting）
│   └── icons/                # 16、48、128 px PNG 图标
├── scripts/
│   ├── build.mjs             # 多目标 Vite 构建与产物校验
│   ├── package.mjs           # 构建 dist/ 并打包 release/ai-cc-v*.zip 与 SHA-256
│   └── generate-icons.mjs    # 零依赖 PNG 图标生成脚本
├── src/
│   ├── types/protocol.ts     # 配置、状态、捕获区域与消息协议类型定义
│   ├── lib/
│   │   ├── constants.ts      # 默认值、视觉服务商预设、语言列表与状态文案
│   │   ├── storage.ts        # chrome.storage.local 持久化与旧 Key 自动迁移
│   │   ├── sse.ts            # 支持中断的 OpenAI 兼容 SSE 流读取器
│   │   ├── original-cc.ts    # TextTrack 与 DOM 字幕提取及去重
│   │   ├── video-frame.ts    # 区域裁剪计算、64x32 帧差、源文本去重与 LRU 缓存
│   │   ├── vision.ts         # OpenAI 兼容多模态视觉客户端与 S:/T:/SAME 解析器
│   │   ├── deepseek.ts       # 原生字幕纯文本翻译客户端
│   │   └── captions.ts       # 噪声过滤、显示模式格式化与上下文状态管理
│   ├── background/index.ts   # MV3 Service Worker（原生字幕 + 视觉 API 调度管线）
│   ├── content/index.ts      # 原生字幕监听、彩色 JPEG 帧捕获与 Shadow DOM 浮层
│   └── popup/                # 扩展弹窗 UI（统一预设、API Key、参数配置与状态）
└── tests/
    ├── vision.test.ts        # 视觉提示词、SSE 流式、SAME/S:/T: 解析单元测试
    ├── video-frame.test.ts   # 区域裁剪、64x32 帧差、去重与翻译缓存单元测试
    ├── original-cc.test.ts   # 原生字幕提取、Shadow DOM 排除与去重单元测试
    ├── captions.test.ts      # 字幕格式化、噪声过滤与状态管理单元测试
    ├── deepseek.test.ts      # 原生字幕文本翻译单元测试
    ├── popup.test.ts         # 弹窗 UI、预设与持久化单元测试
    └── storage.test.ts       # 本地存储、统一 Key、旧版迁移与区域保存单元测试
```

## 常见问题

- **提示缺少 API Key**：打开插件弹窗，选择对应服务商（如 DeepSeek）并填写 API Key。本地 `http://localhost` / `http://127.0.0.1` 服务无需 API Key。
- **硬字幕不在默认识别区域内**：点击 **Adjust Capture Region**，将青色虚线框拖放到字幕位置并调整大小，点击 **Done** 保存。
- **受限页面无法开启**：Chrome 出于安全策略会禁止扩展向 `chrome://`、`edge://`、`about:` 以及 Chrome 应用商店页面注入脚本。
