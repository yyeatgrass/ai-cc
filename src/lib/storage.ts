import type {
  CaptionMode,
  CaptionSource,
  CaptureRegion,
  ExtensionSettings,
  VisionProviderId,
} from '../types/protocol';
import {
  API_KEY_STORAGE_KEY,
  CAPTION_MODES,
  CAPTION_SOURCES,
  CAPTURE_REGION_STORAGE_KEY,
  DEFAULT_CAPTURE_REGION,
  DEFAULT_SETTINGS,
  SOURCE_LANGUAGES,
  STORAGE_KEY,
  VISION_API_KEY_STORAGE_KEY,
  VISION_PROVIDERS,
  getVisionProviderPreset,
} from './constants';
import { clampCaptureRegion } from './video-frame';

const VALID_MODES = new Set<CaptionMode>(CAPTION_MODES.map((m) => m.value));
const VALID_SOURCES = new Set<CaptionSource>(CAPTION_SOURCES.map((s) => s.value));
const VALID_PROVIDERS = new Set<VisionProviderId>(VISION_PROVIDERS.map((p) => p.id));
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
  authoritativeDeepSeekApiKey?: string,
  authoritativeVisionApiKey?: string,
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

  const visionProvider =
    raw?.visionProvider && VALID_PROVIDERS.has(raw.visionProvider)
      ? raw.visionProvider
      : DEFAULT_SETTINGS.visionProvider;

  const preset = getVisionProviderPreset(visionProvider);

  const rawEndpoint =
    typeof raw?.visionEndpoint === 'string' ? raw.visionEndpoint.trim() : '';
  const visionEndpoint =
    rawEndpoint.length > 0
      ? rawEndpoint
      : visionProvider === 'custom'
        ? ''
        : preset.endpoint;

  const rawModel =
    typeof raw?.visionModel === 'string' ? raw.visionModel.trim() : '';
  const visionModel =
    rawModel.length > 0
      ? rawModel
      : visionProvider === 'custom'
        ? ''
        : preset.defaultModel;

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
    typeof authoritativeDeepSeekApiKey === 'string'
      ? authoritativeDeepSeekApiKey.trim()
      : typeof raw?.deepseekApiKey === 'string'
        ? raw.deepseekApiKey.trim()
        : '';

  const visionApiKey =
    typeof authoritativeVisionApiKey === 'string'
      ? authoritativeVisionApiKey.trim()
      : typeof raw?.visionApiKey === 'string'
        ? raw.visionApiKey.trim()
        : '';

  return {
    deepseekApiKey,
    visionProvider,
    visionApiKey,
    visionEndpoint,
    visionModel,
    captionSource,
    sourceLanguage,
    targetLanguage,
    captionMode,
    fontSize,
  };
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const storageArea = chrome.storage.local;
  const state = getStorageState(storageArea);
  const result = await storageArea.get([
    STORAGE_KEY,
    API_KEY_STORAGE_KEY,
    VISION_API_KEY_STORAGE_KEY,
  ]);
  const rawSettings = result[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
  const storedDeepSeekKey =
    typeof result[API_KEY_STORAGE_KEY] === 'string'
      ? (result[API_KEY_STORAGE_KEY] as string)
      : undefined;
  const storedVisionKey =
    typeof result[VISION_API_KEY_STORAGE_KEY] === 'string'
      ? (result[VISION_API_KEY_STORAGE_KEY] as string)
      : undefined;
  const settings = sanitizeSettings(rawSettings, storedDeepSeekKey, storedVisionKey);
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
      [VISION_API_KEY_STORAGE_KEY]: next.visionApiKey,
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
  const immediateKeyPatch: Record<string, string> = {};
  if (typeof partial.deepseekApiKey === 'string') {
    immediateKeyPatch[API_KEY_STORAGE_KEY] = partial.deepseekApiKey.trim();
  }
  if (typeof partial.visionApiKey === 'string') {
    immediateKeyPatch[VISION_API_KEY_STORAGE_KEY] = partial.visionApiKey.trim();
  }
  const immediateKeyWrite =
    Object.keys(immediateKeyPatch).length > 0
      ? storageArea.set(immediateKeyPatch)
      : undefined;

  state.pendingColdWrites++;

  const task = state.writeQueue
    .then(async () => {
      if (immediateKeyWrite) {
        await immediateKeyWrite;
      }
      const result = await storageArea.get([
        STORAGE_KEY,
        API_KEY_STORAGE_KEY,
        VISION_API_KEY_STORAGE_KEY,
      ]);
      const rawSettings = result[STORAGE_KEY] as Partial<ExtensionSettings> | undefined;
      const storedDeepSeekKey =
        typeof result[API_KEY_STORAGE_KEY] === 'string'
          ? (result[API_KEY_STORAGE_KEY] as string)
          : undefined;
      const storedVisionKey =
        typeof result[VISION_API_KEY_STORAGE_KEY] === 'string'
          ? (result[VISION_API_KEY_STORAGE_KEY] as string)
          : undefined;
      const current = sanitizeSettings(rawSettings, storedDeepSeekKey, storedVisionKey);
      const next = sanitizeSettings({ ...current, ...partial });
      await storageArea.set({
        [STORAGE_KEY]: next,
        [API_KEY_STORAGE_KEY]: next.deepseekApiKey,
        [VISION_API_KEY_STORAGE_KEY]: next.visionApiKey,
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

export function saveVisionApiKey(apiKey: string): Promise<ExtensionSettings> {
  return saveSettings({ visionApiKey: apiKey });
}

export async function loadCaptureRegion(): Promise<CaptureRegion> {
  const result = await chrome.storage.local.get([CAPTURE_REGION_STORAGE_KEY]);
  const raw = result[CAPTURE_REGION_STORAGE_KEY] as Partial<CaptureRegion> | undefined;
  return clampCaptureRegion(raw);
}

export async function saveCaptureRegion(
  region: Partial<CaptureRegion>,
): Promise<CaptureRegion> {
  const safe = clampCaptureRegion(region);
  await chrome.storage.local.set({ [CAPTURE_REGION_STORAGE_KEY]: safe });
  return safe;
}

export async function resetCaptureRegion(): Promise<CaptureRegion> {
  return saveCaptureRegion(DEFAULT_CAPTURE_REGION);
}
