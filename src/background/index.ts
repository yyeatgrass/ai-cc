import { CaptionStateManager } from '../lib/captions';
import {
  STATUS_CHECKING,
  STATUS_LISTENING,
  STATUS_READY,
  STATUS_VISION_ACTIVE,
  STATUS_WAITING,
  STORAGE_KEY,
  VISION_API_KEY_STORAGE_KEY,
} from '../lib/constants';
import { processCaptionWithDeepSeek, resolveNativeCcTranslator } from '../lib/deepseek';
import type { DeepSeekProcessResult } from '../lib/deepseek';
import { deriveNativeCcStatus } from '../lib/original-cc';
import {
  loadCaptureRegion,
  loadSettings,
  resetCaptureRegion,
  saveCaptureRegion,
} from '../lib/storage';
import {
  TranslationCache,
  VisionCaptionDeduplicator,
  normalizeSubtitleForCompare,
  shouldEmitStreamPreview,
} from '../lib/video-frame';
import {
  extractAndTranslateVideoFrame,
  hasUsableVisionConfig,
  resolveVisionDisplayMode,
} from '../lib/vision';
import type {
  CaptionInputSource,
  ExtensionSettings,
  OriginalCcProbeResult,
  RuntimeMessage,
  SessionStatus,
} from '../types/protocol';

const MAX_CONCURRENT_VISION_REQUESTS = 1;
const VISION_UNCHANGED_COOLDOWN_MS = 350;
const VISION_RATE_LIMIT_BACKOFF_MS = 2_000;
const STREAM_UPDATE_THROTTLE_MS = 40;

let activeTabId: number | null = null;
let currentStatus: SessionStatus = {
  active: false,
  tabId: null,
  phase: 'idle',
  message: STATUS_READY,
};

const captionState = new CaptionStateManager();
const visionDeduplicator = new VisionCaptionDeduplicator();
const visionTranslationCache = new TranslationCache<{ original: string; translated: string }>(120);
const nativeTranslationCache = new TranslationCache<DeepSeekProcessResult>(120);

let cachedSettings: ExtensionSettings | null = null;
let sessionToken = 0;
let captionSeq = 0;
let lastRenderedCaptionSeq = 0;
let lastRenderedPrimaryText = '';
let lastNativeSourceKey = '';
const activeNativeSourceKeys = new Set<string>();

let activeMode: CaptionInputSource | null = null;
const activeVisionRequests = new Map<number, AbortController>();
let pendingVisionFrame: { tabId: number; imageDataUrl: string; urgent: boolean } | null = null;
let visionCooldownUntil = 0;
let visionRateLimitUntil = 0;
let visionDispatchTimer: ReturnType<typeof setTimeout> | null = null;

function clearVisionQueueAndAbortAll(): void {
  pendingVisionFrame = null;
  if (visionDispatchTimer !== null) {
    clearTimeout(visionDispatchTimer);
    visionDispatchTimer = null;
  }
  for (const controller of activeVisionRequests.values()) {
    controller.abort();
  }
  activeVisionRequests.clear();
}

function abortOlderVisionRequests(newerSeq: number): void {
  for (const [seq, controller] of Array.from(activeVisionRequests.entries())) {
    if (seq < newerSeq) {
      controller.abort();
      activeVisionRequests.delete(seq);
    }
  }
}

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

function hasNativeCaptionSource(probe: OriginalCcProbeResult): boolean {
  return (
    probe.hasDomCaption ||
    probe.hasLoadedCues ||
    probe.hasTrack ||
    Boolean(probe.initialText && probe.initialText.trim().length > 0)
  );
}

async function activateVideoVision(
  tabId: number,
  settings: ExtensionSettings,
  tokenAtStart: number,
): Promise<void> {
  activeMode = 'video_vision';
  visionDeduplicator.reset();
  visionCooldownUntil = 0;
  clearVisionQueueAndAbortAll();
  lastRenderedPrimaryText = '';

  const configCheck = hasUsableVisionConfig(settings);

  await sendToTab(tabId, {
    type: 'CONTENT_SET_VISION_ACTIVE',
    enabled: true,
  });

  if (tokenAtStart !== sessionToken || activeTabId !== tabId || activeMode !== 'video_vision') {
    return;
  }

  broadcastStatus({
    active: true,
    tabId,
    phase: 'vision_active',
    activeSource: 'video_vision',
    message: STATUS_VISION_ACTIVE,
    warning: configCheck.ok ? undefined : configCheck.reason,
  });
}

