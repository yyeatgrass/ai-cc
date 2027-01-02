import type { CaptureRegion } from '../types/protocol';
import { DEFAULT_CAPTURE_REGION } from './constants';
import type { RectLike } from './original-cc';

export const VISION_SAMPLE_INTERVAL_MS = 300;
export const VISION_FALLBACK_SAMPLE_INTERVAL_MS = 550;
export const VISION_MAX_IMAGE_WIDTH = 768;
export const VISION_MAX_IMAGE_HEIGHT = 480;
export const VISION_JPEG_QUALITY = 0.72;
export const MIN_CAPTURE_REGION_WIDTH = 0.12;
export const MIN_CAPTURE_REGION_HEIGHT = 0.06;

export const FRAME_DIFF_GRID_W = 64;
export const FRAME_DIFF_GRID_H = 32;

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function clampCaptureRegion(raw: Partial<CaptureRegion> | undefined): CaptureRegion {
  const rawW =
    typeof raw?.width === 'number' && Number.isFinite(raw.width)
      ? raw.width
      : DEFAULT_CAPTURE_REGION.width;
  const rawH =
    typeof raw?.height === 'number' && Number.isFinite(raw.height)
      ? raw.height
      : DEFAULT_CAPTURE_REGION.height;

  const width = Math.min(1, Math.max(MIN_CAPTURE_REGION_WIDTH, rawW));
  const height = Math.min(1, Math.max(MIN_CAPTURE_REGION_HEIGHT, rawH));

  const rawX =
    typeof raw?.x === 'number' && Number.isFinite(raw.x)
      ? raw.x
      : DEFAULT_CAPTURE_REGION.x;
  const rawY =
    typeof raw?.y === 'number' && Number.isFinite(raw.y)
      ? raw.y
      : DEFAULT_CAPTURE_REGION.y;

  const x = Math.min(Math.max(0, rawX), Math.max(0, 1 - width));
  const y = Math.min(Math.max(0, rawY), Math.max(0, 1 - height));

  return {
    x: round4(x),
    y: round4(y),
    width: round4(width),
    height: round4(height),
  };
}

export interface PixelCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export function computeVideoCropRect(
  videoWidth: number,
  videoHeight: number,
  region: CaptureRegion,
): PixelCropRect {
  const safe = clampCaptureRegion(region);
  const w = Math.max(1, Math.round(videoWidth));
  const h = Math.max(1, Math.round(videoHeight));

  const sx = Math.min(w - 1, Math.max(0, Math.round(safe.x * w)));
  const sy = Math.min(h - 1, Math.max(0, Math.round(safe.y * h)));
  const sw = Math.min(w - sx, Math.max(1, Math.round(safe.width * w)));
  const sh = Math.min(h - sy, Math.max(1, Math.round(safe.height * h)));

  return { sx, sy, sw, sh };
}

export function computeRegionOverlayRect(
  videoRect: RectLike,
  region: CaptureRegion,
): { left: number; top: number; width: number; height: number } {
  const safe = clampCaptureRegion(region);
  return {
    left: videoRect.left + safe.x * videoRect.width,
    top: videoRect.top + safe.y * videoRect.height,
    width: safe.width * videoRect.width,
    height: safe.height * videoRect.height,
  };
}

export function computeViewportCropRect(
  videoRect: RectLike,
  region: CaptureRegion,
  devicePixelRatio: number,
  viewportWidth: number,
  viewportHeight: number,
): PixelCropRect | null {
  if (videoRect.width <= 0 || videoRect.height <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return null;
  }

  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const overlay = computeRegionOverlayRect(videoRect, region);

  const cssLeft = Math.max(0, overlay.left);
  const cssTop = Math.max(0, overlay.top);
  const cssRight = Math.min(viewportWidth, overlay.left + overlay.width);
  const cssBottom = Math.min(viewportHeight, overlay.top + overlay.height);

  if (cssRight - cssLeft < 8 || cssBottom - cssTop < 8) {
    return null;
  }

  return {
    sx: Math.round(cssLeft * dpr),
    sy: Math.round(cssTop * dpr),
    sw: Math.max(1, Math.round((cssRight - cssLeft) * dpr)),
    sh: Math.max(1, Math.round((cssBottom - cssTop) * dpr)),
  };
}

