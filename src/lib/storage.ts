import type { CaptionMode, ExtensionSettings, WhisperModelId } from '../types/protocol';
import {
  API_KEY_STORAGE_KEY,
  CAPTION_MODES,
  DEFAULT_SETTINGS,
  SOURCE_LANGUAGES,
  STORAGE_KEY,
  WHISPER_MODELS,
} from './constants';

const VALID_MODES = new Set<CaptionMode>(CAPTION_MODES.map((m) => m.value));
const VALID_MODELS = new Set<WhisperModelId>(WHISPER_MODELS.map((m) => m.id));
const VALID_SOURCE_LANGUAGES = new Set<string>(SOURCE_LANGUAGES.map((l) => l.code));

let writeQueue: Promise<unknown> = Promise.resolve();

export function sanitizeSettings(
  raw: Partial<ExtensionSettings> | undefined,
  authoritativeApiKey?: string,
): ExtensionSettings {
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

  const rawSourceLang =
    typeof raw?.sourceLanguage === 'string' ? raw.sourceLanguage.trim() : '';
  const sourceLanguage =
    rawSourceLang.length > 0 && VALID_SOURCE_LANGUAGES.has(rawSourceLang)
      ? rawSourceLang
      : DEFAULT_SETTINGS.sourceLanguage;

  const targetLanguage =
    typeof raw?.targetLanguage === 'string' && raw.targetLanguage.trim().length > 0
      ? raw.targetLanguage.trim()
      : DEFAULT_SETTINGS.targetLanguage;

  const deepseekApiKey =
    typeof authoritativeApiKey === 'string'
      ? authoritativeApiKey.trim()
      : typeof raw?.deepseekApiKey === 'string'
        ? raw.deepseekApiKey.trim()
        : '';

  return {
    deepseekApiKey,
    sourceLanguage,
    targetLanguage,
    captionMode,
    whisperModel,
    fontSize,
  };
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const result = await chrome.storage.local.get([STORAGE_KEY, API_KEY_STORAGE_KEY]);
  const rawSettings = result[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
  const storedApiKey =
    typeof result[API_KEY_STORAGE_KEY] === 'string'
      ? (result[API_KEY_STORAGE_KEY] as string)
      : undefined;
  return sanitizeSettings(rawSettings, storedApiKey);
}

/**
 * Persists a partial settings update into chrome.storage.local.
 * Serializes concurrent read-modify-write calls so rapid edits (e.g. pasting an API key
 * while toggling another option) never clobber one another.
 */
export function saveSettings(
  partial: Partial<ExtensionSettings>,
): Promise<ExtensionSettings> {
  // If an API key update is included, immediately issue a direct storage.local.set call
  // without waiting for an extra get() round-trip so the key survives sudden popup closure.
  const immediateKeyWrite =
    typeof partial.deepseekApiKey === 'string'
      ? chrome.storage.local.set({
          [API_KEY_STORAGE_KEY]: partial.deepseekApiKey.trim(),
        })
      : undefined;

  const task = writeQueue.then(async () => {
    if (immediateKeyWrite) {
      await immediateKeyWrite;
    }
    const current = await loadSettings();
    const next = sanitizeSettings({ ...current, ...partial });
    await chrome.storage.local.set({
      [STORAGE_KEY]: next,
      [API_KEY_STORAGE_KEY]: next.deepseekApiKey,
    });
    return next;
  });

  writeQueue = task.catch(() => {
    // Keep the write queue usable even if an individual storage write fails
  });

  return task;
}

export function saveApiKey(apiKey: string): Promise<ExtensionSettings> {
  return saveSettings({ deepseekApiKey: apiKey });
}
