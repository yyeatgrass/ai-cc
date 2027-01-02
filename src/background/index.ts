import { CaptionStateManager } from '../lib/captions';
import { API_KEY_STORAGE_KEY, STORAGE_KEY } from '../lib/constants';
import { processTranscriptWithDeepSeek } from '../lib/deepseek';
import {
  CaptionSourceController,
  formatSourceListeningMessage,
} from '../lib/source-controller';
import { loadSettings } from '../lib/storage';
import type {
  ExtensionSettings,
  OriginalCcProbeResult,
  RuntimeMessage,
  SessionStatus,
} from '../types/protocol';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
const TRACK_LOAD_WATCHDOG_MS = 3_500;

let currentStatus: SessionStatus = {
  active: false,
  tabId: null,
  phase: 'idle',
  message: 'Ready',
};

const sourceController = new CaptionSourceController();
const originalCcState = new CaptionStateManager();

let cachedSettings: ExtensionSettings | null = null;
let creatingOffscreen: Promise<void> | null = null;
let trackWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
let sessionToken = 0;
let originalCcSeq = 0;
let lastRenderedOriginalCcSeq = 0;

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

function clearTrackWatchdog(): void {
  if (trackWatchdogTimer !== null) {
    clearTimeout(trackWatchdogTimer);
    trackWatchdogTimer = null;
  }
}

async function getLatestSettings(): Promise<ExtensionSettings> {
  if (!cachedSettings) {
    cachedSettings = await loadSettings();
  }
  return cachedSettings;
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

async function teardownOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) {
    try {
      await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP' } satisfies RuntimeMessage);
    } catch {
      // Offscreen document may already be closing
    }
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

async function sendToTab<T = unknown>(tabId: number, message: RuntimeMessage): Promise<T | undefined> {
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

async function startSpeechFallback(tabId: number, tokenAtStart: number): Promise<void> {
  clearTrackWatchdog();
  const settings = await getLatestSettings();

  if (
    tokenAtStart !== sessionToken ||
    !sourceController.isActive() ||
    sourceController.getActiveTabId() !== tabId ||
    sourceController.getActiveSource() !== 'speech'
  ) {
    return;
  }

  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tabId,
    });

    if (
      tokenAtStart !== sessionToken ||
      !sourceController.isActive() ||
      sourceController.getActiveSource() !== 'speech'
    ) {
      return;
    }

    await ensureOffscreenDocument();

    if (
      tokenAtStart !== sessionToken ||
      !sourceController.isActive() ||
      sourceController.getActiveSource() !== 'speech'
    ) {
      await teardownOffscreenDocument();
      return;
    }

    broadcastStatus({
      active: true,
      tabId,
      phase: 'starting',
      source: 'speech',
      message: 'Starting Speech / Whisper capture…',
    });

    await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_START',
      tabId,
      streamId,
      settings,
    } satisfies RuntimeMessage);
  } catch (err) {
    if (tokenAtStart !== sessionToken) return;
    const errorMessage =
      err instanceof Error ? err.message : 'Unable to start tab audio capture.';
    sourceController.stopSession();
    broadcastStatus({
      active: false,
      tabId: null,
      phase: 'error',
      source: 'speech',
      message: 'Failed to start Speech / Whisper fallback',
      error: errorMessage,
    });
  }
}

