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

// --- Subtitle Text Deduplication & Session Translation Cache ---

const FUZZY_SUBTITLE_MIN_LEN = 14;
const FUZZY_SUBTITLE_MAX_EDIT_RATIO = 0.1;

export function normalizeSubtitleForCompare(text: string): string {
  return text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s.,!?;:'"()[\]{}、。！？「」『』（）・\-–—…~`]+/g, '');
}

function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) {
      return maxDist + 1;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

/**
 * Returns true if two subtitle source strings represent the same burned-in subtitle,
 * ignoring punctuation/whitespace/width differences and tolerating minor 1–2 char OCR
 * jitter on longer subtitles while keeping short subtitles strictly exact.
 */
export function areSubtitlesEquivalent(a: string, b: string): boolean {
  const keyA = normalizeSubtitleForCompare(a);
  const keyB = normalizeSubtitleForCompare(b);
  if (!keyA || !keyB) return false;
  if (keyA === keyB) return true;

  const minLen = Math.min(keyA.length, keyB.length);
  if (minLen < FUZZY_SUBTITLE_MIN_LEN) {
    return false;
  }

  const maxLen = Math.max(keyA.length, keyB.length);
  const maxDist = Math.floor(maxLen * FUZZY_SUBTITLE_MAX_EDIT_RATIO);
  if (maxDist < 1) return false;

  return boundedEditDistance(keyA, keyB, maxDist) <= maxDist;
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
 * Suppresses consecutive identical (or minor OCR-jitter equivalent) Vision API source
 * subtitles while tolerating brief empty-frame gaps without clearing the active subtitle.
 */
export class VisionCaptionDeduplicator {
  private lastKey = '';
  private lastText = '';
  private consecutiveEmpty = 0;
  private readonly emptyResetThreshold: number;

  constructor(emptyResetThreshold = 3) {
    this.emptyResetThreshold = emptyResetThreshold;
  }

  getCurrentText(): string {
    return this.lastText;
  }

  isSameAsCurrent(sourceText: string): boolean {
    if (!this.lastKey) return false;
    return areSubtitlesEquivalent(sourceText, this.lastText);
  }

  touchActive(): void {
    this.consecutiveEmpty = 0;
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
    if (this.lastKey && areSubtitlesEquivalent(cleaned, this.lastText)) {
      return null;
    }

    this.lastKey = key;
    this.lastText = cleaned;
    return cleaned;
  }

  recordEmpty(): void {
    this.consecutiveEmpty++;
    if (this.consecutiveEmpty >= this.emptyResetThreshold) {
      this.lastKey = '';
      this.lastText = '';
    }
  }

  reset(): void {
    this.lastKey = '';
    this.lastText = '';
    this.consecutiveEmpty = 0;
  }
}

/**
 * Bounded LRU cache mapping normalized source subtitle text to its first translation,
 * guaranteeing that repeated or re-sampled source text always reuses the same translation.
 */
export class TranslationCache<T> {
  private readonly entries = new Map<string, T>();
  private readonly maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(sourceText: string): T | undefined {
    const key = normalizeSubtitleForCompare(sourceText);
    if (!key) return undefined;

    const exact = this.entries.get(key);
    if (exact !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, exact);
      return exact;
    }

    if (key.length >= FUZZY_SUBTITLE_MIN_LEN) {
      for (const [entryKey, value] of this.entries) {
        if (areSubtitlesEquivalent(key, entryKey)) {
          this.entries.delete(entryKey);
          this.entries.set(entryKey, value);
          return value;
        }
      }
    }

    return undefined;
  }

  set(sourceText: string, value: T): void {
    const key = normalizeSubtitleForCompare(sourceText);
    if (!key) return;

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, value);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