/**
 * Downscales large frames cleanly to at most `maxWidth` x `maxHeight` while preserving
 * aspect ratio. Never upscales smaller crops unnecessarily.
 */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxWidth = VISION_MAX_IMAGE_WIDTH,
  maxHeight = VISION_MAX_IMAGE_HEIGHT,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const scale = Math.min(1, maxWidth / w, maxHeight / h);
  if (scale >= 1) {
    return { width: w, height: h };
  }
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

export function rectsOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

// --- Fast Downscaled Grayscale Frame Change Detection ---

export function computeGrayscaleSignature(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  gridW = FRAME_DIFF_GRID_W,
  gridH = FRAME_DIFF_GRID_H,
): Uint8Array {
  const out = new Uint8Array(gridW * gridH);
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return out;
  }

  for (let gy = 0; gy < gridH; gy++) {
    const sy = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / gridH));
    for (let gx = 0; gx < gridW; gx++) {
      const sx = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / gridW));
      const idx = (sy * width + sx) * 4;
      const lum = Math.round(
        0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2],
      );
      out[gy * gridW + gx] = lum;
    }
  }

  return out;
}

export interface FrameDiffStats {
  meanAbsDiff: number;
  changedCellRatio: number;
}

export function computeFrameDifference(
  prev: Uint8Array | null,
  next: Uint8Array,
  cellDiffThreshold = 20,
): FrameDiffStats {
  if (!prev || prev.length !== next.length || next.length === 0) {
    return { meanAbsDiff: 1, changedCellRatio: 1 };
  }

  let diffSum = 0;
  let changedCells = 0;

  for (let i = 0; i < next.length; i++) {
    const d = Math.abs(prev[i] - next[i]);
    diffSum += d;
    if (d >= cellDiffThreshold) {
      changedCells++;
    }
  }

  return {
    meanAbsDiff: diffSum / (next.length * 255),
    changedCellRatio: changedCells / next.length,
  };
}

export function hasFrameChanged(
  prev: Uint8Array | null,
  next: Uint8Array,
  madThreshold = 0.024,
  changedCellRatioThreshold = 0.035,
): boolean {
  const stats = computeFrameDifference(prev, next);
  return stats.meanAbsDiff >= madThreshold || stats.changedCellRatio >= changedCellRatioThreshold;
}

// --- Subtitle Text Deduplication for Vision Responses ---

export function normalizeSubtitleForCompare(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?;:'"()[\]{}、。！？「」『』（）・\-–—…~`]+/g, '');
}

/**
 * Prevents flickering when a moving video background triggers a Vision API call for a
 * subtitle that is already on screen: hold partial streamed updates while they remain a
 * prefix of the currently displayed subtitle, and emit immediately as soon as text diverges.
 */
export function shouldEmitStreamPreview(
  partialText: string,
  previousDisplayedText: string,
): boolean {
  const partialKey = normalizeSubtitleForCompare(partialText);
  if (!partialKey) return false;
  const previousKey = normalizeSubtitleForCompare(previousDisplayedText);
  if (!previousKey) return true;
  return !previousKey.startsWith(partialKey);
}

/**
 * Suppresses consecutive identical Vision API captions while tolerating brief
 * empty-frame gaps without clearing the active subtitle prematurely.
 */
export class VisionCaptionDeduplicator {
  private lastKey = '';
  private consecutiveEmpty = 0;
  private readonly emptyResetThreshold: number;

  constructor(emptyResetThreshold = 3) {
    this.emptyResetThreshold = emptyResetThreshold;
  }

  accept(originalText: string): string | null {
    const cleaned = originalText.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
      this.recordEmpty();
      return null;
    }

    const key = normalizeSubtitleForCompare(cleaned);
    if (!key) {
      this.recordEmpty();
      return null;
    }

    this.consecutiveEmpty = 0;
    if (key === this.lastKey) {
      return null;
    }

    this.lastKey = key;
    return cleaned;
  }

  recordEmpty(): void {
    this.consecutiveEmpty++;
    if (this.consecutiveEmpty >= this.emptyResetThreshold) {
      this.lastKey = '';
    }
  }

  reset(): void {
    this.lastKey = '';
    this.consecutiveEmpty = 0;
  }
}
