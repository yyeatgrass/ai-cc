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
import { loadOcrRegion, loadSettings, resetOcrRegion, saveOcrRegion } from '../lib/storage';
import {
  OcrTextDeduplicator,
  formatOcrActiveMessage,
  formatOcrLoadingMessage,
  getOcrAutoLanguageHint,
  mapSourceLanguageToTesseract,
} from '../lib/video-ocr';
import type {
  CaptionInputSource,
  ExtensionSettings,
  OriginalCcProbeResult,
  RuntimeMessage,
  SessionStatus,
} from '../types/protocol';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';

let activeTabId: number | null = null;
let currentStatus: SessionStatus = {
  active: false,
  tabId: null,
  phase: 'idle',
  message: STATUS_READY,
};

const captionState = new CaptionStateManager();
const ocrDeduplicator = new OcrTextDeduplicator();

let cachedSettings: ExtensionSettings | null = null;
let sessionToken = 0;
let captionSeq = 0;
let lastRenderedCaptionSeq = 0;

let activeMode: CaptionInputSource | null = null;
let ocrReadyLang: string | null = null;
let ocrLoadingLang: string | null = null;
let ocrFrameInFlight = false;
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

async function hasOffscreenDocument(): Promise<boolean> {
  if (typeof chrome.runtime.getContexts === 'function') {
    const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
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

  creatingOffscreen = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: 'Run local Tesseract.js WebAssembly OCR worker on video subtitle frames.',
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('single offscreen document')) {
        throw err;
      }
    })
    .finally(() => {
      creatingOffscreen = null;
    });

  await creatingOffscreen;
}

async function closeOffscreenDocument(): Promise<void> {
  ocrReadyLang = null;
  ocrLoadingLang = null;
  ocrFrameInFlight = false;

  try {
    if (await hasOffscreenDocument()) {
      await chrome.runtime
        .sendMessage({
          type: 'OFFSCREEN_OCR_TERMINATE',
          target: 'offscreen',
        } satisfies RuntimeMessage)
        .catch(() => {});
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // Offscreen document may already be closed
  }
}

function hasNativeCaptionSource(probe: OriginalCcProbeResult): boolean {
  return (
    probe.hasDomCaption ||
    probe.hasLoadedCues ||
    probe.hasTrack ||
    Boolean(probe.initialText && probe.initialText.trim().length > 0)
  );
}

async function activateVideoOcr(
  tabId: number,
  settings: ExtensionSettings,
  tokenAtStart: number,
): Promise<void> {
  const { tesseractLang } = mapSourceLanguageToTesseract(settings.sourceLanguage);
  const autoHint = getOcrAutoLanguageHint(settings.sourceLanguage);

  activeMode = 'video_ocr';
  ocrDeduplicator.reset();
  ocrFrameInFlight = false;

  const needsInit = ocrReadyLang !== tesseractLang;
  if (needsInit) {
    ocrLoadingLang = tesseractLang;
    broadcastStatus({
      active: true,
      tabId,
      phase: 'loading_ocr',
      activeSource: 'video_ocr',
      ocrProgress: 5,
      message: formatOcrLoadingMessage(settings.sourceLanguage, 5),
      warning: autoHint,
    });
  }

  try {
    await ensureOffscreenDocument();
    if (tokenAtStart !== sessionToken || activeTabId !== tabId || activeMode !== 'video_ocr') {
      return;
    }

    const initRes = (await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_OCR_INIT',
      target: 'offscreen',
      lang: tesseractLang,
    } satisfies RuntimeMessage)) as { ok?: boolean; error?: string } | undefined;

    if (tokenAtStart !== sessionToken || activeTabId !== tabId || activeMode !== 'video_ocr') {
      return;
    }

    if (!initRes?.ok) {
      throw new Error(initRes?.error || 'Failed to initialize local OCR engine.');
    }

    ocrReadyLang = tesseractLang;
    ocrLoadingLang = null;

    await sendToTab(tabId, {
      type: 'CONTENT_SET_OCR_ACTIVE',
      enabled: true,
    });

    if (tokenAtStart !== sessionToken || activeTabId !== tabId || activeMode !== 'video_ocr') {
      return;
    }

    broadcastStatus({
      active: true,
      tabId,
      phase: 'ocr_active',
      activeSource: 'video_ocr',
      message: formatOcrActiveMessage(settings.sourceLanguage),
      warning: autoHint,
    });
  } catch (err) {
    ocrLoadingLang = null;
    if (tokenAtStart !== sessionToken || activeTabId !== tabId || activeMode !== 'video_ocr') {
      return;
    }

    const detail = err instanceof Error ? err.message : 'Unable to start local Video OCR.';
    broadcastStatus({
      active: true,
      tabId,
      phase: 'waiting',
      activeSource: 'video_ocr',
      message: 'Video OCR unavailable',
      warning: detail,
    });
  }
}

