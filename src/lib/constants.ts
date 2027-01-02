import type { CaptionMode, ExtensionSettings, WhisperModelId } from '../types/protocol';

export const DEEPSEEK_API_URL = 'https://api.deepseek.com/chat/completions';
export const DEEPSEEK_MODEL = 'deepseek-chat';
export const WHISPER_SAMPLE_RATE = 16_000;

export const STORAGE_KEY = 'aiCcSettings';
export const API_KEY_STORAGE_KEY = 'aiCcDeepSeekApiKey';

export const DEFAULT_SETTINGS: ExtensionSettings = {
  deepseekApiKey: '',
  sourceLanguage: 'auto',
  targetLanguage: 'zh-CN',
  captionMode: 'bilingual',
  whisperModel: 'Xenova/whisper-tiny',
  fontSize: 20,
};

export interface LanguageOption {
  code: string;
  label: string;
  promptName: string;
}

export interface SourceLanguageOption extends LanguageOption {
  whisperLanguage?: string;
}

export const SOURCE_LANGUAGES: readonly SourceLanguageOption[] = [
  { code: 'auto', label: 'Auto-detect', promptName: 'Auto-detect' },
  { code: 'en', label: 'English', promptName: 'English', whisperLanguage: 'english' },
  { code: 'zh', label: 'Chinese (中文)', promptName: 'Chinese', whisperLanguage: 'chinese' },
  { code: 'ja', label: 'Japanese (日本語)', promptName: 'Japanese', whisperLanguage: 'japanese' },
  { code: 'ko', label: 'Korean (한국어)', promptName: 'Korean', whisperLanguage: 'korean' },
  { code: 'es', label: 'Spanish (Español)', promptName: 'Spanish', whisperLanguage: 'spanish' },
  { code: 'fr', label: 'French (Français)', promptName: 'French', whisperLanguage: 'french' },
  { code: 'de', label: 'German (Deutsch)', promptName: 'German', whisperLanguage: 'german' },
  { code: 'pt', label: 'Portuguese (Português)', promptName: 'Portuguese', whisperLanguage: 'portuguese' },
  { code: 'ru', label: 'Russian (Русский)', promptName: 'Russian', whisperLanguage: 'russian' },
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

export interface ModelOption {
  id: WhisperModelId;
  label: string;
  description: string;
}

export const WHISPER_MODELS: readonly ModelOption[] = [
  {
    id: 'Xenova/whisper-tiny',
    label: 'whisper-tiny (Multilingual, fastest)',
    description: '~40 MB quantized, lowest latency',
  },
  {
    id: 'Xenova/whisper-tiny.en',
    label: 'whisper-tiny.en (English only, fastest)',
    description: '~40 MB quantized, better English accuracy than multilingual tiny',
  },
  {
    id: 'Xenova/whisper-base',
    label: 'whisper-base (Multilingual, balanced)',
    description: '~75 MB quantized, improved multilingual accuracy',
  },
  {
    id: 'Xenova/whisper-base.en',
    label: 'whisper-base.en (English only, balanced)',
    description: '~75 MB quantized, crisp English recognition',
  },
  {
    id: 'Xenova/whisper-small',
    label: 'whisper-small (Multilingual, highest accuracy)',
    description: '~240 MB quantized, heavier CPU usage',
  },
];

export const CAPTION_MODES: readonly { value: CaptionMode; label: string }[] = [
  { value: 'bilingual', label: 'Bilingual (Cleaned + Translated)' },
  { value: 'translated_only', label: 'Translated only' },
  { value: 'cleanup_only', label: 'Cleanup only (Original language)' },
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

export function getWhisperLanguage(code: string | undefined): string | undefined {
  const trimmed = code?.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto') {
    return undefined;
  }
  const exact = SOURCE_LANGUAGES.find((lang) => lang.code.toLowerCase() === trimmed);
  if (exact?.whisperLanguage) {
    return exact.whisperLanguage;
  }
  const base = trimmed.split(/[-_]/)[0];
  const baseMatch = SOURCE_LANGUAGES.find((lang) => lang.code.toLowerCase() === base);
  return baseMatch?.whisperLanguage ?? base;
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