async function yieldToNativeCc(tabId: number): Promise<void> {
  if (activeMode === 'video_vision') {
    activeMode = 'native_cc';
    clearVisionQueueAndAbortAll();
    await sendToTab(tabId, {
      type: 'CONTENT_SET_VISION_ACTIVE',
      enabled: false,
    });
  } else {
    activeMode = 'native_cc';
  }
}

async function processNativeCaption(
  tabId: number,
  text: string,
  trackLanguage?: string,
): Promise<void> {
  const tokenAtStart = sessionToken;
  const settings = await getLatestSettings();
  if (tokenAtStart !== sessionToken || activeTabId !== tabId) {
    return;
  }

  const modeAtCall = settings.captionMode;
  const sourceKey = normalizeSubtitleForCompare(text);

  if (sourceKey && sourceKey === lastNativeSourceKey) {
    return;
  }
  if (sourceKey && activeNativeSourceKeys.has(sourceKey)) {
    return;
  }

  const seq = ++captionSeq;

  const cached = sourceKey ? nativeTranslationCache.get(text) : undefined;
  if (cached) {
    if (seq < lastRenderedCaptionSeq) {
      return;
    }
    lastRenderedCaptionSeq = seq;
    lastNativeSourceKey = sourceKey;

    const caption = captionState.commit(text, modeAtCall, cached, Date.now());
    lastRenderedPrimaryText = caption.primaryText;

    await sendToTab(tabId, {
      type: 'CONTENT_SHOW_CAPTION',
      caption,
    });

    broadcastStatus({
      active: true,
      tabId,
      phase: 'listening',
      activeSource: 'native_cc',
      message: STATUS_LISTENING,
    });
    return;
  }

  const effectiveSourceLanguage =
    settings.sourceLanguage && settings.sourceLanguage !== 'auto'
      ? settings.sourceLanguage
      : trackLanguage;

  const translator = resolveNativeCcTranslator(settings);

  let lastStreamSentAt = 0;
  let emittedStream = false;

  if (sourceKey) {
    activeNativeSourceKeys.add(sourceKey);
  }

  try {
    const processed = await processCaptionWithDeepSeek({
      rawText: text,
      apiKey: translator.apiKey,
      endpoint: translator.endpoint,
      model: translator.model,
      providerLabel: translator.providerLabel,
      allowEmptyKey: translator.allowEmptyKey,
      mode: modeAtCall,
      sourceLanguage: effectiveSourceLanguage,
      targetLanguage: settings.targetLanguage,
      recentContext: captionState.getRecentContext(),
      onPartial: (partialText) => {
        if (tokenAtStart !== sessionToken || activeTabId !== tabId) return;
        if (seq < lastRenderedCaptionSeq) return;

        const now = Date.now();
        if (emittedStream && now - lastStreamSentAt < STREAM_UPDATE_THROTTLE_MS) {
          return;
        }
        emittedStream = true;
        lastStreamSentAt = now;
        lastRenderedCaptionSeq = seq;
        lastRenderedPrimaryText = partialText;

        void sendToTab(tabId, {
          type: 'CONTENT_SHOW_CAPTION',
          caption: {
            id: seq,
            timestamp: now,
            mode: modeAtCall,
            primaryText: partialText,
            secondaryText: modeAtCall === 'bilingual' ? text : undefined,
            rawText: text,
            isFallback: false,
          },
        });
      },
    });

    if (tokenAtStart !== sessionToken || activeTabId !== tabId) {
      return;
    }

    if (!processed.isFallback && sourceKey) {
      nativeTranslationCache.set(text, processed);
    }

    // Drop out-of-order slower responses if a newer caption already rendered
    if (seq < lastRenderedCaptionSeq) {
      return;
    }
    lastRenderedCaptionSeq = seq;
    if (sourceKey) {
      lastNativeSourceKey = sourceKey;
    }

    const caption = captionState.commit(text, modeAtCall, processed, Date.now());
    lastRenderedPrimaryText = caption.primaryText;

    await sendToTab(tabId, {
      type: 'CONTENT_SHOW_CAPTION',
      caption,
    });

    broadcastStatus({
      active: true,
      tabId,
      phase: 'listening',
      activeSource: 'native_cc',
      message: STATUS_LISTENING,
      warning: caption.isFallback ? caption.note : undefined,
    });
  } finally {
    if (sourceKey) {
      activeNativeSourceKeys.delete(sourceKey);
    }
  }
}

