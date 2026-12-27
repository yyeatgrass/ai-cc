import { loadSettings } from '../lib/storage';
import type { ExtensionSettings, RuntimeMessage, SessionStatus } from '../types/protocol';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';

let currentStatus: SessionStatus = {
  active: false,
  tabId: null,
  phase: 'idle',
  message: 'Ready',
};

let creatingOffscreen: Promise<void> | null = null;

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

async function hasOffscreenDocument(): Promise<boolean> {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  if ('getContexts' in chrome.runtime) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) {
    return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [
      chrome.offscreen.Reason.USER_MEDIA,
      chrome.offscreen.Reason.AUDIO_PLAYBACK,
    ],
    justification:
      'Capture active tab audio for local Whisper speech-to-text while keeping tab audio audible.',
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function closeOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // Ignore if already closed
    }
  }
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

async function sendToTab(tabId: number, message: RuntimeMessage): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Tab may have navigated or closed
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
      message: 'Cannot capture this page',
      error: 'Chrome restricts extensions on internal browser and Web Store pages.',
    };
    broadcastStatus(status);
    return status;
  }

  const tabId = tab.id;

  // If capturing a different tab, stop the previous session first.
  if (currentStatus.active && currentStatus.tabId !== null && currentStatus.tabId !== tabId) {
    await handleStopCapture();
  }

  const settings = await loadSettings();

  try {
    await ensureContentScript(tabId);
    await sendToTab(tabId, {
      type: 'CONTENT_UPDATE_STYLE',
      fontSize: settings.fontSize,
    });

    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tabId,
    });

    await ensureOffscreenDocument();

    const startingStatus: SessionStatus = {
      active: true,
      tabId,
      phase: 'starting',
      message: 'Starting tab audio capture…',
    };
    broadcastStatus(startingStatus);

    await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START',
      tabId,
      streamId,
      settings,
    } satisfies RuntimeMessage);

    return currentStatus;
  } catch (err) {
    const errorMessage =
      err instanceof Error ? err.message : 'Unable to start tab audio capture.';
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
  const previousTabId = currentStatus.tabId;

  if (await hasOffscreenDocument()) {
    try {
      await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP' } satisfies RuntimeMessage);
    } catch {
      // Offscreen document may already be closing
    }
    await closeOffscreenDocument();
  }

  if (previousTabId !== null) {
    await sendToTab(previousTabId, { type: 'CONTENT_STOP' });
  }

  const idleStatus: SessionStatus = {
    active: false,
    tabId: null,
    phase: 'idle',
    message: 'Ready',
  };
  broadcastStatus(idleStatus);
  return idleStatus;
}

async function handleSettingsUpdated(settings: ExtensionSettings): Promise<void> {
  if (currentStatus.active && currentStatus.tabId !== null) {
    await sendToTab(currentStatus.tabId, {
      type: 'CONTENT_UPDATE_STYLE',
      fontSize: settings.fontSize,
    });
  }

  if (await hasOffscreenDocument()) {
    try {
      await chrome.runtime.sendMessage({
        type: 'OFFSCREEN_UPDATE_SETTINGS',
        settings,
      } satisfies RuntimeMessage);
    } catch {
      // Ignore if offscreen not listening
    }
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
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

    case 'STATUS_UPDATE': {
      currentStatus = message.status;
      if (message.status.tabId !== null) {
        void sendToTab(message.status.tabId, {
          type: 'CONTENT_STATUS',
          status: message.status,
        });
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'CAPTION_UPDATE': {
      void sendToTab(message.tabId, {
        type: 'CONTENT_SHOW_CAPTION',
        caption: message.caption,
      });
      sendResponse({ ok: true });
      return false;
    }

    default:
      return false;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (currentStatus.active && currentStatus.tabId === tabId) {
    void handleStopCapture();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!currentStatus.active || currentStatus.tabId !== tabId) return;

  if (changeInfo.status === 'complete') {
    if (isRestrictedUrl(tab.url)) {
      void handleStopCapture();
      return;
    }
    // Re-inject overlay after full page navigation while tabCapture remains active
    void (async () => {
      try {
        const settings = await loadSettings();
        await ensureContentScript(tabId);
        await sendToTab(tabId, {
          type: 'CONTENT_UPDATE_STYLE',
          fontSize: settings.fontSize,
        });
        await sendToTab(tabId, {
          type: 'CONTENT_STATUS',
          status: currentStatus,
        });
      } catch {
        // Ignore transient injection errors
      }
    })();
  }
});
