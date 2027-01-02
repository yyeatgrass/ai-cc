import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAPTION_SOURCES,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  VISION_PROVIDERS,
} from '../src/lib/constants';
import { initPopup } from '../src/popup/index';
import type { RuntimeMessage } from '../src/types/protocol';

type Listener = (event: { preventDefault?: () => void }) => void;

class MockClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]) {
    for (const t of tokens) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class MockElement {
  id: string;
  tagName: string;
  value = '';
  type = '';
  disabled = false;
  textContent = '';
  className = '';
  classList = new MockClassList();
  children: MockElement[] = [];
  private listeners = new Map<string, Listener[]>();

  constructor(tagName: string, id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
  }

  get options(): MockElement[] {
    return this.children;
  }

  appendChild(child: MockElement): MockElement {
    this.children.push(child);
    if (this.tagName === 'SELECT' && this.children.length === 1 && !this.value) {
      this.value = child.value;
    }
    return child;
  }

  replaceChildren(): void {
    this.children = [];
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatchEvent(type: string): void {
    const list = this.listeners.get(type) ?? [];
    for (const fn of list) {
      fn({ preventDefault: () => {} });
    }
  }
}

function createMockPopupDocument() {
  const elements = new Map<string, MockElement>([
    ['stateBadge', new MockElement('span', 'stateBadge')],
    ['toggleBtn', new MockElement('button', 'toggleBtn')],
    ['adjustRegionBtn', new MockElement('button', 'adjustRegionBtn')],
    ['resetRegionBtn', new MockElement('button', 'resetRegionBtn')],
    ['statusDot', new MockElement('span', 'statusDot')],
    ['statusMessage', new MockElement('span', 'statusMessage')],
    ['statusDetail', new MockElement('p', 'statusDetail')],
    ['settingsForm', new MockElement('form', 'settingsForm')],
    ['captionSourceSelect', new MockElement('select', 'captionSourceSelect')],
    ['visionProviderSelect', new MockElement('select', 'visionProviderSelect')],
    ['visionApiKeyInput', new MockElement('input', 'visionApiKeyInput')],
    ['visionApiKeySaved', new MockElement('span', 'visionApiKeySaved')],
    ['toggleVisionKeyVisibility', new MockElement('button', 'toggleVisionKeyVisibility')],
    ['saveVisionKeyBtn', new MockElement('button', 'saveVisionKeyBtn')],
    ['visionModelInput', new MockElement('input', 'visionModelInput')],
    ['visionEndpointInput', new MockElement('input', 'visionEndpointInput')],
    ['modeSelect', new MockElement('select', 'modeSelect')],
    ['sourceLanguageSelect', new MockElement('select', 'sourceLanguageSelect')],
    ['languageSelect', new MockElement('select', 'languageSelect')],
    ['fontSizeInput', new MockElement('input', 'fontSizeInput')],
    ['fontSizeValue', new MockElement('span', 'fontSizeValue')],
  ]);

  const docListeners = new Map<string, Listener[]>();

  const doc = {
    visibilityState: 'visible',
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new MockElement(tag),
    addEventListener: (type: string, fn: Listener) => {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
  } as unknown as Document;

  return { doc, elements };
}

function createMockChrome(options?: {
  initialStore?: Record<string, unknown>;
  tabsQuery?: () => Promise<Array<{ id?: number }>>;
  sendMessage?: (msg: RuntimeMessage) => Promise<unknown>;
  delayGetMs?: number;
  delaySetMs?: number;
}) {
  const store = new Map<string, unknown>(Object.entries(options?.initialStore ?? {}));
  const sentMessages: RuntimeMessage[] = [];

  const local = {
    get: vi.fn(async (keys?: string | string[]) => {
      if (options?.delayGetMs) {
        await new Promise((r) => setTimeout(r, options.delayGetMs));
      }
      if (!keys) return Object.fromEntries(store.entries());
      const arr = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of arr) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      if (options?.delaySetMs) {
        await new Promise((r) => setTimeout(r, options.delaySetMs));
      }
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    }),
  };

  const chromeMock = {
    storage: { local },
    tabs: {
      query: vi.fn(options?.tabsQuery ?? (async () => [{ id: 101 }])),
    },
    runtime: {
      sendMessage: vi.fn(async (msg: RuntimeMessage) => {
        sentMessages.push(msg);
        if (options?.sendMessage) {
          return await options.sendMessage(msg);
        }
        if (msg.type === 'GET_STATUS') {
          return {
            ok: true,
            status: { active: false, tabId: null, phase: 'idle', message: 'Ready' },
          };
        }
        return { ok: true };
      }),
      onMessage: {
        addListener: vi.fn(),
      },
    },
  };

  return { chromeMock, store, local, sentMessages };
}

describe('popup unified API settings, language selection & initialization resilience', () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  });