function enqueueVisionFrame(tabId: number, imageDataUrl: string, urgent = false): void {
  if (activeTabId !== tabId || activeMode !== 'video_vision') {
    return;
  }
  pendingVisionFrame = {
    tabId,
    imageDataUrl,
    urgent: urgent || Boolean(pendingVisionFrame?.urgent),
  };
  if (urgent) {
    visionCooldownUntil = 0;
  }
  pumpVisionQueue();
}

function pumpVisionQueue(): void {
  if (!pendingVisionFrame || activeMode !== 'video_vision') {
    return;
  }
  if (pendingVisionFrame.tabId !== activeTabId) {
    pendingVisionFrame = null;
    return;
  }
  if (activeVisionRequests.size >= MAX_CONCURRENT_VISION_REQUESTS) {
    return;
  }

  const now = Date.now();
  const rateLimitWait = Math.max(0, visionRateLimitUntil - now);
  const cooldownWait = pendingVisionFrame.urgent ? 0 : Math.max(0, visionCooldownUntil - now);
  const delay = Math.max(rateLimitWait, cooldownWait);

  if (delay > 0) {
    if (visionDispatchTimer !== null) {
      clearTimeout(visionDispatchTimer);
    }
    visionDispatchTimer = setTimeout(() => {
      visionDispatchTimer = null;
      pumpVisionQueue();
    }, delay);
    return;
  }

  const nextFrame = pendingVisionFrame;
  pendingVisionFrame = null;
  const seq = ++captionSeq;
  const controller = new AbortController();
  activeVisionRequests.set(seq, controller);
  void runVisionFrame(nextFrame.tabId, nextFrame.imageDataUrl, seq, controller);
}

