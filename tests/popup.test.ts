import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPTION_SOURCES, SOURCE_LANGUAGES, TARGET_LANGUAGES } from '../src/lib/constants';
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
  style: Record<string, string> = {};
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
    ['ocrProgressWrap', new MockElement('div', 'ocrProgressWrap')],
    ['ocrProgressBar', new MockElement('div', 'ocrProgressBar')],
    ['statusDetail', new MockElement('p', 'statusDetail')],
    ['settingsForm', new MockElement('form', 'settingsForm')],
    ['apiKeyInput', new MockElement('input', 'apiKeyInput')],
    ['apiKeySaved', new MockElement('span', 'apiKeySaved')],
    ['toggleKeyVisibility', new MockElement('button', 'toggleKeyVisibility')],
    ['saveKeyBtn', new MockElement('button', 'saveKeyBtn')],
    ['captionSourceSelect', new MockElement('select', 'captionSourceSelect')],
    ['modeSelect', new MockElement('select', 'modeSelect')],
    ['sourceLanguageSelect', new MockElement('select', 'sourceLanguageSelect')],
    ['sourceLanguageHint', new MockElement('p', 'sourceLanguageHint')],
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
  const runtimeListeners: Array<(msg: RuntimeMessage) => void> = [];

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
        addListener: vi.fn((fn: (msg: RuntimeMessage) => void) => {
          runtimeListeners.push(fn);
        }),
      },
    },
  };

  return { chromeMock, store, local, sentMessages, runtimeListeners };
}

