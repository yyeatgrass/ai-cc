import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_KEY_STORAGE_KEY,
  DEFAULT_SETTINGS,
  STORAGE_KEY,
  getSourceLanguagePromptName,
  getWhisperLanguage,
  matchesLanguageTag,
} from '../src/lib/constants';
import { loadSettings, sanitizeSettings, saveApiKey, saveSettings } from '../src/lib/storage';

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

describe('settings & DeepSeek API key persistence (chrome.storage.local)', () => {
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

  it('persists deepseekApiKey and sourceLanguage across repeated loadSettings calls', async () => {
    expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);

    await saveApiKey('  sk-live-secret-12345  ');
    await saveSettings({ sourceLanguage: 'ja', targetLanguage: 'en', fontSize: 24 });

    // Simulate closing and reopening the popup / browser restart by reading fresh from chrome.storage.local
    const reloaded = await loadSettings();
    expect(reloaded.deepseekApiKey).toBe('sk-live-secret-12345');
    expect(reloaded.sourceLanguage).toBe('ja');
    expect(reloaded.targetLanguage).toBe('en');
    expect(reloaded.fontSize).toBe(24);
  });

  it('does not lose the API key when concurrent saves happen simultaneously', async () => {
    await Promise.all([
      saveApiKey('sk-concurrent-key'),
      saveSettings({ sourceLanguage: 'en' }),
      saveSettings({ targetLanguage: 'zh-TW' }),
      saveSettings({ captionMode: 'translated_only' }),
    ]);

    const reloaded = await loadSettings();
    expect(reloaded.deepseekApiKey).toBe('sk-concurrent-key');
    expect(reloaded.sourceLanguage).toBe('en');
    expect(reloaded.targetLanguage).toBe('zh-TW');
    expect(reloaded.captionMode).toBe('translated_only');
  });

  it('recovers API key written directly to API_KEY_STORAGE_KEY even if settings blob was not written yet', async () => {
    const { local } = createMockLocalStorage({
      [API_KEY_STORAGE_KEY]: 'sk-saved-before-popup-close',
    });
    (globalThis as { chrome?: unknown }).chrome = { storage: { local } };

    const loaded = await loadSettings();
    expect(loaded.deepseekApiKey).toBe('sk-saved-before-popup-close');
  });

  it('maintains backward compatibility with legacy STORAGE_KEY-only records and supports clearing key', async () => {
    const { local } = createMockLocalStorage({
      [STORAGE_KEY]: {
        deepseekApiKey: 'sk-legacy-key',
        targetLanguage: 'ko',
      },
    });
    (globalThis as { chrome?: unknown }).chrome = { storage: { local } };

    const loaded = await loadSettings();
    expect(loaded.deepseekApiKey).toBe('sk-legacy-key');
    expect(loaded.sourceLanguage).toBe('auto');
    expect(loaded.targetLanguage).toBe('ko');

    // Explicitly clearing the key persists empty string
    await saveApiKey('');
    const cleared = await loadSettings();
    expect(cleared.deepseekApiKey).toBe('');
  });

  it('sanitizes invalid sourceLanguage, mode, model, and fontSize values safely', () => {
    const sanitized = sanitizeSettings({
      deepseekApiKey: '  sk-clean  ',
      sourceLanguage: 'invalid-lang',
      captionMode: 'bogus' as never,
      whisperModel: 'unknown/model' as never,
      fontSize: 999,
    });

    expect(sanitized.deepseekApiKey).toBe('sk-clean');
    expect(sanitized.sourceLanguage).toBe('auto');
    expect(sanitized.captionMode).toBe(DEFAULT_SETTINGS.captionMode);
    expect(sanitized.whisperModel).toBe(DEFAULT_SETTINGS.whisperModel);
    expect(sanitized.fontSize).toBe(36);
  });
});

describe('source language helpers', () => {
  it('maps source languages to DeepSeek prompt names and Whisper language hints', () => {
    expect(getSourceLanguagePromptName('auto')).toBeUndefined();
    expect(getSourceLanguagePromptName('ja')).toBe('Japanese');
    expect(getSourceLanguagePromptName('zh')).toBe('Chinese');

    expect(getWhisperLanguage('auto')).toBeUndefined();
    expect(getWhisperLanguage('en')).toBe('english');
    expect(getWhisperLanguage('zh')).toBe('chinese');
    expect(getWhisperLanguage('ja')).toBe('japanese');
    expect(getWhisperLanguage('es-MX')).toBe('spanish');
  });

  it('matches BCP-47 track language tags against preferred source language', () => {
    expect(matchesLanguageTag('en-US', 'en')).toBe(true);
    expect(matchesLanguageTag('zh-Hans', 'zh')).toBe(true);
    expect(matchesLanguageTag('ja', 'ja')).toBe(true);
    expect(matchesLanguageTag('fr-FR', 'en')).toBe(false);
    expect(matchesLanguageTag('en-US', 'auto')).toBe(false);
  });
});
