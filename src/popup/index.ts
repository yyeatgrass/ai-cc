import { CAPTION_MODES, TARGET_LANGUAGES, WHISPER_MODELS } from '../lib/constants';
import { loadSettings, saveSettings } from '../lib/storage';
import type {
  CaptionMode,
  ExtensionSettings,
  RuntimeMessage,
  SessionStatus,
  WhisperModelId,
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
const progressWrap = getElement<HTMLDivElement>('progressWrap');
const progressFill = getElement<HTMLDivElement>('progressFill');
const progressLabel = getElement<HTMLSpanElement>('progressLabel');
const statusDetail = getElement<HTMLParagraphElement>('statusDetail');

const apiKeyInput = getElement<HTMLInputElement>('apiKeyInput');
const apiKeySaved = getElement<HTMLSpanElement>('apiKeySaved');
const toggleKeyVisibility = getElement<HTMLButtonElement>('toggleKeyVisibility');
const modeSelect = getElement<HTMLSelectElement>('modeSelect');
const languageSelect = getElement<HTMLSelectElement>('languageSelect');
const modelSelect = getElement<HTMLSelectElement>('modelSelect');
const modelHint = getElement<HTMLParagraphElement>('modelHint');
const fontSizeInput = getElement<HTMLInputElement>('fontSizeInput');
const fontSizeValue = getElement<HTMLSpanElement>('fontSizeValue');

let currentTabId: number | null = null;
let currentStatus: SessionStatus = {
  active: false,
  tabId: null,
  phase: 'idle',
  message: 'Ready to capture active tab audio',
};
let savedBadgeTimer: number | null = null;

function populateSelectOptions(): void {
  for (const mode of CAPTION_MODES) {
    const opt = document.createElement('option');
    opt.value = mode.value;
    opt.textContent = mode.label;
    modeSelect.appendChild(opt);
  }

  for (const lang of TARGET_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    languageSelect.appendChild(opt);
  }

  for (const model of WHISPER_MODELS) {
    const opt = document.createElement('option');
    opt.value = model.id;
    opt.textContent = model.label;
    modelSelect.appendChild(opt);
  }
}

function updateModelHint(modelId: WhisperModelId): void {
  const found = WHISPER_MODELS.find((m) => m.id === modelId);
  modelHint.textContent = found ? found.description : '';
}

function applySettingsToForm(settings: ExtensionSettings): void {
  apiKeyInput.value = settings.deepseekApiKey;
  modeSelect.value = settings.captionMode;
  languageSelect.value = settings.targetLanguage;
  languageSelect.disabled = settings.captionMode === 'cleanup_only';
  modelSelect.value = settings.whisperModel;
  updateModelHint(settings.whisperModel);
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
    case 'loading_model':
    case 'starting':
      stateBadge.classList.add('badge-loading');
      stateBadge.textContent = status.phase === 'loading_model' ? 'Loading' : 'Starting';
      statusDot.classList.add('dot-loading');
      break;
    case 'listening':
    case 'transcribing':
      stateBadge.classList.add('badge-live');
      stateBadge.textContent = status.phase === 'transcribing' ? 'Transcribing' : 'Live';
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

  statusMessage.textContent = status.message || 'Ready';

  if (status.phase === 'loading_model' && typeof status.modelProgress === 'number') {
    progressWrap.classList.remove('hidden');
    progressFill.style.width = `${status.modelProgress}%`;
    progressLabel.textContent = `${status.modelProgress}%`;
  } else {
    progressWrap.classList.add('hidden');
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
}

async function persistAndBroadcast(
  partial: Partial<ExtensionSettings>,
  showApiSaved = false,
): Promise<void> {
  const updated = await saveSettings(partial);
  languageSelect.disabled = updated.captionMode === 'cleanup_only';
  updateModelHint(updated.whisperModel);

  if (showApiSaved) {
    apiKeySaved.classList.remove('hidden');
    if (savedBadgeTimer !== null) {
      window.clearTimeout(savedBadgeTimer);
    }
    savedBadgeTimer = window.setTimeout(() => {
      apiKeySaved.classList.add('hidden');
    }, 1800);
  }

  await chrome.runtime.sendMessage({
    type: 'SETTINGS_UPDATED',
    settings: updated,
  } satisfies RuntimeMessage);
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

  toggleBtn.addEventListener('click', async () => {
    toggleBtn.disabled = true;
    try {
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

  let keyDebounce: number | null = null;
  apiKeyInput.addEventListener('input', () => {
    if (keyDebounce !== null) {
      window.clearTimeout(keyDebounce);
    }
    keyDebounce = window.setTimeout(() => {
      void persistAndBroadcast({ deepseekApiKey: apiKeyInput.value }, true);
    }, 350);
  });

  apiKeyInput.addEventListener('blur', () => {
    if (keyDebounce !== null) {
      window.clearTimeout(keyDebounce);
      keyDebounce = null;
    }
    void persistAndBroadcast({ deepseekApiKey: apiKeyInput.value }, true);
  });

  modeSelect.addEventListener('change', () => {
    void persistAndBroadcast({ captionMode: modeSelect.value as CaptionMode });
  });

  languageSelect.addEventListener('change', () => {
    void persistAndBroadcast({ targetLanguage: languageSelect.value });
  });

  modelSelect.addEventListener('change', () => {
    void persistAndBroadcast({ whisperModel: modelSelect.value as WhisperModelId });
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