async function processOriginalCcText(
  tabId: number,
  text: string,
  trackLanguage?: string,
): Promise<void> {
  const tokenAtStart = sessionToken;
  const seq = ++originalCcSeq;
  const settings = await getLatestSettings();
  const modeAtCall = settings.captionMode;

  const effectiveSourceLanguage =
    settings.sourceLanguage && settings.sourceLanguage !== 'auto'
      ? settings.sourceLanguage
      : trackLanguage;

  const processed = await processTranscriptWithDeepSeek({
    rawTranscript: text,
    apiKey: settings.deepseekApiKey,
    mode: modeAtCall,
    sourceLanguage: effectiveSourceLanguage,
    targetLanguage: settings.targetLanguage,
    inputSource: 'original_cc',
    recentContext: originalCcState.getRecentContext(),
  });

  if (
    tokenAtStart !== sessionToken ||
    !sourceController.isActive() ||
    sourceController.getActiveTabId() !== tabId ||
    sourceController.getActiveSource() !== 'original_cc'
  ) {
    return;
  }

  // Drop out-of-order slower responses if a newer caption already rendered
  if (seq < lastRenderedOriginalCcSeq) {
    return;
  }
  lastRenderedOriginalCcSeq = seq;

  const caption = originalCcState.commit(
    text,
    modeAtCall,
    processed,
    Date.now(),
    'original_cc',
  );

  await sendToTab(tabId, {
    type: 'CONTENT_SHOW_CAPTION',
    caption,
  });

  broadcastStatus({
    active: true,
    tabId,
    phase: 'listening',
    source: 'original_cc',
    message: formatSourceListeningMessage('original_cc'),
    warning: caption.isFallback ? caption.note : undefined,
  });
}

