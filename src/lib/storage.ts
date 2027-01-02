import type {
  CaptionMode,
  CaptionSource,
  ExtensionSettings,
  OcrRegion,
} from '../types/protocol';
import {
  API_KEY_STORAGE_KEY,
  CAPTION_MODES,
  CAPTION_SOURCES,
  DEFAULT_OCR_REGION,
  DEFAULT_SETTINGS,
  OCR_REGION_STORAGE_KEY,
  SOURCE_LANGUAGES,
  STORAGE_KEY,
} from './constants';
import { clampOcrRegion } from './video-ocr';

const VALID_MODES = new Set<CaptionMode>(CAPTION_MODES.map((m) => m.value));
const VALID_SOURCES = new Set<CaptionSource>(CAPTION_SOURCES.map((s) => s.value));
const SOURCE_LANGUAGE_BY_LOWER = new Map<string, string>(
  SOURCE_LANGUAGES.map((l) => [l.code.toLowerCase(), l.code]),
);

interface StorageState {
  writeQueue: Promise<unknown>;
  cachedSettings: ExtensionSettings | null;
  pendingColdWrites: number;
}

const storageStates = new WeakMap<object, StorageState>();

function getStorageState(storageArea: object): StorageState {
  let state = storageStates.get(storageArea);
  if (!state) {
    state = {
      writeQueue: Promise.resolve(),
      cachedSettings: null,
      pendingColdWrites: 0,
    };
    storageStates.set(storageArea, state);
  }
  return state;
}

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

  const captionSource =
    raw?.captionSource && VALID_SOURCES.has(raw.captionSource)
      ? raw.captionSource
      : DEFAULT_SETTINGS.captionSource;

  const rawSourceLang =
    typeof raw?.sourceLanguage === 'string' ? raw.sourceLanguage.trim() : '';
  const canonicalSourceLang = rawSourceLang
    ? SOURCE_LANGUAGE_BY_LOWER.get(rawSourceLang.toLowerCase())
    : undefined;
  const sourceLanguage = canonicalSourceLang ?? DEFAULT_SETTINGS.sourceLanguage;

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
    captionSource,
    fontSize,
  };
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const storageArea = chrome.storage.local;
  const state = getStorageState(storageArea);
  const result = await storageArea.get([STORAGE_KEY, API_KEY_STORAGE_KEY]);
  const rawSettings = result[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
  const storedApiKey =
    typeof result[API_KEY_STORAGE_KEY] === 'string'
      ? (result[API_KEY_STORAGE_KEY] as string)
      : undefined;
  const settings = sanitizeSettings(rawSettings, storedApiKey);
  if (state.pendingColdWrites === 0) {
    state.cachedSettings = settings;
  }
  return settings;
}

/**
 * Persists a partial settings update into chrome.storage.local.
 * When settings are already loaded for this storage instance, issues chrome.storage.local.set
 * immediately on the same tick so edits (e.g. choosing source language or pasting an API key)
 * survive sudden popup closure without an extra get() round-trip.
 */
export function saveSettings(
  partial: Partial<ExtensionSettings>,
): Promise<ExtensionSettings> {
  const storageArea = chrome.storage.local;
  const state = getStorageState(storageArea);

  if (state.cachedSettings && state.pendingColdWrites === 0) {
    const next = sanitizeSettings({ ...state.cachedSettings, ...partial });
    state.cachedSettings = next;

    const immediateWrite = storageArea.set({
      [STORAGE_KEY]: next,
      [API_KEY_STORAGE_KEY]: next.deepseekApiKey,
    });

    const task = state.writeQueue
      .then(() => immediateWrite)
      .then(
        () => next,
        (err) => {
          state.cachedSettings = null;
          throw err;
        },
      );

    state.writeQueue = task.catch(() => {
      // Keep the write queue usable even if an individual storage write fails
    });

    return task;
  }

  // Cold-write path: serialize read-modify-write so concurrent initial edits never clobber one another.
  const immediateKeyWrite =
    typeof partial.deepseekApiKey === 'string'
      ? storageArea.set({
          [API_KEY_STORAGE_KEY]: partial.deepseekApiKey.trim(),
        })
      : undefined;

  state.pendingColdWrites++;

  const task = state.writeQueue
    .then(async () => {
      if (immediateKeyWrite) {
        await immediateKeyWrite;
      }
      const result = await storageArea.get([STORAGE_KEY, API_KEY_STORAGE_KEY]);
      const rawSettings = result[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
      const storedApiKey =
        typeof result[API_KEY_STORAGE_KEY] === 'string'
          ? (result[API_KEY_STORAGE_KEY] as string)
          : undefined;
      const current = sanitizeSettings(rawSettings, storedApiKey);
      const next = sanitizeSettings({ ...current, ...partial });
      await storageArea.set({
        [STORAGE_KEY]: next,
        [API_KEY_STORAGE_KEY]: next.deepseekApiKey,
      });
      state.cachedSettings = next;
      return next;
    })
    .finally(() => {
      state.pendingColdWrites--;
    });

  state.writeQueue = task.catch(() => {
    // Keep the write queue usable even if an individual storage write fails
  });

  return task;
}

export function saveApiKey(apiKey: string): Promise<ExtensionSettings> {
  return saveSettings({ deepseekApiKey: apiKey });
}

export async function loadOcrRegion(): Promise<OcrRegion> {
  const result = await chrome.storage.local.get([OCR_REGION_STORAGE_KEY]);
  const raw = result[OCR_REGION_STORAGE_KEY] as Partial<OcrRegion> | undefined;
  return clampOcrRegion(raw);
}

export async function saveOcrRegion(region: Partial<OcrRegion>): Promise<OcrRegion> {
  const clean = clampOcrRegion(region);
  await chrome.storage.local.set({ [OCR_REGION_STORAGE_KEY]: clean });
  return clean;
}

export async function resetOcrRegion(): Promise<OcrRegion> {
  return saveOcrRegion(DEFAULT_OCR_REGION);
}
