import { DEFAULT_CAPTURE_REGION } from '../lib/constants';
import {
  AI_CC_HOST_ID,
  OriginalCaptionDeduplicator,
  extractActiveCuesText,
  extractDomCaptionText,
  isOwnOverlayNode,
  selectBestTextTrack,
} from '../lib/original-cc';
import {
  FRAME_DIFF_GRID_H,
  FRAME_DIFF_GRID_W,
  MIN_CAPTURE_REGION_HEIGHT,
  MIN_CAPTURE_REGION_WIDTH,
  VISION_FALLBACK_SAMPLE_INTERVAL_MS,
  VISION_JPEG_QUALITY,
  VISION_MAX_IMAGE_HEIGHT,
  VISION_MAX_IMAGE_WIDTH,
  VISION_SAMPLE_INTERVAL_MS,
  clampCaptureRegion,
  computeGrayscaleSignature,
  computeRegionOverlayRect,
  computeScaledDimensions,
  computeVideoCropRect,
  computeViewportCropRect,
  hasFrameChanged,
  rectsOverlap,
} from '../lib/video-frame';
import type {
  CaptionPayload,
  CaptionSource,
  CaptureRegion,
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

type ResizeHandleDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

function initOverlayController(): void {
  const HOST_ID = AI_CC_HOST_ID;
  const STALE_CAPTION_MS = 12_000;
  const DOM_OBSERVER_DEBOUNCE_MS = 50;

  let hostEl: HTMLDivElement | null = null;
  let shadowRoot: ShadowRoot | null = null;
  let boxEl: HTMLDivElement | null = null;
  let primaryEl: HTMLDivElement | null = null;
  let secondaryEl: HTMLDivElement | null = null;
  let noteEl: HTMLDivElement | null = null;
  let statusPillEl: HTMLDivElement | null = null;
  let regionToolbarBtnEl: HTMLButtonElement | null = null;
  let captureRegionEl: HTMLDivElement | null = null;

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
  let currentCaptionSource: CaptionSource = 'auto';
  const ccDeduplicator = new OriginalCaptionDeduplicator();
  let ccObservedVideo: HTMLVideoElement | null = null;
  let ccActiveTrack: TextTrack | null = null;
  const modifiedTrackModes = new Map<TextTrack, TextTrackMode>();
  let isUpdatingTrackMode = false;
  let ccMutationObserver: MutationObserver | null = null;
  let ccDomScanTimer: number | null = null;
  let ccHadAvailableSource = false;

  // Video Vision capture state
  let visionEnabled = false;
  let captureRegion: CaptureRegion = { ...DEFAULT_CAPTURE_REGION };
  let captureRegionEditing = false;
  let visionIntervalId: number | null = null;
  let visionCapturing = false;
  let lastFrameSignature: Uint8Array | null = null;
  let taintedVideoSrc: string | null = null;
  let lastVisibleTabCaptureAt = 0;
  let visionEventVideo: HTMLVideoElement | null = null;

  // Reusable offscreen canvases: tiny 64x32 diff canvas (~0.2ms readback) + color JPEG frame canvas
  let diffCanvas: HTMLCanvasElement | null = null;
  let frameCanvas: HTMLCanvasElement | null = null;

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
    if (hostEl && shadowRoot && boxEl && captureRegionEl) {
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
          white-space: nowrap;
        }
        .cc-btn:hover {
          background: rgba(30, 41, 59, 0.96);
          color: #ffffff;
        }
        .cc-btn.hidden {
          display: none;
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
          opacity: 0.92;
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

        /* Draggable & resizable dashed cyan Capture Region Editor */
        .capture-region {
          position: fixed;
          border: 2px dashed rgba(34, 211, 238, 0.95);
          background: rgba(34, 211, 238, 0.12);
          box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.18), inset 0 0 0 1px rgba(255, 255, 255, 0.25);
          border-radius: 6px;
          pointer-events: auto;
          cursor: move;
          user-select: none;
          touch-action: none;
          box-sizing: border-box;
        }
        .capture-region.hidden {
          display: none;
        }
        .capture-region-bar {
          position: absolute;
          top: -34px;
          left: 0;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 4px 8px;
          border-radius: 8px;
          background: rgba(15, 23, 42, 0.95);
          border: 1px solid rgba(34, 211, 238, 0.55);
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.42);
          color: #e2e8f0;
          font-size: 11px;
          font-weight: 500;
          white-space: nowrap;
          cursor: default;
        }
        .capture-region-bar-btn {
          appearance: none;
          border: 1px solid rgba(148, 163, 184, 0.35);
          background: rgba(30, 41, 59, 0.95);
          color: #f1f5f9;
          font-size: 11px;
          font-weight: 600;
          padding: 3px 8px;
          border-radius: 5px;
          cursor: pointer;
        }
        .capture-region-bar-btn:hover {
          background: rgba(51, 65, 85, 0.98);
        }
        .capture-region-bar-btn.done {
          background: #0891b2;
          border-color: #22d3ee;
          color: #ffffff;
        }
        .capture-region-bar-btn.done:hover {
          background: #0e7490;
        }
        .capture-handle {
          position: absolute;
          width: 12px;
          height: 12px;
          background: #22d3ee;
          border: 2px solid #0f172a;
          border-radius: 999px;
          box-sizing: border-box;
        }
        .capture-handle[data-dir="nw"] { top: -6px; left: -6px; cursor: nwse-resize; }
        .capture-handle[data-dir="ne"] { top: -6px; right: -6px; cursor: nesw-resize; }
        .capture-handle[data-dir="sw"] { bottom: -6px; left: -6px; cursor: nesw-resize; }
        .capture-handle[data-dir="se"] { bottom: -6px; right: -6px; cursor: nwse-resize; }
        .capture-handle[data-dir="n"] { top: -6px; left: calc(50% - 6px); cursor: ns-resize; }
        .capture-handle[data-dir="s"] { bottom: -6px; left: calc(50% - 6px); cursor: ns-resize; }
        .capture-handle[data-dir="w"] { left: -6px; top: calc(50% - 6px); cursor: ew-resize; }
        .capture-handle[data-dir="e"] { right: -6px; top: calc(50% - 6px); cursor: ew-resize; }
      </style>
      <div class="capture-region hidden" part="capture-region">
        <div class="capture-region-bar">
          <span>Capture Region — drag &amp; resize over subtitles</span>
          <button type="button" class="capture-region-bar-btn" data-region-action="reset">Reset region</button>
          <button type="button" class="capture-region-bar-btn done" data-region-action="done">Done</button>
        </div>
        <div class="capture-handle" data-dir="nw"></div>
        <div class="capture-handle" data-dir="n"></div>
        <div class="capture-handle" data-dir="ne"></div>
        <div class="capture-handle" data-dir="e"></div>
        <div class="capture-handle" data-dir="se"></div>
        <div class="capture-handle" data-dir="s"></div>
        <div class="capture-handle" data-dir="sw"></div>
        <div class="capture-handle" data-dir="w"></div>
      </div>
      <div class="cc-box hidden" part="box" title="Drag to reposition. Double-click to reset position.">
        <div class="cc-toolbar">
          <button type="button" class="cc-btn" data-action="capture-region">Capture region</button>
          <button type="button" class="cc-btn" data-action="reset">Reset pos</button>
          <button type="button" class="cc-btn" data-action="hide">Hide</button>
        </div>
        <div class="cc-status-pill hidden"><span class="cc-dot"></span><span class="cc-status-text"></span></div>
        <div class="cc-primary"></div>
        <div class="cc-secondary"></div>
        <div class="cc-note"></div>
      </div>
    `;

    captureRegionEl = shadowRoot.querySelector('.capture-region');
    boxEl = shadowRoot.querySelector('.cc-box');
    primaryEl = shadowRoot.querySelector('.cc-primary');
    secondaryEl = shadowRoot.querySelector('.cc-secondary');
    noteEl = shadowRoot.querySelector('.cc-note');
    statusPillEl = shadowRoot.querySelector('.cc-status-pill');
    regionToolbarBtnEl = shadowRoot.querySelector('[data-action="capture-region"]');

    if (boxEl) {
      boxEl.style.setProperty('--cc-font-size', `${fontSize}px`);
      attachDragHandlers(boxEl);
      attachToolbarHandlers(boxEl);
    }

    if (captureRegionEl) {
      attachCaptureRegionHandlers(captureRegionEl);
    }

    updateToolbarVisibility();
    mountHostInAppropriateParent();
    startObservingLayout();
  }

  function updateToolbarVisibility(): void {
    if (!regionToolbarBtnEl) return;
    if (currentCaptionSource === 'native_cc' && !visionEnabled) {
      regionToolbarBtnEl.classList.add('hidden');
    } else {
      regionToolbarBtnEl.classList.remove('hidden');
    }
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
      } else if (action === 'capture-region') {
        event.stopPropagation();
        setCaptureRegionEditing(!captureRegionEditing);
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

  function getActiveVideoBounds(): DOMRect {
    const video = findBestVideoElement();
    if (video) {
      return video.getBoundingClientRect();
    }
    return new DOMRect(0, 0, window.innerWidth, window.innerHeight);
  }

  function applyCaptureRegionPosition(): void {
    if (!captureRegionEl) return;
    if (!captureRegionEditing) {
      captureRegionEl.classList.add('hidden');
      return;
    }

    const vRect = getActiveVideoBounds();
    const rect = computeRegionOverlayRect(vRect, captureRegion);
    captureRegionEl.classList.remove('hidden');
    captureRegionEl.style.left = `${rect.left}px`;
    captureRegionEl.style.top = `${rect.top}px`;
    captureRegionEl.style.width = `${rect.width}px`;
    captureRegionEl.style.height = `${rect.height}px`;

    // Keep the floating control bar inside the viewport if the box is near the top edge
    const barEl = captureRegionEl.querySelector('.capture-region-bar') as HTMLDivElement | null;
    if (barEl) {
      barEl.style.top = rect.top < 42 ? '6px' : '-34px';
    }
  }

  function persistCaptureRegion(): void {
    chrome.runtime
      .sendMessage({
        type: 'CAPTURE_REGION_UPDATED',
        region: captureRegion,
      } satisfies RuntimeMessage)
      .catch(() => {
        // Background worker may be waking
      });
  }

  function setCaptureRegionEditing(editing: boolean, nextRegion?: CaptureRegion): void {
    if (nextRegion) {
      captureRegion = clampCaptureRegion(nextRegion);
    }
    const wasEditing = captureRegionEditing;
    captureRegionEditing = editing;
    ensureOverlayElements();
    applyCaptureRegionPosition();

    if (wasEditing && !editing) {
      persistCaptureRegion();
      lastFrameSignature = null;
      if (visionEnabled) {
        // Trigger an immediate single frame capture (even when paused) for instant feedback
        void captureAndSendVisionFrame(true);
      }
    }
  }

  function attachCaptureRegionHandlers(regionBox: HTMLDivElement): void {
    let mode: 'move' | ResizeHandleDir | null = null;
    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let startRegion: CaptureRegion = { ...captureRegion };
    let videoBounds: DOMRect = new DOMRect(0, 0, 1, 1);

    regionBox.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const action = target?.getAttribute('data-region-action');
      if (action === 'done') {
        event.stopPropagation();
        setCaptureRegionEditing(false);
      } else if (action === 'reset') {
        event.stopPropagation();
        captureRegion = { ...DEFAULT_CAPTURE_REGION };
        applyCaptureRegionPosition();
        persistCaptureRegion();
      }
    });

    regionBox.addEventListener('pointerdown', (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.capture-region-bar')) {
        return;
      }
      if (event.button !== 0) return;

      event.preventDefault();
      event.stopPropagation();

      const handleDir = target?.getAttribute('data-dir') as ResizeHandleDir | null;
      mode = handleDir ?? 'move';
      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      startRegion = { ...captureRegion };
      videoBounds = getActiveVideoBounds();

      try {
        regionBox.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failures
      }
    });

    regionBox.addEventListener('pointermove', (event) => {
      if (!mode || event.pointerId !== pointerId) return;
      if (videoBounds.width <= 0 || videoBounds.height <= 0) return;

      const dxNorm = (event.clientX - startX) / videoBounds.width;
      const dyNorm = (event.clientY - startY) / videoBounds.height;

      if (mode === 'move') {
        captureRegion = clampCaptureRegion({
          x: startRegion.x + dxNorm,
          y: startRegion.y + dyNorm,
          width: startRegion.width,
          height: startRegion.height,
        });
      } else {
        let left = startRegion.x;
        let top = startRegion.y;
        let right = startRegion.x + startRegion.width;
        let bottom = startRegion.y + startRegion.height;

        if (mode.includes('w')) {
          left = Math.max(0, Math.min(right - MIN_CAPTURE_REGION_WIDTH, startRegion.x + dxNorm));
        }
        if (mode.includes('e')) {
          right = Math.min(1, Math.max(left + MIN_CAPTURE_REGION_WIDTH, right + dxNorm));
        }
        if (mode.includes('n')) {
          top = Math.max(0, Math.min(bottom - MIN_CAPTURE_REGION_HEIGHT, startRegion.y + dyNorm));
        }
        if (mode.includes('s')) {
          bottom = Math.min(1, Math.max(top + MIN_CAPTURE_REGION_HEIGHT, bottom + dyNorm));
        }

        captureRegion = clampCaptureRegion({
          x: left,
          y: top,
          width: right - left,
          height: bottom - top,
        });
      }

      applyCaptureRegionPosition();
    });

    const endGesture = (event: PointerEvent) => {
      if (!mode || event.pointerId !== pointerId) return;
      mode = null;
      pointerId = null;
      try {
        regionBox.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore release failures
      }
      persistCaptureRegion();
    };

    regionBox.addEventListener('pointerup', endGesture);
    regionBox.addEventListener('pointercancel', endGesture);

    window.addEventListener('keydown', (event) => {
      if (!captureRegionEditing) return;
      if (event.key === 'Escape' || event.key === 'Enter') {
        event.preventDefault();
        setCaptureRegionEditing(false);
      }
    });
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
      applyCaptureRegionPosition();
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

  // --- Video Frame Capture (Clean Color JPEG + Change Detection) ---

  function ensureCanvas(
    existing: HTMLCanvasElement | null,
    width: number,
    height: number,
  ): HTMLCanvasElement {
    const canvas = existing ?? document.createElement('canvas');
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    return canvas;
  }

  function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to decode visible tab capture'));
      img.src = dataUrl;
    });
  }

  async function captureRegionViaVisibleTab(
    video: HTMLVideoElement,
  ): Promise<{ canvas: HTMLCanvasElement; width: number; height: number } | null> {
    const vRect = video.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const crop = computeViewportCropRect(
      vRect,
      captureRegion,
      dpr,
      window.innerWidth,
      window.innerHeight,
    );
    if (!crop) return null;

    const overlay = computeRegionOverlayRect(vRect, captureRegion);
    const captureBounds = {
      left: overlay.left,
      top: overlay.top,
      right: overlay.left + overlay.width,
      bottom: overlay.top + overlay.height,
    };

    // Hide our own overlay boxes ONLY when they actually overlap the capture region
    const hidCaptionBox = Boolean(
      boxEl &&
        !boxEl.classList.contains('hidden') &&
        rectsOverlap(boxEl.getBoundingClientRect(), captureBounds),
    );
    const hidRegionBox = Boolean(
      captureRegionEl && !captureRegionEl.classList.contains('hidden'),
    );

    if (hidCaptionBox && boxEl) {
      boxEl.style.visibility = 'hidden';
    }
    if (hidRegionBox && captureRegionEl) {
      captureRegionEl.style.visibility = 'hidden';
    }
    if (hidCaptionBox || hidRegionBox) {
      await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
    }

    let response: { ok?: boolean; dataUrl?: string } | undefined;
    try {
      response = (await chrome.runtime.sendMessage({
        type: 'CAPTURE_VISIBLE_TAB_REQUEST',
      } satisfies RuntimeMessage)) as { ok?: boolean; dataUrl?: string } | undefined;
    } finally {
      if (hidCaptionBox && boxEl) {
        boxEl.style.visibility = '';
      }
      if (hidRegionBox && captureRegionEl) {
        captureRegionEl.style.visibility = '';
      }
    }

    if (!response?.ok || !response.dataUrl) {
      return null;
    }

    const img = await loadImageFromDataUrl(response.dataUrl);
    const safeSx = Math.min(img.width - 1, Math.max(0, crop.sx));
    const safeSy = Math.min(img.height - 1, Math.max(0, crop.sy));
    const safeSw = Math.min(img.width - safeSx, Math.max(1, crop.sw));
    const safeSh = Math.min(img.height - safeSy, Math.max(1, crop.sh));

    const scaled = computeScaledDimensions(
      safeSw,
      safeSh,
      VISION_MAX_IMAGE_WIDTH,
      VISION_MAX_IMAGE_HEIGHT,
    );
    frameCanvas = ensureCanvas(frameCanvas, scaled.width, scaled.height);
    const ctx = frameCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, safeSx, safeSy, safeSw, safeSh, 0, 0, scaled.width, scaled.height);
    return { canvas: frameCanvas, width: scaled.width, height: scaled.height };
  }

  function tryDirectVideoDiffAndCapture(
    video: HTMLVideoElement,
    forceCapture: boolean,
  ): { status: 'tainted' } | { status: 'unchanged' } | { status: 'captured'; imageDataUrl: string } | { status: 'skip' } {
    const videoKey = video.currentSrc || video.src || '__inline__';
    if (taintedVideoSrc === videoKey || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return { status: 'tainted' };
    }

    const crop = computeVideoCropRect(video.videoWidth, video.videoHeight, captureRegion);

    // Fast path: draw directly into a tiny 64x32 diff canvas (~8 KB readback, <0.5ms)
    diffCanvas = ensureCanvas(diffCanvas, FRAME_DIFF_GRID_W, FRAME_DIFF_GRID_H);
    const diffCtx = diffCanvas.getContext('2d', { willReadFrequently: true });
    if (!diffCtx) return { status: 'skip' };

    let sig: Uint8Array;
    try {
      diffCtx.imageSmoothingEnabled = true;
      diffCtx.drawImage(
        video,
        crop.sx,
        crop.sy,
        crop.sw,
        crop.sh,
        0,
        0,
        FRAME_DIFF_GRID_W,
        FRAME_DIFF_GRID_H,
      );
      const diffData = diffCtx.getImageData(0, 0, FRAME_DIFF_GRID_W, FRAME_DIFF_GRID_H);
      sig = computeGrayscaleSignature(
        diffData.data,
        FRAME_DIFF_GRID_W,
        FRAME_DIFF_GRID_H,
        FRAME_DIFF_GRID_W,
        FRAME_DIFF_GRID_H,
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'SecurityError') {
        taintedVideoSrc = videoKey;
        return { status: 'tainted' };
      }
      return { status: 'skip' };
    }

    if (!forceCapture && !hasFrameChanged(lastFrameSignature, sig)) {
      return { status: 'unchanged' };
    }
    lastFrameSignature = sig;

    const scaled = computeScaledDimensions(
      crop.sw,
      crop.sh,
      VISION_MAX_IMAGE_WIDTH,
      VISION_MAX_IMAGE_HEIGHT,
    );
    frameCanvas = ensureCanvas(frameCanvas, scaled.width, scaled.height);
    const ctx = frameCanvas.getContext('2d');
    if (!ctx) return { status: 'skip' };

    try {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        video,
        crop.sx,
        crop.sy,
        crop.sw,
        crop.sh,
        0,
        0,
        scaled.width,
        scaled.height,
      );
      const imageDataUrl = frameCanvas.toDataURL('image/jpeg', VISION_JPEG_QUALITY);
      return { status: 'captured', imageDataUrl };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'SecurityError') {
        taintedVideoSrc = videoKey;
        return { status: 'tainted' };
      }
      return { status: 'skip' };
    }
  }

  const handleVideoInstantCapture = (): void => {
    if (!visionEnabled || captureRegionEditing) return;
    lastFrameSignature = null;
    void captureAndSendVisionFrame(true);
  };

  function bindVisionVideoEvents(video: HTMLVideoElement | null): void {
    if (video === visionEventVideo) return;
    if (visionEventVideo) {
      visionEventVideo.removeEventListener('seeked', handleVideoInstantCapture);
      visionEventVideo.removeEventListener('playing', handleVideoInstantCapture);
      visionEventVideo = null;
    }
    if (video) {
      visionEventVideo = video;
      video.addEventListener('seeked', handleVideoInstantCapture, { passive: true });
      video.addEventListener('playing', handleVideoInstantCapture, { passive: true });
    }
  }

  async function captureAndSendVisionFrame(forceCapture = false): Promise<void> {
    if (!visionEnabled || captureRegionEditing || visionCapturing) return;

    const video = findBestVideoElement();
    if (!video || video.readyState < 2) return;
    bindVisionVideoEvents(video);
    if (!forceCapture && (video.paused || video.ended)) return;

    visionCapturing = true;
    try {
      const direct = tryDirectVideoDiffAndCapture(video, forceCapture);
      let imageDataUrl: string | null = null;

      if (direct.status === 'captured') {
        imageDataUrl = direct.imageDataUrl;
      } else if (direct.status === 'unchanged' || direct.status === 'skip') {
        return;
      } else {
        // Cross-origin / DRM video fallback via captureVisibleTab (respect Chrome's ~2/sec quota)
        const now = Date.now();
        if (!forceCapture && now - lastVisibleTabCaptureAt < VISION_FALLBACK_SAMPLE_INTERVAL_MS) {
          return;
        }
        lastVisibleTabCaptureAt = now;

        const captured = await captureRegionViaVisibleTab(video);
        if (!captured || !visionEnabled) return;

        const ctx = captured.canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;

        const imageData = ctx.getImageData(0, 0, captured.width, captured.height);
        const sig = computeGrayscaleSignature(imageData.data, captured.width, captured.height);

        if (!forceCapture && !hasFrameChanged(lastFrameSignature, sig)) {
          return;
        }
        lastFrameSignature = sig;
        imageDataUrl = captured.canvas.toDataURL('image/jpeg', VISION_JPEG_QUALITY);
      }

      if (!imageDataUrl || !visionEnabled) return;

      // Non-blocking dispatch: background acknowledges immediately and manages coalescing/dedup
      chrome.runtime
        .sendMessage({
          type: 'VISION_FRAME_REQUEST',
          imageDataUrl,
          ...(forceCapture ? { urgent: true } : {}),
        } satisfies RuntimeMessage)
        .catch(() => {
          // Background worker may be waking
        });
    } catch {
      // Ignore transient capture errors
    } finally {
      visionCapturing = false;
    }
  }

  function startVisionLoop(): void {
    lastFrameSignature = null;
    if (visionEnabled) {
      // Re-trigger immediate capture after settings refresh (e.g. API key added)
      void captureAndSendVisionFrame(true);
      return;
    }

    visionEnabled = true;
    updateToolbarVisibility();

    // Attempt an immediate capture right away, then poll rapidly (300ms direct / 550ms fallback)
    void captureAndSendVisionFrame(true);
    visionIntervalId = window.setInterval(() => {
      void captureAndSendVisionFrame(false);
    }, VISION_SAMPLE_INTERVAL_MS);
  }

  function stopVisionLoop(): void {
    visionEnabled = false;
    visionCapturing = false;
    lastFrameSignature = null;
    bindVisionVideoEvents(null);
    if (visionIntervalId !== null) {
      window.clearInterval(visionIntervalId);
      visionIntervalId = null;
    }
    updateToolbarVisibility();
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

    if (best === ccActiveTrack && best.mode !== 'disabled') {
      return best;
    }

    detachActiveTrack();
    restoreModifiedTrackModes(best);

    if (best.mode === 'disabled') {
      modifiedTrackModes.set(best, 'disabled');
      isUpdatingTrackMode = true;
      try {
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

  function startOriginalCcMonitor(
    sourceLanguage: string,
    captionSource: CaptionSource,
    initialRegion: CaptureRegion,
  ): OriginalCcProbeResult {
    stopOriginalCcMonitor();
    stopVisionLoop();

    currentCaptionSource = captionSource;
    captureRegion = clampCaptureRegion(initialRegion);
    preferredSourceLanguage = sourceLanguage || 'auto';
    updateToolbarVisibility();

    if (captionSource === 'video_vision') {
      return {
        hasTrack: false,
        hasLoadedCues: false,
        hasDomCaption: false,
        detail: 'video_vision_forced',
      };
    }

    ccMonitoring = true;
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
    lastFrameSignature = null;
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

    const forcePill = !hasCaption || status.phase === 'waiting' || status.phase === 'error';

    if (forcePill) {
      boxEl.classList.remove('hidden', 'stale');
      statusPillEl.classList.remove('hidden');
      const dotEl = statusPillEl.querySelector('.cc-dot');
      if (dotEl) {
        dotEl.className =
          status.phase === 'listening' || status.phase === 'vision_active'
            ? status.warning
              ? 'cc-dot dot-waiting'
              : 'cc-dot dot-live'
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
        noteEl.textContent = status.warning ?? '';
      }
      schedulePositionUpdate();
      return;
    }

    // Keep displaying the active caption while surfacing non-crashing warnings underneath
    if (status.phase === 'vision_active') {
      noteEl.textContent = status.warning ?? '';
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
    captureRegionEditing = false;
    taintedVideoSrc = null;
    stopOriginalCcMonitor();
    stopVisionLoop();
    if (staleTimer !== null) {
      window.clearTimeout(staleTimer);
      staleTimer = null;
    }
    if (boxEl) {
      boxEl.classList.add('hidden');
      boxEl.classList.remove('stale');
    }
    if (captureRegionEl) {
      captureRegionEl.classList.add('hidden');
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
        const probe = startOriginalCcMonitor(
          message.sourceLanguage,
          message.captionSource,
          message.captureRegion,
        );
        sendResponse({ ok: true, probe });
        return false;
      }

      case 'CONTENT_UPDATE_SOURCE_LANGUAGE':
        updateCcSourceLanguage(message.sourceLanguage);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_SET_VISION_ACTIVE':
        if (message.enabled) {
          startVisionLoop();
        } else {
          stopVisionLoop();
        }
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_SET_CAPTURE_REGION_EDIT':
        setCaptureRegionEditing(message.editing, message.region);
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