function scheduleTrackWatchdog(tabId: number, tokenAtStart: number): void {
  clearTrackWatchdog();
  trackWatchdogTimer = setTimeout(() => {
    trackWatchdogTimer = null;
    if (tokenAtStart !== sessionToken) return;

    const action = sourceController.handleWatchdogTimeout();
    if (action.kind === 'switch_to_speech') {
      broadcastStatus(action.status);
      void startSpeechFallback(tabId, tokenAtStart);
    }
  }, TRACK_LOAD_WATCHDOG_MS);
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

  // Cleanly stop any prior session before starting a fresh one.
  if (sourceController.isActive()) {
    await handleStopCapture();
  }

  const settings = await loadSettings();
  cachedSettings = settings;
  sessionToken++;
  const tokenAtStart = sessionToken;
  originalCcSeq = 0;
  lastRenderedOriginalCcSeq = 0;
  originalCcState.reset();

  try {
    await ensureContentScript(tabId);
    await sendToTab(tabId, {
      type: 'CONTENT_UPDATE_STYLE',
      fontSize: settings.fontSize,
    });

    const detectingStatus = sourceController.startSession(tabId);
    broadcastStatus(detectingStatus);

    const monitorRes = await sendToTab<{ ok?: boolean; probe?: OriginalCcProbeResult }>(tabId, {
      type: 'CONTENT_START_CC_MONITOR',
      sourceLanguage: settings.sourceLanguage,
    });

    const probe: OriginalCcProbeResult = monitorRes?.probe ?? {
      hasTrack: false,
      hasLoadedCues: false,
      hasDomCaption: false,
    };

    const action = sourceController.handleInitialProbe(probe);
    if (action.kind === 'use_original_cc') {
      broadcastStatus(action.status);
      if (action.startWatchdog) {
        scheduleTrackWatchdog(tabId, tokenAtStart);
      }
      if (probe.initialText) {
        void processOriginalCcText(tabId, probe.initialText, probe.trackLanguage);
      }
      return currentStatus;
    }

    if (action.kind === 'start_speech_fallback') {
      broadcastStatus(action.status);
      await startSpeechFallback(tabId, tokenAtStart);
      return currentStatus;
    }

    return currentStatus;
  } catch (err) {
    sourceController.stopSession();
    clearTrackWatchdog();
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
  const previousTabId = sourceController.getActiveTabId() ?? currentStatus.tabId;
  sessionToken++;
  clearTrackWatchdog();
  sourceController.stopSession();
  originalCcState.reset();

  await teardownOffscreenDocument();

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
  cachedSettings = settings;

  const activeTabId = sourceController.getActiveTabId();
  if (sourceController.isActive() && activeTabId !== null) {
    await sendToTab(activeTabId, {
      type: 'CONTENT_UPDATE_STYLE',
      fontSize: settings.fontSize,
    });
    await sendToTab(activeTabId, {
      type: 'CONTENT_UPDATE_SOURCE_LANGUAGE',
      sourceLanguage: settings.sourceLanguage,
    });
  }

  if (sourceController.getActiveSource() === 'speech' && (await hasOffscreenDocument())) {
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

// Keep background and active pipelines synced even if the popup closes immediately after saving.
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
      const activeTabId = sourceController.getActiveTabId();
      if (
        !sourceController.isActive() ||
        activeTabId === null ||
        (typeof senderTabId === 'number' && senderTabId !== activeTabId)
      ) {
        sendResponse({ ok: false });
        return false;
      }

      clearTrackWatchdog();
      const action = sourceController.handleOriginalCcText();
      if (action.kind === 'switch_to_original_cc') {
        broadcastStatus(action.status);
        void teardownOffscreenDocument();
      }
      if (action.kind === 'switch_to_original_cc' || action.kind === 'process_original_cc') {
        void processOriginalCcText(activeTabId, message.text, message.trackLanguage);
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'ORIGINAL_CC_STATUS': {
      const senderTabId = sender.tab?.id;
      const activeTabId = sourceController.getActiveTabId();
      if (
        !sourceController.isActive() ||
        activeTabId === null ||
        (typeof senderTabId === 'number' && senderTabId !== activeTabId)
      ) {
        sendResponse({ ok: false });
        return false;
      }

      if (message.available && message.hasLoadedCues) {
        clearTrackWatchdog();
      }

      const action = sourceController.handleOriginalCcStatus(
        message.available,
        Boolean(message.hasLoadedCues),
      );
      if (action.kind === 'switch_to_original_cc') {
        clearTrackWatchdog();
        broadcastStatus(action.status);
        void teardownOffscreenDocument();
      } else if (action.kind === 'switch_to_speech') {
        const tokenAtSwitch = sessionToken;
        broadcastStatus(action.status);
        void startSpeechFallback(activeTabId, tokenAtSwitch);
      }

      sendResponse({ ok: true });
      return false;
    }

    case 'STATUS_UPDATE': {
      // Ignore stale status messages from offscreen if we switched to Original CC or stopped
      if (
        message.status.source === 'speech' &&
        (!sourceController.isActive() || sourceController.getActiveSource() !== 'speech')
      ) {
        sendResponse({ ok: true });
        return false;
      }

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
      if (
        !sourceController.isActive() ||
        sourceController.getActiveSource() !== 'speech' ||
        sourceController.getActiveTabId() !== message.tabId
      ) {
        sendResponse({ ok: true });
        return false;
      }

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
  if (sourceController.isActive() && sourceController.getActiveTabId() === tabId) {
    void handleStopCapture();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!sourceController.isActive() || sourceController.getActiveTabId() !== tabId) return;

  if (changeInfo.status === 'complete') {
    if (isRestrictedUrl(tab.url)) {
      void handleStopCapture();
      return;
    }

    const tokenAtNav = sessionToken;
    // Re-inject overlay and CC monitor after full page navigation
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

        if (tokenAtNav !== sessionToken || !sourceController.isActive()) return;

        const probe = monitorRes?.probe;
        if (probe && (probe.hasDomCaption || probe.hasLoadedCues || probe.hasTrack)) {
          const action = sourceController.handleOriginalCcStatus(
            true,
            probe.hasDomCaption || probe.hasLoadedCues,
          );
          if (action.kind === 'switch_to_original_cc') {
            broadcastStatus(action.status);
            void teardownOffscreenDocument();
          }
          if (probe.initialText) {
            void processOriginalCcText(tabId, probe.initialText, probe.trackLanguage);
          }
        } else if (sourceController.getActiveSource() === 'original_cc') {
          const action = sourceController.handleOriginalCcStatus(false, false);
          if (action.kind === 'switch_to_speech') {
            broadcastStatus(action.status);
            void startSpeechFallback(tabId, tokenAtNav);
          }
        }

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
