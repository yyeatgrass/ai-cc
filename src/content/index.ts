import {
  AI_CC_HOST_ID,
  OriginalCaptionDeduplicator,
  extractActiveCuesText,
  extractDomCaptionText,
  isOwnOverlayNode,
  selectBestTextTrack,
} from '../lib/original-cc';
import type {
  CaptionPayload,
  OriginalCcProbeResult,
  RuntimeMessage,
  SessionStatus,
} from '../types/protocol';

declare global {
  interface Window {
    __AI_CC_CONTENT_INITIALIZED__?: boolean;
  }
}

if (!window.__AI_CC_CONTENT_INITIALIZED__) {
  window.__AI_CC_CONTENT_INITIALIZED__ = true;
  initOverlayController();
}

function initOverlayController(): void {
  const HOST_ID = AI_CC_HOST_ID;
  const STALE_CAPTION_MS = 12_000;
  const DOM_OBSERVER_DEBOUNCE_MS = 180;

  let hostEl: HTMLDivElement | null = null;
  let shadowRoot: ShadowRoot | null = null;
  let boxEl: HTMLDivElement | null = null;
  let primaryEl: HTMLDivElement | null = null;
  let secondaryEl: HTMLDivElement | null = null;
  let noteEl: HTMLDivElement | null = null;
  let statusPillEl: HTMLDivElement | null = null;

  let fontSize = 20;
  let isActive = false;
  let hasCaption = false;
  let customPosition: { left: number; top: number } | null = null;
  let staleTimer: number | null = null;
  let positionRaf: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let observedVideo: HTMLVideoElement | null = null;

  // Original CC monitor state
  let ccMonitoring = false;
  let preferredSourceLanguage = 'auto';
  const ccDeduplicator = new OriginalCaptionDeduplicator();
  let ccObservedVideo: HTMLVideoElement | null = null;
  let ccActiveTrack: TextTrack | null = null;
  const modifiedTrackModes = new Map<TextTrack, TextTrackMode>();
  let isUpdatingTrackMode = false;
  let ccMutationObserver: MutationObserver | null = null;
  let ccDomScanTimer: number | null = null;
  let ccHadAvailableSource = false;

  function findBestVideoElement(): HTMLVideoElement | null {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;

    let best: HTMLVideoElement | null = null;
    let bestScore = -1;

    for (const video of videos) {
      const rect = video.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 80) continue;
      if (
        rect.bottom <= 0 ||
        rect.top >= window.innerHeight ||
        rect.right <= 0 ||
        rect.left >= window.innerWidth
      ) {
        continue;
      }

      const area = rect.width * rect.height;
      const playingBonus = !video.paused && !video.ended && video.readyState >= 2 ? 10 : 1;
      const score = area * playingBonus;
      if (score > bestScore) {
        bestScore = score;
        best = video;
      }
    }

    return best;
  }

  function getFullscreenContainer(): Element | null {
    const fs =
      document.fullscreenElement ??
      (document as Document & { webkitFullscreenElement?: Element | null })
        .webkitFullscreenElement ??
      null;
    if (!fs) return null;
    // Browsers do not visually render child nodes appended inside a bare <video> element.
    if (fs.tagName.toLowerCase() === 'video') {
      return null;
    }
    return fs;
  }

  function mountHostInAppropriateParent(): void {
    if (!hostEl) return;
    const targetParent = getFullscreenContainer() ?? document.documentElement;
    if (hostEl.parentElement !== targetParent) {
      targetParent.appendChild(hostEl);
    }
  }

  function ensureOverlayElements(): void {
    if (hostEl && shadowRoot && boxEl) {
      mountHostInAppropriateParent();
      return;
    }

    const existing = document.getElementById(HOST_ID);
    if (existing) {
      existing.remove();
    }

    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:visible;';

    shadowRoot = hostEl.attachShadow({ mode: 'open' });
    shadowRoot.innerHTML = `
      <style>
        :host {
          all: initial;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
        }
        .cc-box {
          position: fixed;
          left: 50%;
          top: 84%;
          transform: translate(-50%, -100%);
          max-width: min(86vw, 880px);
          min-width: 180px;
          padding: 10px 18px 11px;
          border-radius: 12px;
          background: rgba(12, 15, 23, 0.84);
          backdrop-filter: blur(8px);
          -webkit-backdrop-filter: blur(8px);
          border: 1px solid rgba(255, 255, 255, 0.14);
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42);
          color: #f8fafc;
          text-align: center;
          pointer-events: auto;
          cursor: grab;
          user-select: none;
          touch-action: none;
          transition: opacity 0.2s ease, border-color 0.15s ease;
          opacity: 1;
          box-sizing: border-box;
        }
        .cc-box.hidden {
          display: none;
        }
        .cc-box.dragging {
          cursor: grabbing;
          border-color: rgba(96, 165, 250, 0.75);
          transition: none;
        }
        .cc-box.stale {
          opacity: 0.45;
        }
        .cc-toolbar {
          position: absolute;
          top: -28px;
          right: 6px;
          display: flex;
          align-items: center;
          gap: 4px;
          opacity: 0;
          pointer-events: none;
          transition: opacity 0.15s ease;
        }
        .cc-box:hover .cc-toolbar,
        .cc-box.dragging .cc-toolbar {
          opacity: 1;
          pointer-events: auto;
        }
        .cc-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.2);
          background: rgba(15, 23, 42, 0.9);
          color: #e2e8f0;
          font-size: 11px;
          line-height: 1;
          padding: 4px 8px;
          border-radius: 6px;
          cursor: pointer;
        }
        .cc-btn:hover {
          background: rgba(30, 41, 59, 0.96);
          color: #ffffff;
        }
        .cc-primary {
          font-size: var(--cc-font-size, 20px);
          font-weight: 600;
          line-height: 1.38;
          color: #ffffff;
          text-shadow: 0 1px 3px rgba(0, 0, 0, 0.85);
          word-break: break-word;
        }
        .cc-secondary {
          margin-top: 4px;
          font-size: calc(var(--cc-font-size, 20px) * 0.78);
          font-weight: 400;
          line-height: 1.35;
          color: #cbd5e1;
          text-shadow: 0 1px 2px rgba(0, 0, 0, 0.8);
          word-break: break-word;
        }
        .cc-secondary:empty {
          display: none;
        }
        .cc-note {
          margin-top: 5px;
          font-size: 11px;
          line-height: 1.25;
          color: #fcd34d;
          opacity: 0.9;
        }
        .cc-note:empty {
          display: none;
        }
        .cc-status-pill {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          font-size: 13px;
          font-weight: 500;
          color: #e2e8f0;
        }
        .cc-status-pill.hidden {
          display: none;
        }
        .cc-dot {
          width: 8px;
          height: 8px;
          border-radius: 999px;
          background: #38bdf8;
          box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.25);
          flex-shrink: 0;
        }
        .cc-dot.dot-live {
          background: #22c55e;
          box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.25);
        }
        .cc-dot.dot-waiting {
          background: #f59e0b;
          box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.25);
        }
        .cc-dot.dot-error {
          background: #ef4444;
          box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.25);
        }
      </style>
      <div class="cc-box hidden" part="box" title="Drag to reposition. Double-click to reset position.">
        <div class="cc-toolbar">
          <button type="button" class="cc-btn" data-action="reset">Reset pos</button>
          <button type="button" class="cc-btn" data-action="hide">Hide</button>
        </div>
        <div class="cc-status-pill hidden"><span class="cc-dot"></span><span class="cc-status-text"></span></div>
        <div class="cc-primary"></div>
        <div class="cc-secondary"></div>
        <div class="cc-note"></div>
      </div>
    `;

    boxEl = shadowRoot.querySelector('.cc-box');
    primaryEl = shadowRoot.querySelector('.cc-primary');
    secondaryEl = shadowRoot.querySelector('.cc-secondary');
    noteEl = shadowRoot.querySelector('.cc-note');
    statusPillEl = shadowRoot.querySelector('.cc-status-pill');

    if (boxEl) {
      boxEl.style.setProperty('--cc-font-size', `${fontSize}px`);
      attachDragHandlers(boxEl);
      attachToolbarHandlers(boxEl);
    }

    mountHostInAppropriateParent();
    startObservingLayout();
  }

  function attachToolbarHandlers(box: HTMLDivElement): void {
    box.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const action = target?.getAttribute('data-action');
      if (action === 'reset') {
        event.stopPropagation();
        customPosition = null;
        schedulePositionUpdate();
      } else if (action === 'hide') {
        event.stopPropagation();
        box.classList.add('hidden');
      }
    });

    box.addEventListener('dblclick', () => {
      customPosition = null;
      schedulePositionUpdate();
    });
  }

  function attachDragHandlers(box: HTMLDivElement): void {
    let dragging = false;
    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;

    box.addEventListener('pointerdown', (event) => {
      if ((event.target as HTMLElement | null)?.closest('.cc-toolbar')) {
        return;
      }
      if (event.button !== 0) return;

      const rect = box.getBoundingClientRect();
      dragging = true;
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      originLeft = rect.left + rect.width / 2;
      originTop = rect.bottom;

      box.classList.add('dragging');
      try {
        box.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failures
      }
    });

    box.addEventListener('pointermove', (event) => {
      if (!dragging || event.pointerId !== pointerId) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      const rect = box.getBoundingClientRect();
      const halfW = rect.width / 2;

      const clampedLeft = Math.min(
        window.innerWidth - Math.max(24, halfW * 0.4),
        Math.max(Math.max(24, halfW * 0.4), originLeft + dx),
      );
      const clampedTop = Math.min(
        window.innerHeight - 12,
        Math.max(rect.height + 16, originTop + dy),
      );

      customPosition = { left: clampedLeft, top: clampedTop };
      applyBoxPosition();
    });

    const endDrag = (event: PointerEvent) => {
      if (!dragging || event.pointerId !== pointerId) return;
      dragging = false;
      pointerId = null;
      box.classList.remove('dragging');
      try {
        box.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore release errors
      }
    };

    box.addEventListener('pointerup', endDrag);
    box.addEventListener('pointercancel', endDrag);
  }

  function applyBoxPosition(): void {
    if (!boxEl) return;

    if (customPosition) {
      boxEl.style.left = `${customPosition.left}px`;
      boxEl.style.top = `${customPosition.top}px`;
      boxEl.style.maxWidth = 'min(86vw, 880px)';
      return;
    }

    const video = findBestVideoElement();
    if (video && video !== observedVideo) {
      if (observedVideo && resizeObserver) {
        resizeObserver.unobserve(observedVideo);
      }
      observedVideo = video;
      resizeObserver?.observe(video);
    }

    if (video) {
      const rect = video.getBoundingClientRect();
      const centerX = Math.min(
        window.innerWidth - 40,
        Math.max(40, rect.left + rect.width / 2),
      );
      // Anchor slightly above the bottom edge of the video so player controls stay usable
      const bottomOffset = Math.min(68, Math.max(28, rect.height * 0.1));
      const anchorY = Math.min(
        window.innerHeight - 20,
        Math.max(80, rect.bottom - bottomOffset),
      );

      boxEl.style.left = `${centerX}px`;
      boxEl.style.top = `${anchorY}px`;
      boxEl.style.maxWidth = `${Math.max(240, Math.min(rect.width * 0.9, 880))}px`;
      return;
    }

    // Viewport bottom fallback
    boxEl.style.left = `${window.innerWidth / 2}px`;
    boxEl.style.top = `${window.innerHeight - 36}px`;
    boxEl.style.maxWidth = 'min(86vw, 880px)';
  }

  function schedulePositionUpdate(): void {
    if (positionRaf !== null) return;
    positionRaf = window.requestAnimationFrame(() => {
      positionRaf = null;
      mountHostInAppropriateParent();
      applyBoxPosition();
    });
  }

  function startObservingLayout(): void {
    if (resizeObserver) return;
    resizeObserver = new ResizeObserver(() => schedulePositionUpdate());
    window.addEventListener('resize', schedulePositionUpdate, { passive: true });
    window.addEventListener('scroll', schedulePositionUpdate, { passive: true });
    document.addEventListener('fullscreenchange', () => {
      customPosition = null;
      schedulePositionUpdate();
    });
    document.addEventListener('webkitfullscreenchange', () => {
      customPosition = null;
      schedulePositionUpdate();
    });
  }

  // --- Original CC detection & monitoring ---

  function sendOriginalCcText(rawText: string, trackLanguage?: string): void {
    if (!ccMonitoring) return;
    const accepted = ccDeduplicator.accept(rawText);
    if (!accepted) return;

    ccHadAvailableSource = true;
    const message: RuntimeMessage = {
      type: 'ORIGINAL_CC_TEXT',
      text: accepted,
      ...(trackLanguage ? { trackLanguage } : {}),
    };
    chrome.runtime.sendMessage(message).catch(() => {
      // Background worker may be waking
    });
  }

  function sendOriginalCcStatus(available: boolean, hasLoadedCues?: boolean, detail?: string): void {
    if (!ccMonitoring) return;
    ccHadAvailableSource = available;
    const message: RuntimeMessage = {
      type: 'ORIGINAL_CC_STATUS',
      available,
      ...(typeof hasLoadedCues === 'boolean' ? { hasLoadedCues } : {}),
      ...(detail ? { detail } : {}),
    };
    chrome.runtime.sendMessage(message).catch(() => {
      // Background worker may be waking
    });
  }

  function restoreModifiedTrackModes(keepTrack?: TextTrack | null): void {
    isUpdatingTrackMode = true;
    try {
      for (const [track, previousMode] of Array.from(modifiedTrackModes.entries())) {
        if (keepTrack && track === keepTrack) continue;
        try {
          if (track.mode === 'hidden') {
            track.mode = previousMode;
          }
        } catch {
          // Ignore if video/track was torn down
        }
        modifiedTrackModes.delete(track);
      }
    } finally {
      isUpdatingTrackMode = false;
    }
  }

  const handleCueChange = (): void => {
    if (!ccMonitoring || !ccActiveTrack) return;
    const text = extractActiveCuesText(ccActiveTrack);
    if (text) {
      sendOriginalCcText(text, ccActiveTrack.language || undefined);
    }
  };

  function detachActiveTrack(): void {
    if (ccActiveTrack) {
      ccActiveTrack.removeEventListener('cuechange', handleCueChange);
      ccActiveTrack = null;
    }
  }

  function bindBestTextTrack(video: HTMLVideoElement | null): TextTrack | null {
    if (!video || !video.textTracks || video.textTracks.length === 0) {
      detachActiveTrack();
      restoreModifiedTrackModes();
      return null;
    }

    const best = selectBestTextTrack(video.textTracks, preferredSourceLanguage);
    if (!best) {
      detachActiveTrack();
      restoreModifiedTrackModes();
      return null;
    }

    // Avoid detaching/re-toggling when the exact same track is already bound and readable
    if (best === ccActiveTrack && best.mode !== 'disabled') {
      return best;
    }

    detachActiveTrack();
    restoreModifiedTrackModes(best);

    if (best.mode === 'disabled') {
      modifiedTrackModes.set(best, 'disabled');
      isUpdatingTrackMode = true;
      try {
        // Switching to 'hidden' loads WebVTT cues and fires cuechange without rendering duplicate native captions
        best.mode = 'hidden';
      } catch {
        modifiedTrackModes.delete(best);
      } finally {
        isUpdatingTrackMode = false;
      }
    }

    ccActiveTrack = best;
    ccActiveTrack.addEventListener('cuechange', handleCueChange);
    return best;
  }

  const handleTrackListChange = (): void => {
    if (!ccMonitoring || isUpdatingTrackMode) return;
    const track = bindBestTextTrack(ccObservedVideo);
    if (track) {
      const hasLoadedCues = (track.cues?.length ?? 0) > 0 || (track.activeCues?.length ?? 0) > 0;
      if (!ccHadAvailableSource || hasLoadedCues) {
        sendOriginalCcStatus(true, hasLoadedCues, track.label || track.language || 'textTrack');
      }
      const text = extractActiveCuesText(track);
      if (text) {
        sendOriginalCcText(text, track.language || undefined);
      }
      return;
    }

    const videoRect = ccObservedVideo ? ccObservedVideo.getBoundingClientRect() : null;
    const domCaption = extractDomCaptionText(document, videoRect);
    if (domCaption) {
      sendOriginalCcText(domCaption.text);
    } else if (ccHadAvailableSource) {
      sendOriginalCcStatus(false, false, 'textTrack removed');
    }
  };

  function detachObservedVideoTracks(): void {
    detachActiveTrack();
    restoreModifiedTrackModes();
    if (ccObservedVideo?.textTracks) {
      ccObservedVideo.textTracks.removeEventListener('addtrack', handleTrackListChange);
      ccObservedVideo.textTracks.removeEventListener('removetrack', handleTrackListChange);
      ccObservedVideo.textTracks.removeEventListener('change', handleTrackListChange);
    }
    ccObservedVideo = null;
  }

  function attachVideoForCc(video: HTMLVideoElement | null): TextTrack | null {
    if (video === ccObservedVideo && ccObservedVideo !== null) {
      return ccActiveTrack ?? bindBestTextTrack(video);
    }

    detachObservedVideoTracks();
    ccObservedVideo = video;

    if (video?.textTracks) {
      video.textTracks.addEventListener('addtrack', handleTrackListChange);
      video.textTracks.addEventListener('removetrack', handleTrackListChange);
      video.textTracks.addEventListener('change', handleTrackListChange);
    }

    return bindBestTextTrack(video);
  }

  function scanDomCaptions(): void {
    if (!ccMonitoring) return;

    const latestVideo = findBestVideoElement();
    if (latestVideo && latestVideo !== ccObservedVideo) {
      const track = attachVideoForCc(latestVideo);
      if (track) {
        const hasLoadedCues = (track.cues?.length ?? 0) > 0 || (track.activeCues?.length ?? 0) > 0;
        sendOriginalCcStatus(true, hasLoadedCues, track.label || track.language || 'textTrack');
        const cueText = extractActiveCuesText(track);
        if (cueText) {
          sendOriginalCcText(cueText, track.language || undefined);
          return;
        }
      }
    }

    // Prefer active HTML5 TextTrack cues when present; otherwise inspect player caption DOM overlays
    if (ccActiveTrack) {
      const cueText = extractActiveCuesText(ccActiveTrack);
      if (cueText) {
        sendOriginalCcText(cueText, ccActiveTrack.language || undefined);
        return;
      }
    }

    const videoRect = (latestVideo ?? ccObservedVideo)?.getBoundingClientRect() ?? null;
    const domCaption = extractDomCaptionText(document, videoRect);
    if (domCaption) {
      sendOriginalCcText(domCaption.text);
    }
  }

  function scheduleDomScan(): void {
    if (!ccMonitoring) return;
    if (ccDomScanTimer !== null) {
      window.clearTimeout(ccDomScanTimer);
    }
    ccDomScanTimer = window.setTimeout(() => {
      ccDomScanTimer = null;
      scanDomCaptions();
    }, DOM_OBSERVER_DEBOUNCE_MS);
  }

  function startOriginalCcMonitor(sourceLanguage: string): OriginalCcProbeResult {
    stopOriginalCcMonitor();

    ccMonitoring = true;
    preferredSourceLanguage = sourceLanguage || 'auto';
    ccDeduplicator.reset();
    ccHadAvailableSource = false;

    const video = findBestVideoElement();
    const track = attachVideoForCc(video);
    const hasTrack = track !== null;
    const hasLoadedCues = Boolean(
      track && ((track.cues?.length ?? 0) > 0 || (track.activeCues?.length ?? 0) > 0),
    );
    const trackCueText = track ? extractActiveCuesText(track) : '';

    const videoRect = video ? video.getBoundingClientRect() : null;
    const domCaption = !trackCueText ? extractDomCaptionText(document, videoRect) : null;
    const hasDomCaption = domCaption !== null;

    const rawInitialText = trackCueText || domCaption?.text || '';
    const initialText = rawInitialText ? (ccDeduplicator.accept(rawInitialText) ?? undefined) : undefined;
    ccHadAvailableSource = hasTrack || hasDomCaption;

    const targetRoot = document.body ?? document.documentElement;
    if (targetRoot) {
      ccMutationObserver = new MutationObserver((mutations) => {
        if (!ccMonitoring) return;
        const hasRelevantMutation = mutations.some((mutation) => !isOwnOverlayNode(mutation.target));
        if (hasRelevantMutation) {
          scheduleDomScan();
        }
      });
      ccMutationObserver.observe(targetRoot, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    return {
      hasTrack,
      hasLoadedCues,
      hasDomCaption,
      initialText,
      trackLanguage: track?.language || undefined,
      detail: track
        ? `textTrack:${track.language || track.label || track.kind}`
        : domCaption?.matchedSelector,
    };
  }

  function updateCcSourceLanguage(sourceLanguage: string): void {
    preferredSourceLanguage = sourceLanguage || 'auto';
    if (!ccMonitoring) return;

    const video = findBestVideoElement() ?? ccObservedVideo;
    const track =
      video !== ccObservedVideo ? attachVideoForCc(video) : bindBestTextTrack(video);
    if (track) {
      ccDeduplicator.reset();
      const text = extractActiveCuesText(track);
      if (text) {
        sendOriginalCcText(text, track.language || undefined);
      }
    }
  }

  function stopOriginalCcMonitor(): void {
    ccMonitoring = false;
    ccHadAvailableSource = false;
    ccDeduplicator.reset();

    if (ccDomScanTimer !== null) {
      window.clearTimeout(ccDomScanTimer);
      ccDomScanTimer = null;
    }
    if (ccMutationObserver) {
      ccMutationObserver.disconnect();
      ccMutationObserver = null;
    }
    detachObservedVideoTracks();
  }

  // --- Overlay display ---

  function showStatus(status: SessionStatus): void {
    isActive = status.active;
    if (!status.active) {
      hideAndReset();
      return;
    }

    ensureOverlayElements();
    if (!boxEl || !statusPillEl || !primaryEl || !secondaryEl || !noteEl) return;

    // Show status pill inside the overlay while waiting for native captions or before the first caption arrives
    if (!hasCaption || status.phase === 'waiting' || status.phase === 'error') {
      boxEl.classList.remove('hidden', 'stale');
      statusPillEl.classList.remove('hidden');
      const dotEl = statusPillEl.querySelector('.cc-dot');
      if (dotEl) {
        dotEl.className =
          status.phase === 'listening'
            ? 'cc-dot dot-live'
            : status.phase === 'waiting'
              ? 'cc-dot dot-waiting'
              : status.phase === 'error'
                ? 'cc-dot dot-error'
                : 'cc-dot';
      }
      const textEl = statusPillEl.querySelector('.cc-status-text');
      if (textEl) {
        textEl.textContent = status.error ? `${status.message}: ${status.error}` : status.message;
      }
      if (!hasCaption || status.phase === 'waiting') {
        primaryEl.textContent = '';
        secondaryEl.textContent = '';
        noteEl.textContent = '';
      }
      schedulePositionUpdate();
    }
  }

  function showCaption(caption: CaptionPayload): void {
    isActive = true;
    hasCaption = true;
    ensureOverlayElements();
    if (!boxEl || !statusPillEl || !primaryEl || !secondaryEl || !noteEl) return;

    boxEl.classList.remove('hidden', 'stale');
    statusPillEl.classList.add('hidden');

    primaryEl.textContent = caption.primaryText;
    secondaryEl.textContent = caption.secondaryText ?? '';
    noteEl.textContent = caption.note ?? '';

    if (staleTimer !== null) {
      window.clearTimeout(staleTimer);
    }
    staleTimer = window.setTimeout(() => {
      if (isActive && boxEl) {
        boxEl.classList.add('stale');
      }
    }, STALE_CAPTION_MS);

    schedulePositionUpdate();
  }

  function updateFontSize(nextSize: number): void {
    fontSize = nextSize;
    if (boxEl) {
      boxEl.style.setProperty('--cc-font-size', `${fontSize}px`);
      schedulePositionUpdate();
    }
  }

  function hideAndReset(): void {
    isActive = false;
    hasCaption = false;
    stopOriginalCcMonitor();
    if (staleTimer !== null) {
      window.clearTimeout(staleTimer);
      staleTimer = null;
    }
    if (boxEl) {
      boxEl.classList.add('hidden');
      boxEl.classList.remove('stale');
    }
    if (primaryEl) primaryEl.textContent = '';
    if (secondaryEl) secondaryEl.textContent = '';
    if (noteEl) noteEl.textContent = '';
    if (statusPillEl) statusPillEl.classList.add('hidden');
  }

  chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    switch (message.type) {
      case 'CONTENT_PING':
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_START_CC_MONITOR': {
        const probe = startOriginalCcMonitor(message.sourceLanguage);
        sendResponse({ ok: true, probe });
        return false;
      }

      case 'CONTENT_UPDATE_SOURCE_LANGUAGE':
        updateCcSourceLanguage(message.sourceLanguage);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_SHOW_CAPTION':
        showCaption(message.caption);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_STATUS':
        showStatus(message.status);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_UPDATE_STYLE':
        updateFontSize(message.fontSize);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_STOP':
        hideAndReset();
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });
}
