import type { CaptionMode, ExtensionSettings, WhisperModelId } from '../types/protocol';
import { CAPTION_MODES, DEFAULT_SETTINGS, STORAGE_KEY, WHISPER_MODELS } from './constants';

const VALID_MODES = new Set<CaptionMode>(CAPTION_MODES.map((m) => m.value));
const VALID_MODELS = new Set<WhisperModelId>(WHISPER_MODELS.map((m) => m.id));

export function sanitizeSettings(raw: Partial<ExtensionSettings> | undefined): ExtensionSettings {
  const fontSize =
    typeof raw?.fontSize === 'number' && Number.isFinite(raw.fontSize)
      ? Math.min(36, Math.max(12, Math.round(raw.fontSize)))
      : DEFAULT_SETTINGS.fontSize;

  const captionMode =
    raw?.captionMode && VALID_MODES.has(raw.captionMode)
      ? raw.captionMode
      : DEFAULT_SETTINGS.captionMode;

  const whisperModel =
    raw?.whisperModel && VALID_MODELS.has(raw.whisperModel)
      ? raw.whisperModel
      : DEFAULT_SETTINGS.whisperModel;

  const targetLanguage =
    typeof raw?.targetLanguage === 'string' && raw.targetLanguage.trim().length > 0
      ? raw.targetLanguage.trim()
      : DEFAULT_SETTINGS.targetLanguage;

  const deepseekApiKey =
    typeof raw?.deepseekApiKey === 'string' ? raw.deepseekApiKey.trim() : '';

  return {
    deepseekApiKey,
    targetLanguage,
    captionMode,
    whisperModel,
    fontSize,
  };
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  return sanitizeSettings(result[STORAGE_KEY] as Partial<ExtensionSettings> | undefined);
}

export async function saveSettings(
  partial: Partial<ExtensionSettings>,
): Promise<ExtensionSettings> {
  const current = await loadSettings();
  const next = sanitizeSettings({ ...current, ...partial });
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}
