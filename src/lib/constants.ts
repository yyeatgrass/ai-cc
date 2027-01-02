import type {
  CaptionMode,
  CaptionSource,
  ExtensionSettings,
  OcrRegion,
} from '../types/protocol';

export const DEEPSEEK_API_URL = 'https://api.deepseek.com/chat/completions';
export const DEEPSEEK_MODEL = 'deepseek-chat';

export const TESSDATA_LANG_PATH = 'https://tessdata.projectnaptha.com/4.0.0_fast';

export const STORAGE_KEY = 'aiCcSettings';
export const API_KEY_STORAGE_KEY = 'aiCcDeepSeekApiKey';
export const OCR_REGION_STORAGE_KEY = 'aiCcOcrRegion';

export const STATUS_READY = 'Ready';
export const STATUS_CHECKING = 'Checking for captions…';
export const STATUS_LISTENING = 'Listening (Native CC)';
export const STATUS_WAITING = 'Waiting for native captions… (enable CC on the video)';

export const DEFAULT_OCR_REGION: OcrRegion = {
  x: 0.08,
  y: 0.72,
  width: 0.84,
  height: 0.22,
};

export const DEFAULT_SETTINGS: ExtensionSettings = {
  deepseekApiKey: '',
  sourceLanguage: 'auto',
  targetLanguage: 'zh-CN',
  captionMode: 'bilingual',
  captionSource: 'auto',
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
  { value: 'bilingual', label: 'Bilingual (Cleaned + Translated)' },
  { value: 'translated_only', label: 'Translated only' },
  { value: 'cleanup_only', label: 'Cleanup only (Original language)' },
];

export const CAPTION_SOURCES: readonly { value: CaptionSource; label: string }[] = [
  { value: 'auto', label: 'Auto (Native CC + Video OCR)' },
  { value: 'native_cc', label: 'Native CC only' },
  { value: 'video_ocr', label: 'Video OCR (Burned-in Text)' },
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