  it('renders unified API section without redundant DeepSeek API Key field or 2-column grid crowding', () => {
    const html = readFileSync(resolve(process.cwd(), 'popup.html'), 'utf8');
    expect(html).toContain('id="captionSourceSelect"');
    expect(html).toContain('id="visionProviderSelect"');
    expect(html).toContain('id="visionApiKeyInput"');
    expect(html).toContain('id="visionModelInput"');
    expect(html).toContain('id="visionEndpointInput"');
    expect(html).toContain('id="adjustRegionBtn"');
    expect(html).toContain('id="sourceLanguageSelect"');
    expect(html).toContain('id="languageSelect"');
    expect(html).not.toContain('id="apiKeyInput"');
    expect(html).not.toContain('field-grid');
  });

  it('defaults to DeepSeek (deepseek-flash), auto-fills model & endpoint on preset switch, and persists across reload', async () => {
    const { chromeMock, sentMessages } = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const first = createMockPopupDocument();
    await initPopup(first.doc);

    const providerSelect = first.elements.get('visionProviderSelect')!;
    const visionKeyInput = first.elements.get('visionApiKeyInput')!;
    const visionModelInput = first.elements.get('visionModelInput')!;
    const visionEndpointInput = first.elements.get('visionEndpointInput')!;
    const sourceSelect = first.elements.get('captionSourceSelect')!;
    const srcLangSelect = first.elements.get('sourceLanguageSelect')!;
    const tgtLangSelect = first.elements.get('languageSelect')!;

    expect(providerSelect.options).toHaveLength(VISION_PROVIDERS.length);
    expect(providerSelect.value).toBe('deepseek');
    expect(visionModelInput.value).toBe('deepseek-flash');
    expect(visionEndpointInput.value).toBe('https://api.deepseek.com/chat/completions');
    expect(sourceSelect.options).toHaveLength(CAPTION_SOURCES.length);
    expect(srcLangSelect.options).toHaveLength(SOURCE_LANGUAGES.length);
    expect(tgtLangSelect.options).toHaveLength(TARGET_LANGUAGES.length);

    providerSelect.value = 'gemini';
    providerSelect.dispatchEvent('change');
    expect(visionModelInput.value).toBe('gemini-2.5-flash');
    expect(visionEndpointInput.value).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );

    visionKeyInput.value = 'AIza-test-vision-key';
    visionKeyInput.dispatchEvent('input');

    srcLangSelect.value = 'ja';
    srcLangSelect.dispatchEvent('change');
    await new Promise((r) => setTimeout(r, 30));

    expect(
      sentMessages.some(
        (m) =>
          m.type === 'SETTINGS_UPDATED' &&
          m.settings.visionProvider === 'gemini' &&
          m.settings.visionApiKey === 'AIza-test-vision-key',
      ),
    ).toBe(true);

    // Reopen popup against same storage and confirm persistence
    const reopened = createMockPopupDocument();
    await initPopup(reopened.doc);
    expect(reopened.elements.get('visionProviderSelect')!.value).toBe('gemini');
    expect(reopened.elements.get('visionApiKeyInput')!.value).toBe('AIza-test-vision-key');
    expect(reopened.elements.get('visionModelInput')!.value).toBe('gemini-2.5-flash');
    expect(reopened.elements.get('sourceLanguageSelect')!.value).toBe('ja');
  });

  it('allows choosing sourceLanguage even if chrome.tabs.query throws or GET_STATUS hangs', async () => {
    let resolveStatus!: (val: unknown) => void;
    const pendingStatus = new Promise((res) => {
      resolveStatus = res;
    });

    const { chromeMock, store } = createMockChrome({
      tabsQuery: async () => {
        throw new Error('Tabs API temporarily unavailable');
      },
      sendMessage: async (msg) => {
        if (msg.type === 'GET_STATUS') {
          return await pendingStatus;
        }
        return { ok: true };
      },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const { doc, elements } = createMockPopupDocument();
    const initPromise = initPopup(doc);

    const srcSelect = elements.get('sourceLanguageSelect')!;
    expect(srcSelect.options).toHaveLength(SOURCE_LANGUAGES.length);
    srcSelect.value = 'es';
    srcSelect.dispatchEvent('change');

    await new Promise((r) => setTimeout(r, 20));
    expect((store.get('aiCcSettings') as { sourceLanguage?: string })?.sourceLanguage).toBe('es');

    resolveStatus({ ok: true, status: { active: false, tabId: null, phase: 'idle', message: 'Ready' } });
    await initPromise;
    expect(srcSelect.value).toBe('es');
  });

  it('does not overwrite an early sourceLanguage pick when slow loadSettings resolves', async () => {
    const { chromeMock, store } = createMockChrome({
      delayGetMs: 40,
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const { doc, elements } = createMockPopupDocument();
    const initPromise = initPopup(doc);

    const srcSelect = elements.get('sourceLanguageSelect')!;
    srcSelect.value = 'ko';
    srcSelect.dispatchEvent('change');

    await initPromise;
    await new Promise((r) => setTimeout(r, 60));

    expect(srcSelect.value).toBe('ko');
    expect((store.get('aiCcSettings') as { sourceLanguage?: string })?.sourceLanguage).toBe('ko');
  });

  it('enables Adjust Capture Region only while active on current tab and not native_cc only', async () => {
    const { chromeMock, sentMessages } = createMockChrome({
      sendMessage: async (msg) => {
        if (msg.type === 'GET_STATUS') {
          return {
            ok: true,
            status: {
              active: true,
              tabId: 101,
              phase: 'vision_active',
              activeSource: 'video_vision',
              message: 'Reading Video Text (Vision API)',
            },
          };
        }
        return { ok: true };
      },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const { doc, elements } = createMockPopupDocument();
    await initPopup(doc);

    const adjustBtn = elements.get('adjustRegionBtn')!;
    const sourceSelect = elements.get('captionSourceSelect')!;

    expect(adjustBtn.disabled).toBe(false);

    adjustBtn.dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 15));
    expect(sentMessages.some((m) => m.type === 'OPEN_CAPTURE_REGION_EDITOR')).toBe(true);

    sourceSelect.value = 'native_cc';
    sourceSelect.dispatchEvent('change');
    expect(adjustBtn.disabled).toBe(true);
  });

  it('flushes pending saves before sending START_CAPTURE on immediate toggle click', async () => {
    const events: string[] = [];
    const { chromeMock, store } = createMockChrome({
      delaySetMs: 30,
      sendMessage: async (msg) => {
        if (msg.type === 'START_CAPTURE') {
          const saved = store.get('aiCcSettings') as
            | { sourceLanguage?: string; visionApiKey?: string }
            | undefined;
          events.push(`START_CAPTURE:${saved?.sourceLanguage}:${saved?.visionApiKey}`);
          return {
            ok: true,
            status: { active: true, tabId: 101, phase: 'vision_active', message: 'Reading Video Text (Vision API)' },
          };
        }
        return { ok: true };
      },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const { doc, elements } = createMockPopupDocument();
    await initPopup(doc);

    const srcSelect = elements.get('sourceLanguageSelect')!;
    const visionKeyInput = elements.get('visionApiKeyInput')!;
    const toggleBtn = elements.get('toggleBtn')!;

    srcSelect.value = 'ja';
    srcSelect.dispatchEvent('change');
    visionKeyInput.value = 'sk-flush-vision';
    visionKeyInput.dispatchEvent('input');
    toggleBtn.dispatchEvent('click');

    await new Promise((r) => setTimeout(r, 100));
    expect(events).toEqual(['START_CAPTURE:ja:sk-flush-vision']);
  });
});
