import {
  CAPTION_MODES,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
} from '../lib/constants';
import { loadSettings, saveApiKey, saveSettings } from '../lib/storage';
import type {
  CaptionMode,
  ExtensionSettings,
  RuntimeMessage,
  SessionStatus,
} from '../types/protocol';

function getElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required popup element #${id}`);
  }
  return el as T;
}

const stateBadge = getElement<HTMLSpanElement>('stateBadge');
const toggleBtn = getElement<HTMLButtonElement>('toggleBtn');
const statusDot = getElement<HTMLSpanElement>('statusDot');
const statusMessage = getElement<HTMLSpanElement>('statusMessage');
const statusDetail = getElement<HTMLParagraphElement>('statusDetail');

const settingsForm = getElement<HTMLFormElement>('settingsForm');
const apiKeyInput = getElement<HTMLInputElement>('apiKeyInput');
const apiKeySaved = getElement<HTMLSpanElement>('apiKeySaved');
const toggleKeyVisibility = getElement<HTMLButtonElement>('toggleKeyVisibility');
const saveKeyBtn = getElement<HTMLButtonElement>('saveKeyBtn');
const modeSelect = getElement<HTMLSelectElement>('modeSelect');
const sourceLanguageSelect = getElement<HTMLSelectElement>('sourceLanguageSelect');
const languageSelect = getElement<HTMLSelectElement>('languageSelect');
const fontSizeInput = getElement<HTMLInputElement>('fontSizeInput');
const fontSizeValue = getElement<HTMLSpanElement>('fontSizeValue');

let currentTabId: number | null = null;
let lastSavedApiKey = '';
let currentStatus: SessionStatus = {
  active: false,
  tabId: null,
  phase: 'idle',
  message: 'Ready — Translates native video captions',
};
let savedBadgeTimer: number | null = null;

function populateSelectOptions(): void {
  for (const mode of CAPTION_MODES) {
    const opt = document.createElement('option');
    opt.value = mode.value;
    opt.textContent = mode.label;
    modeSelect.appendChild(opt);
  }

  for (const lang of SOURCE_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    sourceLanguageSelect.appendChild(opt);
  }

  for (const lang of TARGET_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    languageSelect.appendChild(opt);
  }
}

function showApiKeyIndicator(text: string, transient = false): void {
  if (savedBadgeTimer !== null) {
    window.clearTimeout(savedBadgeTimer);
    savedBadgeTimer = null;
  }

  if (!text) {
    apiKeySaved.classList.add('hidden');
    return;
  }

  apiKeySaved.textContent = text;
  apiKeySaved.classList.remove('hidden');

  if (transient) {
    savedBadgeTimer = window.setTimeout(() => {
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
  apiKeyInput.type = 'password';
  toggleKeyVisibility.textContent = 'Show';
  apiKeyInput.value = settings.deepseekApiKey;
  lastSavedApiKey = settings.deepseekApiKey;
  showApiKeyIndicator(settings.deepseekApiKey ? 'Saved locally' : '');

  modeSelect.value = settings.captionMode;
  sourceLanguageSelect.value = settings.sourceLanguage;
  languageSelect.value = settings.targetLanguage;
  languageSelect.disabled = settings.captionMode === 'cleanup_only';
  fontSizeInput.value = String(settings.fontSize);
  fontSizeValue.textContent = `${settings.fontSize}px`;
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

  statusMessage.textContent = status.message || 'Ready — Translates native video captions';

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

async function persistAndBroadcast(partial: Partial<ExtensionSettings>): Promise<void> {
  const updated = await saveSettings(partial);
  languageSelect.disabled = updated.captionMode === 'cleanup_only';
  await broadcastSettings(updated);
}

async function persistApiKey(forceNotify = false): Promise<void> {
  const trimmed = apiKeyInput.value.trim();
  if (!forceNotify && trimmed === lastSavedApiKey) {
    return;
  }

  const updated = await saveApiKey(trimmed);
  lastSavedApiKey = updated.deepseekApiKey;
  showApiKeyIndicator(updated.deepseekApiKey ? 'Saved' : 'Cleared', true);
  await broadcastSettings(updated);
}

async function init(): Promise<void> {
  populateSelectOptions();

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = activeTab?.id ?? null;

  const settings = await loadSettings();
  applySettingsToForm(settings);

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

  settingsForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void persistApiKey(true);
  });

  toggleBtn.addEventListener('click', async () => {
    toggleBtn.disabled = true;
    try {
      // Ensure any just-pasted API key is persisted before starting
      await persistApiKey(false);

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

  toggleKeyVisibility.addEventListener('click', () => {
    const masked = apiKeyInput.type === 'password';
    apiKeyInput.type = masked ? 'text' : 'password';
    toggleKeyVisibility.textContent = masked ? 'Hide' : 'Show';
  });

  saveKeyBtn.addEventListener('click', () => {
    void persistApiKey(true);
  });

  // Immediately persist on input, change, blur, and popup close so pasted keys are never lost
  apiKeyInput.addEventListener('input', () => {
    void persistApiKey(false);
  });

  apiKeyInput.addEventListener('change', () => {
    void persistApiKey(true);
  });

  apiKeyInput.addEventListener('blur', () => {
    void persistApiKey(false);
  });

  window.addEventListener('pagehide', () => {
    void persistApiKey(false);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void persistApiKey(false);
    }
  });

  modeSelect.addEventListener('change', () => {
    void persistAndBroadcast({ captionMode: modeSelect.value as CaptionMode });
  });

  sourceLanguageSelect.addEventListener('change', () => {
    void persistAndBroadcast({ sourceLanguage: sourceLanguageSelect.value });
  });

  languageSelect.addEventListener('change', () => {
    void persistAndBroadcast({ targetLanguage: languageSelect.value });
  });

  fontSizeInput.addEventListener('input', () => {
    const nextSize = Number(fontSizeInput.value);
    fontSizeValue.textContent = `${nextSize}px`;
    void persistAndBroadcast({ fontSize: nextSize });
  });

  chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
    if (message?.type === 'STATUS_UPDATE') {
      renderStatus(message.status);
    }
  });
}

void init();