async function runVisionFrame(
  tabId: number,
  imageDataUrl: string,
  seq: number,
  controller: AbortController,
): Promise<void> {
  const tokenAtStart = sessionToken;

  try {
    if (
      controller.signal.aborted ||
      activeTabId !== tabId ||
      activeMode !== 'video_vision'
    ) {
      return;
    }

    const settings = await getLatestSettings();
    if (
      controller.signal.aborted ||
      tokenAtStart !== sessionToken ||
      activeTabId !== tabId ||
      activeMode !== 'video_vision'
    ) {
      return;
    }

    const configCheck = hasUsableVisionConfig(settings);
    if (!configCheck.ok) {
      if (currentStatus.warning !== configCheck.reason) {
        broadcastStatus({
          active: true,
          tabId,
          phase: 'vision_active',
          activeSource: 'video_vision',
          message: STATUS_VISION_ACTIVE,
          warning: configCheck.reason,
        });
      }
      return;
    }

    const visionMode = resolveVisionDisplayMode(settings.captionMode);
    const currentSubtitle = visionDeduplicator.getCurrentText();

    let lastStreamSentAt = 0;
    let emittedStream = false;
    let suppressedBySource = false;
    let reusedCached: { original: string; translated: string } | null = null;

    const result = await extractAndTranslateVideoFrame({
      imageDataUrl,
      apiKey: settings.visionApiKey,
      endpoint: settings.visionEndpoint,
      model: settings.visionModel,
      provider: settings.visionProvider,
      mode: visionMode,
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      recentContext: captionState.getRecentContext(),
      currentSubtitle: currentSubtitle || undefined,
      signal: controller.signal,
      onSource: (sourceText) => {
        if (
          tokenAtStart !== sessionToken ||
          activeTabId !== tabId ||
          activeMode !== 'video_vision'
        ) {
          return;
        }
        if (seq < lastRenderedCaptionSeq) {
          return;
        }

        if (visionDeduplicator.isSameAsCurrent(sourceText)) {
          visionDeduplicator.touchActive();
          suppressedBySource = true;
          controller.abort();
          return;
        }

        if (visionMode !== 'cleanup_only') {
          const cached = visionTranslationCache.get(sourceText);
          if (cached) {
            reusedCached = { original: sourceText, translated: cached.translated };
            controller.abort();
          }
        }
      },
      onPartial: (partialText) => {
        if (suppressedBySource || reusedCached) {
          return;
        }
        if (
          tokenAtStart !== sessionToken ||
          activeTabId !== tabId ||
          activeMode !== 'video_vision'
        ) {
          return;
        }
        if (seq < lastRenderedCaptionSeq) {
          return;
        }
        if (!emittedStream && !shouldEmitStreamPreview(partialText, lastRenderedPrimaryText)) {
          return;
        }

        const now = Date.now();
        if (emittedStream && now - lastStreamSentAt < STREAM_UPDATE_THROTTLE_MS) {
          return;
        }
        emittedStream = true;
        lastStreamSentAt = now;
        lastRenderedCaptionSeq = seq;
        lastRenderedPrimaryText = partialText;
        abortOlderVisionRequests(seq);

        void sendToTab(tabId, {
          type: 'CONTENT_SHOW_CAPTION',
          caption: {
            id: seq,
            timestamp: now,
            mode: visionMode,
            primaryText: partialText,
            rawText: partialText,
            isFallback: false,
          },
        });
      },
    });

    if (
      tokenAtStart !== sessionToken ||
      activeTabId !== tabId ||
      activeMode !== 'video_vision'
    ) {
      return;
    }

    if (suppressedBySource) {
      visionCooldownUntil = Date.now() + VISION_UNCHANGED_COOLDOWN_MS;
      if (currentStatus.warning) {
        broadcastStatus({
          active: true,
          tabId,
          phase: 'vision_active',
          activeSource: 'video_vision',
          message: STATUS_VISION_ACTIVE,
        });
      }
      return;
    }

    if (reusedCached) {
      const cachedHit: { original: string; translated: string } = reusedCached;
      const acceptedSource = visionDeduplicator.accept(cachedHit.original);
      if (!acceptedSource) {
        visionCooldownUntil = Date.now() + VISION_UNCHANGED_COOLDOWN_MS;
        return;
      }

      lastRenderedCaptionSeq = seq;
      abortOlderVisionRequests(seq);

      const caption = captionState.commit(
        acceptedSource,
        visionMode,
        {
          cleanedOriginal: acceptedSource,
          translated: cachedHit.translated,
          isFallback: false,
        },
        Date.now(),
      );
      lastRenderedPrimaryText = caption.primaryText;

      await sendToTab(tabId, {
        type: 'CONTENT_SHOW_CAPTION',
        caption,
      });

      broadcastStatus({
        active: true,
        tabId,
        phase: 'vision_active',
        activeSource: 'video_vision',
        message: STATUS_VISION_ACTIVE,
      });
      return;
    }

    if (controller.signal.aborted) {
      return;
    }

    if (result.isRateLimited) {
      visionRateLimitUntil = Date.now() + VISION_RATE_LIMIT_BACKOFF_MS;
    }

    if (result.error) {
      broadcastStatus({
        active: true,
        tabId,
        phase: 'vision_active',
        activeSource: 'video_vision',
        message: STATUS_VISION_ACTIVE,
        warning: result.error,
      });
      return;
    }

    if (seq < lastRenderedCaptionSeq) {
      return;
    }

    if (result.unchanged) {
      visionDeduplicator.touchActive();
      visionCooldownUntil = Date.now() + VISION_UNCHANGED_COOLDOWN_MS;
      if (currentStatus.warning) {
        broadcastStatus({
          active: true,
          tabId,
          phase: 'vision_active',
          activeSource: 'video_vision',
          message: STATUS_VISION_ACTIVE,
        });
      }
      return;
    }

    if (!result.hasText) {
      visionDeduplicator.recordEmpty();
      if (currentStatus.warning) {
        broadcastStatus({
          active: true,
          tabId,
          phase: 'vision_active',
          activeSource: 'video_vision',
          message: STATUS_VISION_ACTIVE,
        });
      }
      return;
    }

    const sourceText =
      visionMode === 'cleanup_only'
        ? result.original
        : result.original || result.translated;
    const accepted = visionDeduplicator.accept(sourceText);
    if (!accepted && !emittedStream) {
      visionCooldownUntil = Date.now() + VISION_UNCHANGED_COOLDOWN_MS;
      if (currentStatus.warning) {
        broadcastStatus({
          active: true,
          tabId,
          phase: 'vision_active',
          activeSource: 'video_vision',
          message: STATUS_VISION_ACTIVE,
        });
      }
      return;
    }

    const finalSource = accepted || sourceText;
    let finalTranslated = '';
    if (visionMode !== 'cleanup_only') {
      const cached = visionTranslationCache.get(finalSource);
      if (cached) {
        finalTranslated = cached.translated;
      } else {
        finalTranslated = result.translated || finalSource;
        visionTranslationCache.set(finalSource, {
          original: finalSource,
          translated: finalTranslated,
        });
      }
    }

    lastRenderedCaptionSeq = seq;
    abortOlderVisionRequests(seq);

    const caption = captionState.commit(
      finalSource,
      visionMode,
      {
        cleanedOriginal: finalSource,
        translated: finalTranslated,
        isFallback: false,
      },
      Date.now(),
    );
    lastRenderedPrimaryText = caption.primaryText;

    await sendToTab(tabId, {
      type: 'CONTENT_SHOW_CAPTION',
      caption,
    });

    broadcastStatus({
      active: true,
      tabId,
      phase: 'vision_active',
      activeSource: 'video_vision',
      message: STATUS_VISION_ACTIVE,
    });
  } finally {
    activeVisionRequests.delete(seq);
    if (
      tokenAtStart === sessionToken &&
      activeTabId === tabId &&
      activeMode === 'video_vision'
    ) {
      pumpVisionQueue();
    }
  }
}

