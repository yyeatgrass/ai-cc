import { CaptionStateManager } from '../lib/captions';
import {
  API_KEY_STORAGE_KEY,
  STATUS_CHECKING,
  STATUS_LISTENING,
  STATUS_READY,
  STATUS_WAITING,
  STORAGE_KEY,
} from '../lib/constants';
import { processCaptionWithDeepSeek } from '../lib/deepseek';
import { deriveNativeCcStatus } from '../lib/original-cc';
import { loadSettings } from '../lib/storage';
import type {
  ExtensionSettings,
  OriginalCcProbeResult,
  RuntimeMessage,
  SessionStatus,
} from '../types/protocol';

let activeTabId: number | null = null;
let currentStatus: SessionStatus = {
  active: false,
  tabId: null,
  phase: 'idle',
  message: STATUS_READY,
};

const captionState = new CaptionStateManager();

let cachedSettings: ExtensionSettings | null = null;
let sessionToken = 0;
let captionSeq = 0;
let lastRenderedCaptionSeq = 0;

function isRestrictedUrl(url: string | undefined): boolean {
  if (!url) return true;
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('https://chromewebstore.google.com/') ||
    url.startsWith('https://chrome.google.com/webstore/')
  );
}

async function getLatestSettings(): Promise<ExtensionSettings> {
  if (!cachedSettings) {
    cachedSettings = await loadSettings();
  }
  return cachedSettings;
}

async function ensureContentScript(tabId: number): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'CONTENT_PING' } satisfies RuntimeMessage);
    return;
  } catch {
    // Content script not yet injected on this tab
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  });
}

async function sendToTab<T = unknown>(
  tabId: number,
  message: RuntimeMessage,
): Promise<T | undefined> {
  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as T;
  } catch {
    // Tab may have navigated or closed
    return undefined;
  }
}

function broadcastStatus(status: SessionStatus): void {
  currentStatus = status;
  if (status.tabId !== null) {
    void sendToTab(status.tabId, { type: 'CONTENT_STATUS', status });
  }
  chrome.runtime
    .sendMessage({ type: 'STATUS_UPDATE', status } satisfies RuntimeMessage)
    .catch(() => {
      // Popup may not be open
    });
}

async function processNativeCaption(
  tabId: number,
  text: string,
  trackLanguage?: string,
): Promise<void> {
  const tokenAtStart = sessionToken;
  const seq = ++captionSeq;
  const settings = await getLatestSettings();
  const modeAtCall = settings.captionMode;

  const effectiveSourceLanguage =
    settings.sourceLanguage && settings.sourceLanguage !== 'auto'
      ? settings.sourceLanguage
      : trackLanguage;

  const processed = await processCaptionWithDeepSeek({
    rawText: text,
    apiKey: settings.deepseekApiKey,
    mode: modeAtCall,
    sourceLanguage: effectiveSourceLanguage,
    targetLanguage: settings.targetLanguage,
    recentContext: captionState.getRecentContext(),
  });

  if (tokenAtStart !== sessionToken || activeTabId !== tabId) {
    return;
  }

  // Drop out-of-order slower responses if a newer caption already rendered
  if (seq < lastRenderedCaptionSeq) {
    return;
  }
  lastRenderedCaptionSeq = seq;

  const caption = captionState.commit(text, modeAtCall, processed, Date.now());

  await sendToTab(tabId, {
    type: 'CONTENT_SHOW_CAPTION',
    caption,
  });

  broadcastStatus({
    active: true,
    tabId,
    phase: 'listening',
    message: STATUS_LISTENING,
    warning: caption.isFallback ? caption.note : undefined,
  });
}

async function handleStartCapture(requestedTabId?: number): Promise<SessionStatus> {
  let tab: chrome.tabs.Tab | undefined;
  if (typeof requestedTabId === 'number') {
    tab = await chrome.tabs.get(requestedTabId);
  } else {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = active;
  }

  if (!tab || typeof tab.id !== 'number') {
    const status: SessionStatus = {
      active: false,
      tabId: null,
      phase: 'error',
      message: 'No active tab found',
      error: 'Open a tab with a playing video and try again.',
    };
    broadcastStatus(status);
    return status;
  }

  if (isRestrictedUrl(tab.url)) {
    const status: SessionStatus = {
      active: false,
      tabId: null,
      phase: 'error',
      message: 'Cannot monitor this page',
      error: 'Chrome restricts extensions on internal browser and Web Store pages.',
    };
    broadcastStatus(status);
    return status;
  }

  const tabId = tab.id;

  // Cleanly stop any prior session before starting a fresh one.
  if (activeTabId !== null) {
    await handleStopCapture();
  }

  const settings = await loadSettings();
  cachedSettings = settings;
  sessionToken++;
  const tokenAtStart = sessionToken;
  captionSeq = 0;
  lastRenderedCaptionSeq = 0;
  captionState.reset();

  try {
    await ensureContentScript(tabId);
    await sendToTab(tabId, {
      type: 'CONTENT_UPDATE_STYLE',
      fontSize: settings.fontSize,
    });

    activeTabId = tabId;
    broadcastStatus({
      active: true,
      tabId,
      phase: 'starting',
      message: STATUS_CHECKING,
    });

    const monitorRes = await sendToTab<{ ok?: boolean; probe?: OriginalCcProbeResult }>(tabId, {
      type: 'CONTENT_START_CC_MONITOR',
      sourceLanguage: settings.sourceLanguage,
    });

    if (tokenAtStart !== sessionToken || activeTabId !== tabId) {
      return currentStatus;
    }

    const probe: OriginalCcProbeResult = monitorRes?.probe ?? {
      hasTrack: false,
      hasLoadedCues: false,
      hasDomCaption: false,
    };

    const status = deriveNativeCcStatus(tabId, probe);
    broadcastStatus(status);

    if (probe.initialText) {
      void processNativeCaption(tabId, probe.initialText, probe.trackLanguage);
    }

    return currentStatus;
  } catch (err) {
    activeTabId = null;
    const errorMessage =
      err instanceof Error ? err.message : 'Unable to start captions on this tab.';
    const errorStatus: SessionStatus = {
      active: false,
      tabId: null,
      phase: 'error',
      message: 'Failed to start captions',
      error: errorMessage,
    };
    broadcastStatus(errorStatus);
    return errorStatus;
  }
}

