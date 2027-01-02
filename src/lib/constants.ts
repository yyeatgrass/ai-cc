import type {
  CaptionMode,
  CaptionSource,
  CaptureRegion,
  ExtensionSettings,
  VisionProviderId,
} from '../types/protocol';

export const DEEPSEEK_API_URL = 'https://api.deepseek.com/chat/completions';
export const DEEPSEEK_MODEL = 'deepseek-chat';
export const DEEPSEEK_VISION_MODEL = 'deepseek-flash';

export const STORAGE_KEY = 'aiCcSettings';
/** Legacy DeepSeek key slot, read once for automatic migration into `VISION_API_KEY_STORAGE_KEY`. */
export const API_KEY_STORAGE_KEY = 'aiCcDeepSeekApiKey';
export const VISION_API_KEY_STORAGE_KEY = 'aiCcVisionApiKey';
export const CAPTURE_REGION_STORAGE_KEY = 'aiCcCaptureRegion';

export const STATUS_READY = 'Ready';
export const STATUS_CHECKING = 'Checking for native captions…';
export const STATUS_LISTENING = 'Listening (Native CC)';
export const STATUS_WAITING = 'Waiting for native captions… (enable CC on the video)';
export const STATUS_VISION_ACTIVE = 'Reading Video Text (Vision API)';
export const STATUS_VISION_MISSING_KEY =
  'Add an API key in popup to read burned-in video text';

/**
 * Default normalized capture region (`x: 0.03..0.97`, `y: 0.35..0.99`).
 * Covers both centered hardcoded subtitles and bottom hardcoded subtitles out of the box.
 */
export const DEFAULT_CAPTURE_REGION: CaptureRegion = {
  x: 0.03,
  y: 0.35,
  width: 0.94,
  height: 0.64,
};

export interface VisionProviderPreset {
  id: VisionProviderId;
  label: string;
  endpoint: string;
  defaultModel: string;
}

export const VISION_PROVIDERS: readonly VisionProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    endpoint: DEEPSEEK_API_URL,
    defaultModel: DEEPSEEK_VISION_MODEL,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    defaultModel: 'gemini-2.5-flash',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModel: 'google/gemini-2.5-flash',
  },
  {
    id: 'dashscope',
    label: 'Qwen / DashScope',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    defaultModel: 'qwen-vl-plus',
  },
  {
    id: 'siliconflow',
    label: 'SiliconFlow',
    endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
    defaultModel: 'Qwen/Qwen2.5-VL-7B-Instruct',
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    endpoint: '',
    defaultModel: '',
  },
];

export function getVisionProviderPreset(providerId: VisionProviderId): VisionProviderPreset {
  return (
    VISION_PROVIDERS.find((p) => p.id === providerId) ?? VISION_PROVIDERS[0]
  );
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  visionProvider: 'deepseek',
  visionApiKey: '',
  visionEndpoint: VISION_PROVIDERS[0].endpoint,
  visionModel: VISION_PROVIDERS[0].defaultModel,
  captionSource: 'auto',
  sourceLanguage: 'auto',
  targetLanguage: 'zh-CN',
  captionMode: 'translated_only',
  fontSize: 20,
};

export interface LanguageOption {
  code: string;
  label: string;
  promptName: string;
}

export const SOURCE_LANGUAGES: readonly LanguageOption[] = [
  { code: 'auto', label: 'Auto-detect', promptName: 'Auto-detect' },
  { code: 'en', label: 'English', promptName: 'English' },
  { code: 'zh', label: 'Chinese (中文)', promptName: 'Chinese' },
  { code: 'ja', label: 'Japanese (日本語)', promptName: 'Japanese' },
  { code: 'ko', label: 'Korean (한국어)', promptName: 'Korean' },
  { code: 'es', label: 'Spanish (Español)', promptName: 'Spanish' },
  { code: 'fr', label: 'French (Français)', promptName: 'French' },
  { code: 'de', label: 'German (Deutsch)', promptName: 'German' },
  { code: 'pt', label: 'Portuguese (Português)', promptName: 'Portuguese' },
  { code: 'ru', label: 'Russian (Русский)', promptName: 'Russian' },
];

export const TARGET_LANGUAGES: readonly LanguageOption[] = [
  { code: 'zh-CN', label: 'Simplified Chinese (简体中文)', promptName: 'Simplified Chinese' },
  { code: 'zh-TW', label: 'Traditional Chinese (繁體中文)', promptName: 'Traditional Chinese' },
  { code: 'en', label: 'English', promptName: 'English' },
  { code: 'ja', label: 'Japanese (日本語)', promptName: 'Japanese' },
  { code: 'ko', label: 'Korean (한국어)', promptName: 'Korean' },
  { code: 'es', label: 'Spanish (Español)', promptName: 'Spanish' },
  { code: 'fr', label: 'French (Français)', promptName: 'French' },
  { code: 'de', label: 'German (Deutsch)', promptName: 'German' },
];

export const CAPTION_MODES: readonly { value: CaptionMode; label: string }[] = [
  { value: 'translated_only', label: 'Translated only' },
  { value: 'bilingual', label: 'Bilingual (Original + Translated)' },
  { value: 'cleanup_only', label: 'Cleanup only (Original language)' },
];

export const CAPTION_SOURCES: readonly { value: CaptionSource; label: string }[] = [
  { value: 'auto', label: 'Auto (Native CC + Video Vision)' },
  { value: 'native_cc', label: 'Native CC only' },
  { value: 'video_vision', label: 'Video Vision (Burned-in Text)' },
];

export function getLanguagePromptName(code: string): string {
  const match = TARGET_LANGUAGES.find((lang) => lang.code === code);
  return match ? match.promptName : code;
}

export function getSourceLanguagePromptName(code: string | undefined): string | undefined {
  const trimmed = code?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') {
    return undefined;
  }
  const match = SOURCE_LANGUAGES.find(
    (lang) => lang.code.toLowerCase() === trimmed.toLowerCase(),
  );
  return match ? match.promptName : trimmed;
}

export function matchesLanguageTag(
  trackLanguage: string | undefined,
  preferredSourceLanguage: string | undefined,
): boolean {
  const preferred = preferredSourceLanguage?.trim().toLowerCase();
  const track = trackLanguage?.trim().toLowerCase();
  if (!preferred || preferred === 'auto' || !track) {
    return false;
  }
  if (track === preferred) {
    return true;
  }
  const preferredBase = preferred.split(/[-_]/)[0];
  const trackBase = track.split(/[-_]/)[0];
  return preferredBase.length > 0 && trackBase === preferredBase;
}