async function startMonitorOnTab(
  tabId: number,
  settings: ExtensionSettings,
  tokenAtStart: number,
): Promise<SessionStatus> {
  const captureRegion = await loadCaptureRegion();
  await ensureContentScript(tabId);
  await sendToTab(tabId, {
    type: 'CONTENT_UPDATE_STYLE',
    fontSize: settings.fontSize,
  });

  const monitorRes = await sendToTab<{ ok?: boolean; probe?: OriginalCcProbeResult }>(tabId, {
    type: 'CONTENT_START_CC_MONITOR',
    sourceLanguage: settings.sourceLanguage,
    captionSource: settings.captionSource,
    captureRegion,
  });

  if (tokenAtStart !== sessionToken || activeTabId !== tabId) {
    return currentStatus;
  }

  const probe: OriginalCcProbeResult = monitorRes?.probe ?? {
    hasTrack: false,
    hasLoadedCues: false,
    hasDomCaption: false,
  };

  if (settings.captionSource === 'video_vision') {
    await activateVideoVision(tabId, settings, tokenAtStart);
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
      void processNativeCaption(tabId, probe.initialText, probe.trackLanguage);
    }
    return currentStatus;
  }

  // captionSource === 'auto': Native CC first, automatic Video Vision fallback when absent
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
      void processNativeCaption(tabId, probe.initialText, probe.trackLanguage);
    }
    return currentStatus;
  }

  await activateVideoVision(tabId, settings, tokenAtStart);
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
  lastRenderedPrimaryText = '';
  lastNativeSourceKey = '';
  activeNativeSourceKeys.clear();
  activeMode = null;
  visionCooldownUntil = 0;
  visionRateLimitUntil = 0;
  clearVisionQueueAndAbortAll();
  captionState.reset();
  visionDeduplicator.reset();
  visionTranslationCache.clear();
  nativeTranslationCache.clear();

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
  lastRenderedPrimaryText = '';
  lastNativeSourceKey = '';
  activeNativeSourceKeys.clear();
  visionCooldownUntil = 0;
  clearVisionQueueAndAbortAll();
  captionState.reset();
  visionDeduplicator.reset();
  visionTranslationCache.clear();
  nativeTranslationCache.clear();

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
    await startMonitorOnTab(tabId, settings, sessionToken);
    return;
  }

  const visionConfigChanged =
    !previous ||
    previous.visionProvider !== settings.visionProvider ||
    previous.visionApiKey !== settings.visionApiKey ||
    previous.visionEndpoint !== settings.visionEndpoint ||
    previous.visionModel !== settings.visionModel ||
    previous.targetLanguage !== settings.targetLanguage ||
    previous.captionMode !== settings.captionMode ||
    sourceLangChanged;

  if (visionConfigChanged) {
    visionTranslationCache.clear();
    nativeTranslationCache.clear();
    lastNativeSourceKey = '';
  }

  if (visionConfigChanged && activeMode === 'video_vision') {
    visionDeduplicator.reset();
    lastRenderedPrimaryText = '';
    visionCooldownUntil = 0;
    visionRateLimitUntil = 0;
    clearVisionQueueAndAbortAll();
    const configCheck = hasUsableVisionConfig(settings);
    broadcastStatus({
      active: true,
      tabId,
      phase: 'vision_active',
      activeSource: 'video_vision',
      message: STATUS_VISION_ACTIVE,
      warning: configCheck.ok ? undefined : configCheck.reason,
    });
    if (configCheck.ok) {
      await sendToTab(tabId, {
        type: 'CONTENT_SET_VISION_ACTIVE',
        enabled: true,
      });
    }
  }
}