async function handleStopCapture(): Promise<SessionStatus> {
  const previousTabId = activeTabId ?? currentStatus.tabId;
  sessionToken++;
  activeTabId = null;
  captionState.reset();

  if (previousTabId !== null) {
    await sendToTab(previousTabId, { type: 'CONTENT_STOP' });
  }

  const idleStatus: SessionStatus = {
    active: false,
    tabId: null,
    phase: 'idle',
    message: STATUS_READY,
  };
  broadcastStatus(idleStatus);
  return idleStatus;
}

async function handleSettingsUpdated(settings: ExtensionSettings): Promise<void> {
  const previous = cachedSettings;
  cachedSettings = settings;

  if (activeTabId !== null) {
    if (!previous || previous.fontSize !== settings.fontSize) {
      await sendToTab(activeTabId, {
        type: 'CONTENT_UPDATE_STYLE',
        fontSize: settings.fontSize,
      });
    }
    if (!previous || previous.sourceLanguage !== settings.sourceLanguage) {
      await sendToTab(activeTabId, {
        type: 'CONTENT_UPDATE_SOURCE_LANGUAGE',
        sourceLanguage: settings.sourceLanguage,
      });
    }
  }
}

// Keep background and active tab synced even if the popup closes immediately after saving.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (!(STORAGE_KEY in changes) && !(API_KEY_STORAGE_KEY in changes)) return;

  void loadSettings().then((settings) => handleSettingsUpdated(settings));
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  switch (message.type) {
    case 'START_CAPTURE': {
      void handleStartCapture(message.tabId).then((status) => {
        sendResponse({ ok: status.phase !== 'error', status });
      });
      return true;
    }

    case 'STOP_CAPTURE': {
      void handleStopCapture().then((status) => {
        sendResponse({ ok: true, status });
      });
      return true;
    }

    case 'GET_STATUS': {
      sendResponse({ ok: true, status: currentStatus });
      return false;
    }

    case 'SETTINGS_UPDATED': {
      void handleSettingsUpdated(message.settings).then(() => {
        sendResponse({ ok: true });
      });
      return true;
    }

    case 'ORIGINAL_CC_TEXT': {
      const senderTabId = sender.tab?.id;
      if (
        activeTabId === null ||
        (typeof senderTabId === 'number' && senderTabId !== activeTabId)
      ) {
        sendResponse({ ok: false });
        return false;
      }

      if (currentStatus.phase !== 'listening') {
        broadcastStatus({
          active: true,
          tabId: activeTabId,
          phase: 'listening',
          message: STATUS_LISTENING,
        });
      }

      void processNativeCaption(activeTabId, message.text, message.trackLanguage);
      sendResponse({ ok: true });
      return false;
    }

    case 'ORIGINAL_CC_STATUS': {
      const senderTabId = sender.tab?.id;
      if (
        activeTabId === null ||
        (typeof senderTabId === 'number' && senderTabId !== activeTabId)
      ) {
        sendResponse({ ok: false });
        return false;
      }

      if (message.available) {
        if (currentStatus.phase !== 'listening') {
          broadcastStatus({
            active: true,
            tabId: activeTabId,
            phase: 'listening',
            message: STATUS_LISTENING,
          });
        }
      } else if (currentStatus.phase !== 'waiting') {
        broadcastStatus({
          active: true,
          tabId: activeTabId,
          phase: 'waiting',
          message: STATUS_WAITING,
        });
      }

      sendResponse({ ok: true });
      return false;
    }

    default:
      return false;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeTabId === tabId) {
    void handleStopCapture();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (activeTabId !== tabId) return;

  if (changeInfo.status === 'complete') {
    if (isRestrictedUrl(tab.url)) {
      void handleStopCapture();
      return;
    }

    const tokenAtNav = sessionToken;
    // Re-inject overlay and native CC monitor after full page navigation
    void (async () => {
      try {
        const settings = await getLatestSettings();
        await ensureContentScript(tabId);
        await sendToTab(tabId, {
          type: 'CONTENT_UPDATE_STYLE',
          fontSize: settings.fontSize,
        });
        const monitorRes = await sendToTab<{ ok?: boolean; probe?: OriginalCcProbeResult }>(tabId, {
          type: 'CONTENT_START_CC_MONITOR',
          sourceLanguage: settings.sourceLanguage,
        });

        if (tokenAtNav !== sessionToken || activeTabId !== tabId) return;

        const probe: OriginalCcProbeResult = monitorRes?.probe ?? {
          hasTrack: false,
          hasLoadedCues: false,
          hasDomCaption: false,
        };

        const status = deriveNativeCcStatus(tabId, probe);
        broadcastStatus(status);

        if (probe.initialText) {
          void processNativeCaption(tabId, probe.initialText, probe.trackLanguage);
        }
      } catch {
        // Ignore transient injection errors
      }
    })();
  }
});