async function yieldToNativeCc(tabId: number): Promise<void> {
  if (activeMode === 'video_ocr') {
    activeMode = 'native_cc';
    ocrLoadingLang = null;
    ocrFrameInFlight = false;
    await sendToTab(tabId, {
      type: 'CONTENT_SET_OCR_ACTIVE',
      enabled: false,
    });
  } else {
    activeMode = 'native_cc';
  }
}

async function processCaption(
  tabId: number,
  text: string,
  inputSource: CaptionInputSource,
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
    inputSource,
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

  if (inputSource === 'video_ocr') {
    const autoHint = getOcrAutoLanguageHint(settings.sourceLanguage);
    broadcastStatus({
      active: true,
      tabId,
      phase: 'ocr_active',
      activeSource: 'video_ocr',
      message: formatOcrActiveMessage(settings.sourceLanguage),
      warning: caption.isFallback ? caption.note : autoHint,
    });
  } else {
    broadcastStatus({
      active: true,
      tabId,
      phase: 'listening',
      activeSource: 'native_cc',
      message: STATUS_LISTENING,
      warning: caption.isFallback ? caption.note : undefined,
    });
  }
}

async function startMonitorOnTab(
  tabId: number,
  settings: ExtensionSettings,
  tokenAtStart: number,
): Promise<SessionStatus> {
  const ocrRegion = await loadOcrRegion();
  await ensureContentScript(tabId);
  await sendToTab(tabId, {
    type: 'CONTENT_UPDATE_STYLE',
    fontSize: settings.fontSize,
  });

  const monitorRes = await sendToTab<{ ok?: boolean; probe?: OriginalCcProbeResult }>(tabId, {
    type: 'CONTENT_START_CC_MONITOR',
    sourceLanguage: settings.sourceLanguage,
    captionSource: settings.captionSource,
    ocrRegion,
  });

  if (tokenAtStart !== sessionToken || activeTabId !== tabId) {
    return currentStatus;
  }

  const probe: OriginalCcProbeResult = monitorRes?.probe ?? {
    hasTrack: false,
    hasLoadedCues: false,
    hasDomCaption: false,
  };

  if (settings.captionSource === 'video_ocr') {
    await activateVideoOcr(tabId, settings, tokenAtStart);
    return currentStatus;
  }

  if (settings.captionSource === 'native_cc') {
    activeMode = 'native_cc';
    const status: SessionStatus = {
      ...deriveNativeCcStatus(tabId, probe),
      activeSource: 'native_cc',
    };
    broadcastStatus(status);
    if (probe.initialText) {
      void processCaption(tabId, probe.initialText, 'native_cc', probe.trackLanguage);
    }
    return currentStatus;
  }

  // captionSource === 'auto': Native CC first, automatic Video OCR fallback when absent
  if (hasNativeCaptionSource(probe)) {
    activeMode = 'native_cc';
    broadcastStatus({
      active: true,
      tabId,
      phase: 'listening',
      activeSource: 'native_cc',
      message: STATUS_LISTENING,
    });
    if (probe.initialText) {
      void processCaption(tabId, probe.initialText, 'native_cc', probe.trackLanguage);
    }
    return currentStatus;
  }

  await activateVideoOcr(tabId, settings, tokenAtStart);
  return currentStatus;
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
  activeMode = null;
  captionState.reset();
  ocrDeduplicator.reset();

  try {
    activeTabId = tabId;
    broadcastStatus({
      active: true,
      tabId,
      phase: 'starting',
      message: STATUS_CHECKING,
    });

    return await startMonitorOnTab(tabId, settings, tokenAtStart);
  } catch (err) {
    activeTabId = null;
    activeMode = null;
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
  activeMode = null;
  captionState.reset();
  ocrDeduplicator.reset();

  if (previousTabId !== null) {
    await sendToTab(previousTabId, { type: 'CONTENT_STOP' });
  }

  await closeOffscreenDocument();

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

  if (activeTabId === null) return;
  const tabId = activeTabId;

  if (!previous || previous.fontSize !== settings.fontSize) {
    await sendToTab(tabId, {
      type: 'CONTENT_UPDATE_STYLE',
      fontSize: settings.fontSize,
    });
  }

  const sourceLangChanged = !previous || previous.sourceLanguage !== settings.sourceLanguage;
  const captionSourceChanged = !previous || previous.captionSource !== settings.captionSource;

  if (sourceLangChanged) {
    await sendToTab(tabId, {
      type: 'CONTENT_UPDATE_SOURCE_LANGUAGE',
      sourceLanguage: settings.sourceLanguage,
    });
  }

  if (captionSourceChanged) {
    const tokenAtSwitch = sessionToken;
    await startMonitorOnTab(tabId, settings, tokenAtSwitch);
    return;
  }

  if (sourceLangChanged && activeMode === 'video_ocr') {
    const prevLang = mapSourceLanguageToTesseract(previous?.sourceLanguage).tesseractLang;
    const nextLang = mapSourceLanguageToTesseract(settings.sourceLanguage).tesseractLang;
    if (prevLang !== nextLang) {
      await activateVideoOcr(tabId, settings, sessionToken);
    } else {
      broadcastStatus({
        active: true,
        tabId,
        phase: 'ocr_active',
        activeSource: 'video_ocr',
        message: formatOcrActiveMessage(settings.sourceLanguage),
        warning: getOcrAutoLanguageHint(settings.sourceLanguage),
      });
    }
  }
}

async function handleOcrFrameRequest(
  tabId: number,
  imageDataUrl: string,
): Promise<{ ok: boolean; skipped?: boolean }> {
  if (activeTabId !== tabId || activeMode !== 'video_ocr' || ocrFrameInFlight) {
    return { ok: true, skipped: true };
  }

  const tokenAtStart = sessionToken;
  const settings = await getLatestSettings();
  const { tesseractLang } = mapSourceLanguageToTesseract(settings.sourceLanguage);

  ocrFrameInFlight = true;
  try {
    await ensureOffscreenDocument();
    if (tokenAtStart !== sessionToken || activeTabId !== tabId || activeMode !== 'video_ocr') {
      return { ok: false, skipped: true };
    }

    const res = (await chrome.runtime.sendMessage({
      type: 'OFFSCREEN_OCR_RECOGNIZE',
      target: 'offscreen',
      imageDataUrl,
      lang: tesseractLang,
    } satisfies RuntimeMessage)) as
      | { ok?: boolean; text?: string; confidence?: number; error?: string }
      | undefined;

    if (tokenAtStart !== sessionToken || activeTabId !== tabId || activeMode !== 'video_ocr') {
      return { ok: false, skipped: true };
    }

    if (!res?.ok) {
      return { ok: false };
    }

    const accepted = ocrDeduplicator.accept(res.text ?? '', tesseractLang, res.confidence);
    if (accepted) {
      void processCaption(tabId, accepted, 'video_ocr');
    }

    return { ok: true };
  } finally {
    ocrFrameInFlight = false;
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

  // Ignore messages explicitly targeted to the offscreen document
  if ('target' in message && message.target === 'offscreen') {
    return false;
  }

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

    case 'OPEN_OCR_REGION_EDITOR': {
      if (activeTabId === null) {
        sendResponse({ ok: false });
        return false;
      }
      const tabId = activeTabId;
      void loadOcrRegion().then(async (region) => {
        await sendToTab(tabId, {
          type: 'CONTENT_SET_OCR_REGION_EDIT',
          editing: true,
          region,
        });
        sendResponse({ ok: true });
      });
      return true;
    }

    case 'RESET_OCR_REGION': {
      void resetOcrRegion().then(async (region) => {
        if (activeTabId !== null) {
          await sendToTab(activeTabId, {
            type: 'CONTENT_SET_OCR_REGION_EDIT',
            editing: false,
            region,
          });
        }
        sendResponse({ ok: true, region });
      });
      return true;
    }

    case 'OCR_REGION_UPDATED': {
      void saveOcrRegion(message.region).then((region) => {
        ocrDeduplicator.reset();
        sendResponse({ ok: true, region });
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

      const tabId = activeTabId;
      void getLatestSettings().then(async (settings) => {
        if (activeTabId !== tabId) return;
        if (settings.captionSource === 'video_ocr') {
          return;
        }
        await yieldToNativeCc(tabId);
        if (currentStatus.phase !== 'listening') {
          broadcastStatus({
            active: true,
            tabId,
            phase: 'listening',
            activeSource: 'native_cc',
            message: STATUS_LISTENING,
          });
        }
        void processCaption(tabId, message.text, 'native_cc', message.trackLanguage);
      });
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

      const tabId = activeTabId;
      void getLatestSettings().then(async (settings) => {
        if (activeTabId !== tabId) return;
        if (settings.captionSource === 'video_ocr') {
          return;
        }

        if (message.available) {
          await yieldToNativeCc(tabId);
          if (currentStatus.phase !== 'listening') {
            broadcastStatus({
              active: true,
              tabId,
              phase: 'listening',
              activeSource: 'native_cc',
              message: STATUS_LISTENING,
            });
          }
        } else if (settings.captionSource === 'auto') {
          if (activeMode !== 'video_ocr') {
            await activateVideoOcr(tabId, settings, sessionToken);
          }
        } else if (currentStatus.phase !== 'waiting') {
          broadcastStatus({
            active: true,
            tabId,
            phase: 'waiting',
            activeSource: 'native_cc',
            message: STATUS_WAITING,
          });
        }
      });

      sendResponse({ ok: true });
      return false;
    }

    case 'OCR_FRAME_REQUEST': {
      const senderTabId = sender.tab?.id;
      if (
        activeTabId === null ||
        (typeof senderTabId === 'number' && senderTabId !== activeTabId)
      ) {
        sendResponse({ ok: false, skipped: true });
        return false;
      }

      void handleOcrFrameRequest(activeTabId, message.imageDataUrl).then((res) => {
        sendResponse(res);
      });
      return true;
    }

    case 'CAPTURE_VISIBLE_TAB_REQUEST': {
      const senderTab = sender.tab;
      if (
        activeTabId === null ||
        !senderTab ||
        senderTab.id !== activeTabId ||
        typeof senderTab.windowId !== 'number'
      ) {
        sendResponse({ ok: false });
        return false;
      }

      chrome.tabs
        .captureVisibleTab(senderTab.windowId, { format: 'png' })
        .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    case 'OFFSCREEN_OCR_PROGRESS': {
      if (
        activeTabId !== null &&
        activeMode === 'video_ocr' &&
        ocrLoadingLang === message.lang
      ) {
        const tabId = activeTabId;
        void getLatestSettings().then((settings) => {
          if (activeTabId !== tabId || activeMode !== 'video_ocr' || ocrLoadingLang !== message.lang) {
            return;
          }
          broadcastStatus({
            active: true,
            tabId,
            phase: 'loading_ocr',
            activeSource: 'video_ocr',
            ocrProgress: message.progress,
            message: formatOcrLoadingMessage(settings.sourceLanguage, message.progress),
            warning: getOcrAutoLanguageHint(settings.sourceLanguage),
          });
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
    // Re-inject overlay, native CC monitor, and OCR loop after full page navigation
    void (async () => {
      try {
        const settings = await getLatestSettings();
        await startMonitorOnTab(tabId, settings, tokenAtNav);
      } catch {
        // Ignore transient injection errors
      }
    })();
  }
});