describe('popup controls, caption source, OCR region, & initialization resilience', () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  });

  it('renders full-width dropdowns and OCR controls in popup.html without 2-column grid crowding', () => {
    const html = readFileSync(resolve(process.cwd(), 'popup.html'), 'utf8');
    expect(html).toContain('id="captionSourceSelect"');
    expect(html).toContain('id="sourceLanguageSelect"');
    expect(html).toContain('id="languageSelect"');
    expect(html).toContain('id="adjustRegionBtn"');
    expect(html).toContain('id="resetRegionBtn"');
    expect(html).not.toContain('field-grid');
  });

  it('populates caption sources and languages, persists selections, and reloads them', async () => {
    const { chromeMock, sentMessages } = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const first = createMockPopupDocument();
    await initPopup(first.doc);

    const captionSrcSelect = first.elements.get('captionSourceSelect')!;
    const srcSelect = first.elements.get('sourceLanguageSelect')!;
    const tgtSelect = first.elements.get('languageSelect')!;

    expect(captionSrcSelect.options).toHaveLength(CAPTION_SOURCES.length);
    expect(srcSelect.options).toHaveLength(SOURCE_LANGUAGES.length);
    expect(tgtSelect.options).toHaveLength(TARGET_LANGUAGES.length);
    expect(captionSrcSelect.value).toBe('auto');
    expect(srcSelect.disabled).toBe(false);
    expect(srcSelect.value).toBe('auto');

    captionSrcSelect.value = 'video_ocr';
    captionSrcSelect.dispatchEvent('change');
    srcSelect.value = 'ja';
    srcSelect.dispatchEvent('change');
    await new Promise((r) => setTimeout(r, 20));

    expect(
      sentMessages.some(
        (m) =>
          m.type === 'SETTINGS_UPDATED' &&
          m.settings.captionSource === 'video_ocr' &&
          m.settings.sourceLanguage === 'ja',
      ),
    ).toBe(true);

    // Reopen popup against the same storage and verify selections persisted
    const reopened = createMockPopupDocument();
    await initPopup(reopened.doc);
    expect(reopened.elements.get('captionSourceSelect')!.value).toBe('video_ocr');
    expect(reopened.elements.get('sourceLanguageSelect')!.value).toBe('ja');
    expect(reopened.elements.get('sourceLanguageSelect')!.disabled).toBe(false);
  });

  it('renders OCR loading progress, enables Adjust OCR Region when active, and dispatches editor commands', async () => {
    const { chromeMock, sentMessages, runtimeListeners } = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const { doc, elements } = createMockPopupDocument();
    await initPopup(doc);

    const adjustBtn = elements.get('adjustRegionBtn')!;
    const resetBtn = elements.get('resetRegionBtn')!;
    const badge = elements.get('stateBadge')!;
    const progressWrap = elements.get('ocrProgressWrap')!;
    const progressBar = elements.get('ocrProgressBar')!;
    const srcHint = elements.get('sourceLanguageHint')!;

    // Disabled while idle
    expect(adjustBtn.disabled).toBe(true);

    // Simulate OCR loading update on the current tab (101)
    runtimeListeners[0]({
      type: 'STATUS_UPDATE',
      status: {
        active: true,
        tabId: 101,
        phase: 'loading_ocr',
        activeSource: 'video_ocr',
        ocrProgress: 45,
        message: 'Loading OCR (Japanese)… 45%',
      },
    });

    expect(badge.textContent).toBe('Loading OCR');
    expect(progressWrap.classList.contains('hidden')).toBe(false);
    expect(progressBar.style.width).toBe('45%');
    expect(adjustBtn.disabled).toBe(false);
    // Source language is still 'auto', so OCR language hint should be visible
    expect(srcHint.classList.contains('hidden')).toBe(false);

    // Clicking Adjust OCR Region & Reset sends expected messages
    adjustBtn.dispatchEvent('click');
    resetBtn.dispatchEvent('click');
    await new Promise((r) => setTimeout(r, 10));

    expect(sentMessages.some((m) => m.type === 'OPEN_OCR_REGION_EDITOR')).toBe(true);
    expect(sentMessages.some((m) => m.type === 'RESET_OCR_REGION')).toBe(true);

    // Simulate active OCR status
    runtimeListeners[0]({
      type: 'STATUS_UPDATE',
      status: {
        active: true,
        tabId: 101,
        phase: 'ocr_active',
        activeSource: 'video_ocr',
        message: 'Reading Video Text (OCR — Japanese)',
      },
    });
    expect(badge.textContent).toBe('Video OCR');
    expect(progressWrap.classList.contains('hidden')).toBe(true);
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

    // Before GET_STATUS resolves, user picks Source Language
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

  it('keeps sourceLanguageSelect enabled when switching to cleanup_only mode', async () => {
    const { chromeMock } = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const { doc, elements } = createMockPopupDocument();
    await initPopup(doc);

    const modeSelect = elements.get('modeSelect')!;
    const srcSelect = elements.get('sourceLanguageSelect')!;
    const tgtSelect = elements.get('languageSelect')!;

    modeSelect.value = 'cleanup_only';
    modeSelect.dispatchEvent('change');
    await new Promise((r) => setTimeout(r, 20));

    expect(tgtSelect.disabled).toBe(true);
    expect(srcSelect.disabled).toBe(false);

    srcSelect.value = 'de';
    srcSelect.dispatchEvent('change');
    await new Promise((r) => setTimeout(r, 20));

    expect(srcSelect.value).toBe('de');
    expect(srcSelect.disabled).toBe(false);
  });

  it('flushes pending sourceLanguage save before sending START_CAPTURE on immediate toggle click', async () => {
    const events: string[] = [];
    const { chromeMock, store } = createMockChrome({
      delaySetMs: 30,
      sendMessage: async (msg) => {
        if (msg.type === 'START_CAPTURE') {
          const savedLang = (store.get('aiCcSettings') as { sourceLanguage?: string } | undefined)
            ?.sourceLanguage;
          events.push(`START_CAPTURE:${savedLang}`);
          return {
            ok: true,
            status: { active: true, tabId: 101, phase: 'listening', message: 'Listening (Native CC)' },
          };
        }
        return { ok: true };
      },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const { doc, elements } = createMockPopupDocument();
    await initPopup(doc);

    const srcSelect = elements.get('sourceLanguageSelect')!;
    const toggleBtn = elements.get('toggleBtn')!;

    srcSelect.value = 'fr';
    srcSelect.dispatchEvent('change');
    toggleBtn.dispatchEvent('click');

    await new Promise((r) => setTimeout(r, 80));
    expect(events).toEqual(['START_CAPTURE:fr']);
  });
});
