import {
  CAPTION_MODES,
  CAPTION_SOURCES,
  DEFAULT_SETTINGS,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
} from '../lib/constants';
import { loadSettings, saveApiKey, saveSettings } from '../lib/storage';
import type {
  CaptionMode,
  CaptionSource,
  ExtensionSettings,
  RuntimeMessage,
  SessionStatus,
} from '../types/protocol';

function getElement<T extends HTMLElement>(doc: Document, id: string): T {
  const el = doc.getElementById(id);
  if (!el) {
    throw new Error(`Missing required popup element #${id}`);
  }
  return el as T;
}

export async function initPopup(doc: Document = document): Promise<void> {
  const stateBadge = getElement<HTMLSpanElement>(doc, 'stateBadge');
  const toggleBtn = getElement<HTMLButtonElement>(doc, 'toggleBtn');
  const adjustRegionBtn = getElement<HTMLButtonElement>(doc, 'adjustRegionBtn');
  const resetRegionBtn = getElement<HTMLButtonElement>(doc, 'resetRegionBtn');
  const statusDot = getElement<HTMLSpanElement>(doc, 'statusDot');
  const statusMessage = getElement<HTMLSpanElement>(doc, 'statusMessage');
  const ocrProgressWrap = getElement<HTMLDivElement>(doc, 'ocrProgressWrap');
  const ocrProgressBar = getElement<HTMLDivElement>(doc, 'ocrProgressBar');
  const statusDetail = getElement<HTMLParagraphElement>(doc, 'statusDetail');

  const settingsForm = getElement<HTMLFormElement>(doc, 'settingsForm');
  const apiKeyInput = getElement<HTMLInputElement>(doc, 'apiKeyInput');
  const apiKeySaved = getElement<HTMLSpanElement>(doc, 'apiKeySaved');
  const toggleKeyVisibility = getElement<HTMLButtonElement>(doc, 'toggleKeyVisibility');
  const saveKeyBtn = getElement<HTMLButtonElement>(doc, 'saveKeyBtn');
  const captionSourceSelect = getElement<HTMLSelectElement>(doc, 'captionSourceSelect');
  const modeSelect = getElement<HTMLSelectElement>(doc, 'modeSelect');
  const sourceLanguageSelect = getElement<HTMLSelectElement>(doc, 'sourceLanguageSelect');
  const sourceLanguageHint = getElement<HTMLParagraphElement>(doc, 'sourceLanguageHint');
  const languageSelect = getElement<HTMLSelectElement>(doc, 'languageSelect');
  const fontSizeInput = getElement<HTMLInputElement>(doc, 'fontSizeInput');
  const fontSizeValue = getElement<HTMLSpanElement>(doc, 'fontSizeValue');

  let currentTabId: number | null = null;
  let lastSavedApiKey = '';
  let currentStatus: SessionStatus = {
    active: false,
    tabId: null,
    phase: 'idle',
    message: 'Ready — Native CC or Local Video OCR',
  };
  let savedBadgeTimer: ReturnType<typeof setTimeout> | null = null;
  let resetBtnTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSave: Promise<unknown> = Promise.resolve();
  const dirtyFields = new Set<keyof ExtensionSettings>();

  function updateOcrHintsAndControls(): void {
    const activeOnThisTab = currentStatus.active && currentStatus.tabId === currentTabId;
    const isNativeOnly = captionSourceSelect.value === 'native_cc';

    adjustRegionBtn.disabled = !activeOnThisTab || isNativeOnly;

    const showAutoLangHint =
      sourceLanguageSelect.value === 'auto' &&
      (captionSourceSelect.value === 'video_ocr' ||
        currentStatus.phase === 'ocr_active' ||
        currentStatus.phase === 'loading_ocr');

    if (showAutoLangHint) {
      sourceLanguageHint.classList.remove('hidden');
    } else {
      sourceLanguageHint.classList.add('hidden');
    }
  }

  function populateSelectOptions(): void {
    captionSourceSelect.replaceChildren();
    for (const source of CAPTION_SOURCES) {
      const opt = doc.createElement('option');
      opt.value = source.value;
      opt.textContent = source.label;
      captionSourceSelect.appendChild(opt);
    }

    modeSelect.replaceChildren();
    for (const mode of CAPTION_MODES) {
      const opt = doc.createElement('option');
      opt.value = mode.value;
      opt.textContent = mode.label;
      modeSelect.appendChild(opt);
    }

    sourceLanguageSelect.replaceChildren();
    for (const lang of SOURCE_LANGUAGES) {
      const opt = doc.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      sourceLanguageSelect.appendChild(opt);
    }

    languageSelect.replaceChildren();
    for (const lang of TARGET_LANGUAGES) {
      const opt = doc.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      languageSelect.appendChild(opt);
    }

    captionSourceSelect.value = DEFAULT_SETTINGS.captionSource;
    modeSelect.value = DEFAULT_SETTINGS.captionMode;
    sourceLanguageSelect.value = DEFAULT_SETTINGS.sourceLanguage;
    sourceLanguageSelect.disabled = false;
    languageSelect.value = DEFAULT_SETTINGS.targetLanguage;
    languageSelect.disabled = DEFAULT_SETTINGS.captionMode === 'cleanup_only';
    fontSizeInput.value = String(DEFAULT_SETTINGS.fontSize);
    fontSizeValue.textContent = `${DEFAULT_SETTINGS.fontSize}px`;
    updateOcrHintsAndControls();
  }

  function showApiKeyIndicator(text: string, transient = false): void {
    if (savedBadgeTimer !== null) {
      clearTimeout(savedBadgeTimer);
      savedBadgeTimer = null;
    }

    if (!text) {
      apiKeySaved.classList.add('hidden');
      return;
    }

    apiKeySaved.textContent = text;
    apiKeySaved.classList.remove('hidden');

    if (transient) {
      savedBadgeTimer = setTimeout(() => {
        savedBadgeTimer = null;
        if (lastSavedApiKey) {
          apiKeySaved.textContent = 'Saved locally';
        } else {
          apiKeySaved.classList.add('hidden');
        }
      }, 1800);
    }
  }

  function applySettingsToForm(settings: ExtensionSettings): void {
    if (!dirtyFields.has('deepseekApiKey')) {
      apiKeyInput.type = 'password';
      toggleKeyVisibility.textContent = 'Show';
      apiKeyInput.value = settings.deepseekApiKey;
      lastSavedApiKey = settings.deepseekApiKey;
      showApiKeyIndicator(settings.deepseekApiKey ? 'Saved locally' : '');
    }

    if (!dirtyFields.has('captionSource')) {
      captionSourceSelect.value = settings.captionSource;
    }

    if (!dirtyFields.has('captionMode')) {
      modeSelect.value = settings.captionMode;
      languageSelect.disabled = settings.captionMode === 'cleanup_only';
    }

    if (!dirtyFields.has('sourceLanguage')) {
      sourceLanguageSelect.value = settings.sourceLanguage;
    }
    sourceLanguageSelect.disabled = false;

    if (!dirtyFields.has('targetLanguage')) {
      languageSelect.value = settings.targetLanguage;
    }

    if (!dirtyFields.has('fontSize')) {
      fontSizeInput.value = String(settings.fontSize);
      fontSizeValue.textContent = `${settings.fontSize}px`;
    }

    updateOcrHintsAndControls();
  }

  function renderStatus(status: SessionStatus): void {
    currentStatus = status;
    const activeOnThisTab = status.active && status.tabId === currentTabId;

    if (activeOnThisTab) {
      toggleBtn.textContent = 'Stop Captions';
      toggleBtn.classList.add('stop');
    } else if (status.active) {
      toggleBtn.textContent = 'Switch Captions to This Tab';
      toggleBtn.classList.remove('stop');
    } else {
      toggleBtn.textContent = 'Start Captions on This Tab';
      toggleBtn.classList.remove('stop');
    }

    stateBadge.className = 'badge';
    statusDot.className = 'status-dot';

    switch (status.phase) {
      case 'starting':
        stateBadge.classList.add('badge-loading');
        stateBadge.textContent = 'Starting';
        statusDot.classList.add('dot-loading');
        break;
      case 'loading_ocr':
        stateBadge.classList.add('badge-loading');
        stateBadge.textContent = 'Loading OCR';
        statusDot.classList.add('dot-loading');
        break;
      case 'waiting':
        stateBadge.classList.add('badge-waiting');
        stateBadge.textContent = 'Waiting';
        statusDot.classList.add('dot-waiting');
        break;
      case 'listening':
        stateBadge.classList.add('badge-live');
        stateBadge.textContent = 'Native CC';
        statusDot.classList.add('dot-live');
        break;
      case 'ocr_active':
        stateBadge.classList.add('badge-live');
        stateBadge.textContent = 'Video OCR';
        statusDot.classList.add('dot-live');
        break;
      case 'error':
        stateBadge.classList.add('badge-error');
        stateBadge.textContent = 'Error';
        statusDot.classList.add('dot-error');
        break;
      default:
        stateBadge.classList.add('badge-idle');
        stateBadge.textContent = 'Idle';
        statusDot.classList.add('dot-idle');
        break;
    }

    statusMessage.textContent = status.message || 'Ready — Native CC or Local Video OCR';

    if (status.phase === 'loading_ocr') {
      const pct = Math.max(5, Math.min(100, Math.round(status.ocrProgress ?? 10)));
      ocrProgressWrap.classList.remove('hidden');
      if (ocrProgressBar.style) {
        ocrProgressBar.style.width = `${pct}%`;
      }
    } else {
      ocrProgressWrap.classList.add('hidden');
    }

    if (status.error) {
      statusDetail.textContent = status.error;
      statusDetail.className = 'status-detail error';
    } else if (status.warning) {
      statusDetail.textContent = status.warning;
      statusDetail.className = 'status-detail';
    } else if (status.active && !activeOnThisTab) {
      statusDetail.textContent = 'Captions are currently active on another tab.';
      statusDetail.className = 'status-detail';
    } else {
      statusDetail.textContent = '';
      statusDetail.className = 'status-detail hidden';
    }

    updateOcrHintsAndControls();
  }

  async function broadcastSettings(settings: ExtensionSettings): Promise<void> {
    try {
      await chrome.runtime.sendMessage({
        type: 'SETTINGS_UPDATED',
        settings,
      } satisfies RuntimeMessage);
    } catch {
      // Background worker also subscribes to chrome.storage.onChanged
    }
  }

  function trackSave<T>(promise: Promise<T>): Promise<T> {
    pendingSave = pendingSave
      .then(
        () => promise,
        () => promise,
      )
      .catch(() => {
        // Keep pendingSave chain healthy after transient storage failures
      });
    return promise;
  }

  async function persistAndBroadcast(partial: Partial<ExtensionSettings>): Promise<void> {
    const updated = await trackSave(saveSettings(partial));
    languageSelect.disabled = updated.captionMode === 'cleanup_only';
    sourceLanguageSelect.disabled = false;
    updateOcrHintsAndControls();
    await broadcastSettings(updated);
  }

  async function persistApiKey(forceNotify = false): Promise<void> {
    const trimmed = apiKeyInput.value.trim();
    if (!forceNotify && trimmed === lastSavedApiKey) {
      return;
    }

    const updated = await trackSave(saveApiKey(trimmed));
    lastSavedApiKey = updated.deepseekApiKey;
    showApiKeyIndicator(updated.deepseekApiKey ? 'Saved' : 'Cleared', true);
    await broadcastSettings(updated);
  }

  async function flushPendingSaves(): Promise<void> {
    await persistApiKey(false);
    await pendingSave;
  }

  // 1. Populate controls and attach all listeners synchronously before any async Chrome API calls,
  //    so user interactions (such as choosing Source Language or Caption Source) work immediately
  //    even if the MV3 service worker is waking up or chrome.tabs.query fails.
  populateSelectOptions();

  settingsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    dirtyFields.add('deepseekApiKey');
    void persistApiKey(true);
  });

  toggleBtn.addEventListener('click', async () => {
    toggleBtn.disabled = true;
    try {
      await flushPendingSaves();

      const isStoppingCurrent =
        currentStatus.active && currentStatus.tabId === currentTabId;

      const message: RuntimeMessage = isStoppingCurrent
        ? { type: 'STOP_CAPTURE' }
        : { type: 'START_CAPTURE', tabId: currentTabId ?? undefined };

      const response = (await chrome.runtime.sendMessage(message)) as
        | { ok?: boolean; status?: SessionStatus }
        | undefined;
      if (response?.status) {
        renderStatus(response.status);
      }
    } finally {
      toggleBtn.disabled = false;
    }
  });

  adjustRegionBtn.addEventListener('click', async () => {
    try {
      await chrome.runtime.sendMessage({
        type: 'OPEN_OCR_REGION_EDITOR',
      } satisfies RuntimeMessage);
      if (typeof window !== 'undefined' && typeof window.close === 'function') {
        window.close();
      }
    } catch {
      // Ignore if tab cannot be reached
    }
  });

  resetRegionBtn.addEventListener('click', async () => {
    try {
      await chrome.runtime.sendMessage({
        type: 'RESET_OCR_REGION',
      } satisfies RuntimeMessage);
      resetRegionBtn.textContent = 'Reset!';
      if (resetBtnTimer !== null) clearTimeout(resetBtnTimer);
      resetBtnTimer = setTimeout(() => {
        resetBtnTimer = null;
        resetRegionBtn.textContent = 'Reset';
      }, 1200);
    } catch {
      // Ignore transient errors
    }
  });

  toggleKeyVisibility.addEventListener('click', () => {
    const masked = apiKeyInput.type === 'password';
    apiKeyInput.type = masked ? 'text' : 'password';
    toggleKeyVisibility.textContent = masked ? 'Hide' : 'Show';
  });

  saveKeyBtn.addEventListener('click', () => {
    dirtyFields.add('deepseekApiKey');
    void persistApiKey(true);
  });

  // Immediately persist on input, change, blur, and popup close so pasted keys are never lost
  apiKeyInput.addEventListener('input', () => {
    dirtyFields.add('deepseekApiKey');
    void persistApiKey(false);
  });

  apiKeyInput.addEventListener('change', () => {
    dirtyFields.add('deepseekApiKey');
    void persistApiKey(true);
  });

  apiKeyInput.addEventListener('blur', () => {
    void persistApiKey(false);
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
      void persistApiKey(false);
    });
  }

  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') {
      void persistApiKey(false);
    }
  });

  captionSourceSelect.addEventListener('change', () => {
    dirtyFields.add('captionSource');
    const nextSource = captionSourceSelect.value as CaptionSource;
    updateOcrHintsAndControls();
    void persistAndBroadcast({ captionSource: nextSource });
  });

  modeSelect.addEventListener('change', () => {
    dirtyFields.add('captionMode');
    const nextMode = modeSelect.value as CaptionMode;
    languageSelect.disabled = nextMode === 'cleanup_only';
    sourceLanguageSelect.disabled = false;
    void persistAndBroadcast({ captionMode: nextMode });
  });

  sourceLanguageSelect.addEventListener('change', () => {
    dirtyFields.add('sourceLanguage');
    updateOcrHintsAndControls();
    void persistAndBroadcast({ sourceLanguage: sourceLanguageSelect.value });
  });

  languageSelect.addEventListener('change', () => {
    dirtyFields.add('targetLanguage');
    void persistAndBroadcast({ targetLanguage: languageSelect.value });
  });

  fontSizeInput.addEventListener('input', () => {
    dirtyFields.add('fontSize');
    const nextSize = Number(fontSizeInput.value);
    fontSizeValue.textContent = `${nextSize}px`;
    void persistAndBroadcast({ fontSize: nextSize });
  });

  chrome.runtime?.onMessage?.addListener((message: RuntimeMessage) => {
    if (message?.type === 'STATUS_UPDATE') {
      renderStatus(message.status);
    }
  });

  // 2. Hydrate settings, active tab, and background status independently with fault isolation.
  await Promise.all([
    (async () => {
      try {
        const settings = await loadSettings();
        applySettingsToForm(settings);
      } catch {
        // Keep populated defaults if storage is temporarily unavailable
      }
    })(),
    (async () => {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        currentTabId = Array.isArray(tabs) ? (tabs[0]?.id ?? null) : null;
      } catch {
        currentTabId = null;
      }

      try {
        const response = (await chrome.runtime.sendMessage({
          type: 'GET_STATUS',
        } satisfies RuntimeMessage)) as { ok?: boolean; status?: SessionStatus } | undefined;
        if (response?.status) {
          renderStatus(response.status);
        }
      } catch {
        // Background worker might still be initializing
      }
    })(),
  ]);
}

if (typeof document !== 'undefined' && document.getElementById('settingsForm')) {
  void initPopup(document);
}