// Keep background and active tab synced even if the popup closes immediately after saving.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (!(STORAGE_KEY in changes) && !(VISION_API_KEY_STORAGE_KEY in changes)) {
    return;
  }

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

    case 'OPEN_CAPTURE_REGION_EDITOR': {
      if (activeTabId === null) {
        sendResponse({ ok: false });
        return false;
      }
      const tabId = activeTabId;
      void loadCaptureRegion().then(async (region) => {
        await sendToTab(tabId, {
          type: 'CONTENT_SET_CAPTURE_REGION_EDIT',
          editing: true,
          region,
        });
        sendResponse({ ok: true });
      });
      return true;
    }

    case 'RESET_CAPTURE_REGION': {
      void resetCaptureRegion().then(async (region) => {
        visionDeduplicator.reset();
        lastRenderedPrimaryText = '';
        visionCooldownUntil = 0;
        if (activeTabId !== null) {
          await sendToTab(activeTabId, {
            type: 'CONTENT_SET_CAPTURE_REGION_EDIT',
            editing: false,
            region,
          });
        }
        sendResponse({ ok: true, region });
      });
      return true;
    }

    case 'CAPTURE_REGION_UPDATED': {
      void saveCaptureRegion(message.region).then((region) => {
        visionDeduplicator.reset();
        lastRenderedPrimaryText = '';
        visionCooldownUntil = 0;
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
        if (settings.captionSource === 'video_vision') {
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
        void processNativeCaption(tabId, message.text, message.trackLanguage);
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
        if (settings.captionSource === 'video_vision') {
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
          if (activeMode !== 'video_vision') {
            await activateVideoVision(tabId, settings, sessionToken);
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

    case 'VISION_FRAME_REQUEST': {
      const senderTabId = sender.tab?.id;
      if (
        activeTabId === null ||
        (typeof senderTabId === 'number' && senderTabId !== activeTabId)
      ) {
        sendResponse({ ok: false, skipped: true });
        return false;
      }

      enqueueVisionFrame(activeTabId, message.imageDataUrl, Boolean(message.urgent));
      sendResponse({ ok: true });
      return false;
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
        .captureVisibleTab(senderTab.windowId, { format: 'jpeg', quality: 80 })
        .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
        .catch(() => sendResponse({ ok: false }));
      return true;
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
    // Re-inject overlay, native CC monitor, and Vision loop after full page navigation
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
