import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_KEY_STORAGE_KEY,
  DEFAULT_CAPTURE_REGION,
  DEFAULT_SETTINGS,
  STORAGE_KEY,
  VISION_API_KEY_STORAGE_KEY,
  getSourceLanguagePromptName,
  matchesLanguageTag,
} from '../src/lib/constants';
import {
  loadCaptureRegion,
  loadSettings,
  resetCaptureRegion,
  sanitizeSettings,
  saveApiKey,
  saveCaptureRegion,
  saveSettings,
  saveVisionApiKey,
} from '../src/lib/storage';

function createMockLocalStorage(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));

  const local = {
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown>) => {
      if (!keys) {
        return Object.fromEntries(store.entries());
      }
      if (typeof keys === 'string') {
        return store.has(keys) ? { [keys]: store.get(keys) } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (store.has(k)) out[k] = store.get(k);
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, def] of Object.entries(keys)) {
        out[k] = store.has(k) ? store.get(k) : def;
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    }),
  };

  return { store, local };
}

describe('settings, API keys & capture region persistence (chrome.storage.local)', () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  beforeEach(() => {
    const { local } = createMockLocalStorage();
    (globalThis as { chrome?: unknown }).chrome = {
      storage: { local },
    };
  });

  afterEach(() => {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  });

  it('persists deepseekApiKey, visionApiKey, provider preset, and sourceLanguage across reloads', async () => {
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);

    await saveApiKey('  sk-live-secret-12345  ');
    await saveVisionApiKey('  AIza-vision-secret  ');
    await saveSettings({
      visionProvider: 'gemini',
      visionEndpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      visionModel: 'gemini-2.5-flash',
      captionSource: 'video_vision',
      sourceLanguage: 'ja',
      targetLanguage: 'en',
      fontSize: 24,
    });

    const reloaded = await loadSettings();
    expect(reloaded.deepseekApiKey).toBe('sk-live-secret-12345');
    expect(reloaded.visionApiKey).toBe('AIza-vision-secret');
    expect(reloaded.visionProvider).toBe('gemini');
    expect(reloaded.visionModel).toBe('gemini-2.5-flash');
    expect(reloaded.captionSource).toBe('video_vision');
    expect(reloaded.sourceLanguage).toBe('ja');
    expect(reloaded.targetLanguage).toBe('en');
    expect(reloaded.fontSize).toBe(24);
  });

  it('does not lose API keys when concurrent saves happen simultaneously', async () => {
    await Promise.all([
      saveApiKey('sk-concurrent-key'),
      saveVisionApiKey('sk-vision-concurrent'),
      saveSettings({ sourceLanguage: 'en' }),
      saveSettings({ targetLanguage: 'zh-TW' }),
      saveSettings({ captionMode: 'translated_only' }),
    ]);

    const reloaded = await loadSettings();
    expect(reloaded.deepseekApiKey).toBe('sk-concurrent-key');
    expect(reloaded.visionApiKey).toBe('sk-vision-concurrent');
    expect(reloaded.sourceLanguage).toBe('en');
    expect(reloaded.targetLanguage).toBe('zh-TW');
    expect(reloaded.captionMode).toBe('translated_only');
  });

  it('recovers API keys written directly to authoritative key storage slots', async () => {
    const { local } = createMockLocalStorage({
      [API_KEY_STORAGE_KEY]: 'sk-saved-before-popup-close',
      [VISION_API_KEY_STORAGE_KEY]: 'sk-vision-before-close',
    });
    (globalThis as { chrome?: unknown }).chrome = { storage: { local } };

    const loaded = await loadSettings();
    expect(loaded.deepseekApiKey).toBe('sk-saved-before-popup-close');
    expect(loaded.visionApiKey).toBe('sk-vision-before-close');
  });

  it('maintains backward compatibility with legacy STORAGE_KEY records and supports clearing keys', async () => {
    const { local } = createMockLocalStorage({
      [STORAGE_KEY]: {
        deepseekApiKey: 'sk-legacy-key',
        targetLanguage: 'ko',
        whisperModel: 'Xenova/whisper-tiny',
      },
    });
    (globalThis as { chrome?: unknown }).chrome = { storage: { local } };

    const loaded = await loadSettings();
    expect(loaded.deepseekApiKey).toBe('sk-legacy-key');
    expect(loaded.visionProvider).toBe(DEFAULT_SETTINGS.visionProvider);
    expect(loaded.captionSource).toBe('auto');
    expect(loaded.sourceLanguage).toBe('auto');
    expect(loaded.targetLanguage).toBe('ko');
    expect('whisperModel' in loaded).toBe(false);

    await saveApiKey('');
    const cleared = await loadSettings();
    expect(cleared.deepseekApiKey).toBe('');
  });

  it('sanitizes invalid settings safely and fills preset defaults for non-custom providers', () => {
    const sanitized = sanitizeSettings({
      deepseekApiKey: '  sk-clean  ',
      visionApiKey: '  sk-vis  ',
      visionProvider: 'dashscope',
      visionEndpoint: '',
      visionModel: '',
      captionSource: 'invalid-source' as never,
      sourceLanguage: 'invalid-lang',
      captionMode: 'bogus' as never,
      fontSize: 999,
    });

    expect(sanitized.deepseekApiKey).toBe('sk-clean');
    expect(sanitized.visionApiKey).toBe('sk-vis');
    expect(sanitized.visionProvider).toBe('dashscope');
    expect(sanitized.visionEndpoint).toContain('dashscope.aliyuncs.com');
    expect(sanitized.visionModel).toBe('qwen-vl-plus');
    expect(sanitized.captionSource).toBe('auto');
    expect(sanitized.sourceLanguage).toBe('auto');
    expect(sanitized.captionMode).toBe(DEFAULT_SETTINGS.captionMode);
    expect(sanitized.fontSize).toBe(36);

    const custom = sanitizeSettings({
      visionProvider: 'custom',
      visionEndpoint: '',
      visionModel: '',
    });
    expect(custom.visionEndpoint).toBe('');
    expect(custom.visionModel).toBe('');

    expect(sanitizeSettings({ sourceLanguage: 'JA' }).sourceLanguage).toBe('ja');
    expect(sanitizeSettings({ sourceLanguage: '  En  ' }).sourceLanguage).toBe('en');
    expect(sanitizeSettings({ sourceLanguage: 'Auto' }).sourceLanguage).toBe('auto');
  });

  it('writes immediately on the same tick once settings are loaded (no extra get round-trip)', async () => {
    const { local } = createMockLocalStorage();
    (globalThis as { chrome?: unknown }).chrome = { storage: { local } };

    await loadSettings();
    local.get.mockClear();
    local.set.mockClear();

    const savePromise = saveSettings({ sourceLanguage: 'ko' });
    expect(local.set).toHaveBeenCalledTimes(1);
    expect(local.get).not.toHaveBeenCalled();

    const saved = await savePromise;
    expect(saved.sourceLanguage).toBe('ko');

    const reloaded = await loadSettings();
    expect(reloaded.sourceLanguage).toBe('ko');
  });

  it('persists, clamps, and resets captureRegion in chrome.storage.local', async () => {
    expect(await loadCaptureRegion()).toEqual(DEFAULT_CAPTURE_REGION);

    const saved = await saveCaptureRegion({ x: 0.1, y: 0.75, width: 0.8, height: 0.2 });
    expect(saved).toEqual({ x: 0.1, y: 0.75, width: 0.8, height: 0.2 });
    expect(await loadCaptureRegion()).toEqual(saved);

    const reset = await resetCaptureRegion();
    expect(reset).toEqual(DEFAULT_CAPTURE_REGION);
  });
});

describe('source language helpers', () => {
  it('maps source languages to prompt names', () => {
    expect(getSourceLanguagePromptName('auto')).toBeUndefined();
    expect(getSourceLanguagePromptName('ja')).toBe('Japanese');
    expect(getSourceLanguagePromptName('zh')).toBe('Chinese');
  });

  it('matches BCP-47 track language tags against preferred source language', () => {
    expect(matchesLanguageTag('en-US', 'en')).toBe(true);
    expect(matchesLanguageTag('zh-Hans', 'zh')).toBe(true);
    expect(matchesLanguageTag('ja', 'ja')).toBe(true);
    expect(matchesLanguageTag('fr-FR', 'en')).toBe(false);
    expect(matchesLanguageTag('en-US', 'auto')).toBe(false);
  });
});
