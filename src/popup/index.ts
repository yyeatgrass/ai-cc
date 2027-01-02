import {
  CAPTION_MODES,
  CAPTION_SOURCES,
  DEFAULT_SETTINGS,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  VISION_PROVIDERS,
  getVisionProviderPreset,
} from '../lib/constants';
import {
  loadSettings,
  saveApiKey,
  saveSettings,
  saveVisionApiKey,
} from '../lib/storage';
import type {
  CaptionMode,
  CaptionSource,
  ExtensionSettings,
  RuntimeMessage,
  SessionStatus,
  VisionProviderId,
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
  const statusDetail = getElement<HTMLParagraphElement>(doc, 'statusDetail');

  const settingsForm = getElement<HTMLFormElement>(doc, 'settingsForm');
  const captionSourceSelect = getElement<HTMLSelectElement>(doc, 'captionSourceSelect');

  const visionProviderSelect = getElement<HTMLSelectElement>(doc, 'visionProviderSelect');
  const visionApiKeyInput = getElement<HTMLInputElement>(doc, 'visionApiKeyInput');
  const visionApiKeySaved = getElement<HTMLSpanElement>(doc, 'visionApiKeySaved');
  const toggleVisionKeyVisibility = getElement<HTMLButtonElement>(doc, 'toggleVisionKeyVisibility');
  const saveVisionKeyBtn = getElement<HTMLButtonElement>(doc, 'saveVisionKeyBtn');
  const visionModelInput = getElement<HTMLInputElement>(doc, 'visionModelInput');
  const visionEndpointInput = getElement<HTMLInputElement>(doc, 'visionEndpointInput');

  const apiKeyInput = getElement<HTMLInputElement>(doc, 'apiKeyInput');
  const apiKeySaved = getElement<HTMLSpanElement>(doc, 'apiKeySaved');
  const toggleKeyVisibility = getElement<HTMLButtonElement>(doc, 'toggleKeyVisibility');
  const saveKeyBtn = getElement<HTMLButtonElement>(doc, 'saveKeyBtn');

  const modeSelect = getElement<HTMLSelectElement>(doc, 'modeSelect');
  const sourceLanguageSelect = getElement<HTMLSelectElement>(doc, 'sourceLanguageSelect');
  const languageSelect = getElement<HTMLSelectElement>(doc, 'languageSelect');
  const fontSizeInput = getElement<HTMLInputElement>(doc, 'fontSizeInput');
  const fontSizeValue = getElement<HTMLSpanElement>(doc, 'fontSizeValue');

  let currentTabId: number | null = null;
  let lastSavedDeepSeekKey = '';
  let lastSavedVisionKey = '';
  let lastSavedVisionModel = DEFAULT_SETTINGS.visionModel;
  let lastSavedVisionEndpoint = DEFAULT_SETTINGS.visionEndpoint;
  let currentStatus: SessionStatus = {
    active: false,
    tabId: null,
    phase: 'idle',
    message: 'Ready — Native CC or Vision API',
  };
  let deepSeekSavedTimer: ReturnType<typeof setTimeout> | null = null;
  let visionSavedTimer: ReturnType<typeof setTimeout> | null = null;
  let resetBtnTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSave: Promise<unknown> = Promise.resolve();
  const dirtyFields = new Set<keyof ExtensionSettings>();

  function updateRegionControls(): void {
    const activeOnThisTab = currentStatus.active && currentStatus.tabId === currentTabId;
    const isNativeOnly = captionSourceSelect.value === 'native_cc';
    adjustRegionBtn.disabled = !activeOnThisTab || isNativeOnly;
  }

  function populateSelectOptions(): void {
    captionSourceSelect.replaceChildren();
    for (const source of CAPTION_SOURCES) {
      const opt = doc.createElement('option');
      opt.value = source.value;
      opt.textContent = source.label;
      captionSourceSelect.appendChild(opt);
    }

    visionProviderSelect.replaceChildren();
    for (const provider of VISION_PROVIDERS) {
      const opt = doc.createElement('option');
      opt.value = provider.id;
      opt.textContent = provider.label;
      visionProviderSelect.appendChild(opt);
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
    visionProviderSelect.value = DEFAULT_SETTINGS.visionProvider;
    visionModelInput.value = DEFAULT_SETTINGS.visionModel;
    visionEndpointInput.value = DEFAULT_SETTINGS.visionEndpoint;
    modeSelect.value = DEFAULT_SETTINGS.captionMode;
    sourceLanguageSelect.value = DEFAULT_SETTINGS.sourceLanguage;
    sourceLanguageSelect.disabled = false;
    languageSelect.value = DEFAULT_SETTINGS.targetLanguage;
    languageSelect.disabled = DEFAULT_SETTINGS.captionMode === 'cleanup_only';
    fontSizeInput.value = String(DEFAULT_SETTINGS.fontSize);
    fontSizeValue.textContent = `${DEFAULT_SETTINGS.fontSize}px`;
    updateRegionControls();
  }

  function showSavedIndicator(
    el: HTMLSpanElement,
    hasValue: () => boolean,
    timerRef: { current: ReturnType<typeof setTimeout> | null },
    text: string,
    transient = false,
  ): void {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (!text) {
      el.classList.add('hidden');
      return;
    }

    el.textContent = text;
    el.classList.remove('hidden');

    if (transient) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (hasValue()) {
          el.textContent = 'Saved locally';
        } else {
          el.classList.add('hidden');
        }
      }, 1800);
    }
  }

  const deepSeekTimerBox = {
    get current() {
      return deepSeekSavedTimer;
    },
    set current(val: ReturnType<typeof setTimeout> | null) {
      deepSeekSavedTimer = val;
    },
  };

  const visionTimerBox = {
    get current() {
      return visionSavedTimer;
    },
    set current(val: ReturnType<typeof setTimeout> | null) {
      visionSavedTimer = val;
    },
  };

  function applySettingsToForm(settings: ExtensionSettings): void {
    if (!dirtyFields.has('captionSource')) {
      captionSourceSelect.value = settings.captionSource;
    }

    if (!dirtyFields.has('visionProvider')) {
      visionProviderSelect.value = settings.visionProvider;
    }

    if (!dirtyFields.has('visionApiKey')) {
      visionApiKeyInput.type = 'password';
      toggleVisionKeyVisibility.textContent = 'Show';
      visionApiKeyInput.value = settings.visionApiKey;
      lastSavedVisionKey = settings.visionApiKey;
      showSavedIndicator(
        visionApiKeySaved,
        () => Boolean(lastSavedVisionKey),
        visionTimerBox,
        settings.visionApiKey ? 'Saved locally' : '',
      );
    }

    if (!dirtyFields.has('visionModel')) {
      visionModelInput.value = settings.visionModel;
      lastSavedVisionModel = settings.visionModel;
    }

    if (!dirtyFields.has('visionEndpoint')) {
      visionEndpointInput.value = settings.visionEndpoint;
      lastSavedVisionEndpoint = settings.visionEndpoint;
    }

    if (!dirtyFields.has('deepseekApiKey')) {
      apiKeyInput.type = 'password';
      toggleKeyVisibility.textContent = 'Show';
      apiKeyInput.value = settings.deepseekApiKey;
      lastSavedDeepSeekKey = settings.deepseekApiKey;
      showSavedIndicator(
        apiKeySaved,
        () => Boolean(lastSavedDeepSeekKey),
        deepSeekTimerBox,
        settings.deepseekApiKey ? 'Saved locally' : '',
      );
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

    updateRegionControls();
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
      case 'vision_active':
        if (status.warning) {
          stateBadge.classList.add('badge-waiting');
          stateBadge.textContent = 'Vision API';
          statusDot.classList.add('dot-waiting');
        } else {
          stateBadge.classList.add('badge-live');
          stateBadge.textContent = 'Vision API';
          statusDot.classList.add('dot-live');
        }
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

    statusMessage.textContent = status.message || 'Ready — Native CC or Vision API';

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

    updateRegionControls();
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
    updateRegionControls();
    await broadcastSettings(updated);
  }

  async function persistDeepSeekApiKey(forceNotify = false): Promise<void> {
    const trimmed = apiKeyInput.value.trim();
    if (!forceNotify && trimmed === lastSavedDeepSeekKey) {
      return;
    }

    const updated = await trackSave(saveApiKey(trimmed));
    lastSavedDeepSeekKey = updated.deepseekApiKey;
    showSavedIndicator(
      apiKeySaved,
      () => Boolean(lastSavedDeepSeekKey),
      deepSeekTimerBox,
      updated.deepseekApiKey ? 'Saved' : 'Cleared',
      true,
    );
    await broadcastSettings(updated);
  }

  async function persistVisionApiKey(forceNotify = false): Promise<void> {
    const trimmed = visionApiKeyInput.value.trim();
    if (!forceNotify && trimmed === lastSavedVisionKey) {
      return;
    }

    const updated = await trackSave(saveVisionApiKey(trimmed));
    lastSavedVisionKey = updated.visionApiKey;
    showSavedIndicator(
      visionApiKeySaved,
      () => Boolean(lastSavedVisionKey),
      visionTimerBox,
      updated.visionApiKey ? 'Saved' : 'Cleared',
      true,
    );
    await broadcastSettings(updated);
  }

  async function persistVisionTextFields(): Promise<void> {
    const model = visionModelInput.value.trim();
    const endpoint = visionEndpointInput.value.trim();
    const patch: Partial<ExtensionSettings> = {};
    if (model !== lastSavedVisionModel) {
      patch.visionModel = model;
    }
    if (endpoint !== lastSavedVisionEndpoint) {
      patch.visionEndpoint = endpoint;
    }
    if (Object.keys(patch).length === 0) {
      return;
    }

    const updated = await trackSave(saveSettings(patch));
    lastSavedVisionModel = updated.visionModel;
    lastSavedVisionEndpoint = updated.visionEndpoint;
    await broadcastSettings(updated);
  }

  async function flushPendingSaves(): Promise<void> {
    await persistVisionApiKey(false);
    await persistVisionTextFields();
    await persistDeepSeekApiKey(false);
    await pendingSave;
  }

  // 1. Populate controls and attach all listeners synchronously before any async Chrome API calls,
  //    so user interactions work immediately even while the MV3 service worker wakes up.
  populateSelectOptions();

  settingsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    dirtyFields.add('visionApiKey');
    dirtyFields.add('deepseekApiKey');
    dirtyFields.add('visionModel');
    dirtyFields.add('visionEndpoint');
    void flushPendingSaves();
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
        type: 'OPEN_CAPTURE_REGION_EDITOR',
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
        type: 'RESET_CAPTURE_REGION',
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

  captionSourceSelect.addEventListener('change', () => {
    dirtyFields.add('captionSource');
    const nextSource = captionSourceSelect.value as CaptionSource;
    updateRegionControls();
    void persistAndBroadcast({ captionSource: nextSource });
  });

  visionProviderSelect.addEventListener('change', () => {
    dirtyFields.add('visionProvider');
    dirtyFields.add('visionModel');
    dirtyFields.add('visionEndpoint');
    const nextProvider = visionProviderSelect.value as VisionProviderId;
    const preset = getVisionProviderPreset(nextProvider);

    if (nextProvider !== 'custom') {
      visionEndpointInput.value = preset.endpoint;
      visionModelInput.value = preset.defaultModel;
      lastSavedVisionEndpoint = preset.endpoint;
      lastSavedVisionModel = preset.defaultModel;
      void persistAndBroadcast({
        visionProvider: nextProvider,
        visionEndpoint: preset.endpoint,
        visionModel: preset.defaultModel,
      });
    } else {
      const endpoint = visionEndpointInput.value.trim();
      const model = visionModelInput.value.trim();
      lastSavedVisionEndpoint = endpoint;
      lastSavedVisionModel = model;
      void persistAndBroadcast({
        visionProvider: nextProvider,
        visionEndpoint: endpoint,
        visionModel: model,
      });
    }
  });

  toggleVisionKeyVisibility.addEventListener('click', () => {
    const masked = visionApiKeyInput.type === 'password';
    visionApiKeyInput.type = masked ? 'text' : 'password';
    toggleVisionKeyVisibility.textContent = masked ? 'Hide' : 'Show';
  });

  saveVisionKeyBtn.addEventListener('click', () => {
    dirtyFields.add('visionApiKey');
    void persistVisionApiKey(true);
  });

  visionApiKeyInput.addEventListener('input', () => {
    dirtyFields.add('visionApiKey');
    void persistVisionApiKey(false);
  });

  visionApiKeyInput.addEventListener('change', () => {
    dirtyFields.add('visionApiKey');
    void persistVisionApiKey(true);
  });

  visionApiKeyInput.addEventListener('blur', () => {
    void persistVisionApiKey(false);
  });

  visionModelInput.addEventListener('input', () => {
    dirtyFields.add('visionModel');
    void persistVisionTextFields();
  });

  visionModelInput.addEventListener('change', () => {
    dirtyFields.add('visionModel');
    void persistVisionTextFields();
  });

  visionModelInput.addEventListener('blur', () => {
    void persistVisionTextFields();
  });

  visionEndpointInput.addEventListener('input', () => {
    dirtyFields.add('visionEndpoint');
    void persistVisionTextFields();
  });

  visionEndpointInput.addEventListener('change', () => {
    dirtyFields.add('visionEndpoint');
    void persistVisionTextFields();
  });

  visionEndpointInput.addEventListener('blur', () => {
    void persistVisionTextFields();
  });

  toggleKeyVisibility.addEventListener('click', () => {
    const masked = apiKeyInput.type === 'password';
    apiKeyInput.type = masked ? 'text' : 'password';
    toggleKeyVisibility.textContent = masked ? 'Hide' : 'Show';
  });

  saveKeyBtn.addEventListener('click', () => {
    dirtyFields.add('deepseekApiKey');
    void persistDeepSeekApiKey(true);
  });

  apiKeyInput.addEventListener('input', () => {
    dirtyFields.add('deepseekApiKey');
    void persistDeepSeekApiKey(false);
  });

  apiKeyInput.addEventListener('change', () => {
    dirtyFields.add('deepseekApiKey');
    void persistDeepSeekApiKey(true);
  });

  apiKeyInput.addEventListener('blur', () => {
    void persistDeepSeekApiKey(false);
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
      void flushPendingSaves();
    });
  }

  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') {
      void flushPendingSaves();
    }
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
