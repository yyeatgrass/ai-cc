import type { OcrRegion } from '../types/protocol';
import { DEFAULT_OCR_REGION } from './constants';
import type { RectLike } from './original-cc';

export const OCR_SAMPLE_INTERVAL_MS = 900;
export const MIN_OCR_REGION_WIDTH = 0.12;
export const MIN_OCR_REGION_HEIGHT = 0.06;

export const MIN_OCR_INK_RATIO = 0.0015;
export const MAX_OCR_INK_RATIO = 0.78;

export interface TesseractLanguageMapping {
  tesseractLang: string;
  displayName: string;
  isAutoFallback: boolean;
}

const SOURCE_TO_TESSERACT: Readonly<Record<string, { lang: string; name: string }>> = {
  en: { lang: 'eng', name: 'English' },
  ja: { lang: 'jpn', name: 'Japanese' },
  zh: { lang: 'chi_sim', name: 'Chinese' },
  ko: { lang: 'kor', name: 'Korean' },
  es: { lang: 'spa', name: 'Spanish' },
  fr: { lang: 'fra', name: 'French' },
  de: { lang: 'deu', name: 'German' },
  pt: { lang: 'por', name: 'Portuguese' },
  ru: { lang: 'rus', name: 'Russian' },
};

const CJK_TESSERACT_LANGS = new Set(['jpn', 'chi_sim', 'chi_tra', 'kor']);

export function mapSourceLanguageToTesseract(
  sourceLanguage: string | undefined,
): TesseractLanguageMapping {
  const normalized = sourceLanguage?.trim().toLowerCase() ?? '';
  if (!normalized || normalized === 'auto') {
    return {
      tesseractLang: 'eng',
      displayName: 'English',
      isAutoFallback: true,
    };
  }

  const base = normalized.split(/[-_]/)[0];
  const entry = SOURCE_TO_TESSERACT[normalized] ?? SOURCE_TO_TESSERACT[base];
  if (entry) {
    return {
      tesseractLang: entry.lang,
      displayName: entry.name,
      isAutoFallback: false,
    };
  }

  return {
    tesseractLang: 'eng',
    displayName: 'English',
    isAutoFallback: true,
  };
}

export function formatOcrLoadingMessage(
  sourceLanguage: string | undefined,
  progressPercent?: number,
): string {
  const { displayName } = mapSourceLanguageToTesseract(sourceLanguage);
  if (typeof progressPercent === 'number' && Number.isFinite(progressPercent)) {
    const pct = Math.max(0, Math.min(100, Math.round(progressPercent)));
    return `Loading OCR (${displayName})… ${pct}%`;
  }
  return `Loading OCR (${displayName})…`;
}

export function formatOcrActiveMessage(sourceLanguage: string | undefined): string {
  const { displayName } = mapSourceLanguageToTesseract(sourceLanguage);
  return `Reading Video Text (OCR — ${displayName})`;
}

export function getOcrAutoLanguageHint(sourceLanguage: string | undefined): string | undefined {
  const { isAutoFallback } = mapSourceLanguageToTesseract(sourceLanguage);
  if (!isAutoFallback) return undefined;
  return 'Tip: Select your video’s Source Language (e.g. Japanese) for accurate local OCR.';
}

// --- Normalized OCR Region Math (0..1 relative to <video>) ---

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function clampOcrRegion(raw: Partial<OcrRegion> | undefined): OcrRegion {
  const rawW =
    typeof raw?.width === 'number' && Number.isFinite(raw.width)
      ? raw.width
      : DEFAULT_OCR_REGION.width;
  const rawH =
    typeof raw?.height === 'number' && Number.isFinite(raw.height)
      ? raw.height
      : DEFAULT_OCR_REGION.height;

  const width = Math.min(1, Math.max(MIN_OCR_REGION_WIDTH, rawW));
  const height = Math.min(1, Math.max(MIN_OCR_REGION_HEIGHT, rawH));

  const rawX =
    typeof raw?.x === 'number' && Number.isFinite(raw.x)
      ? raw.x
      : DEFAULT_OCR_REGION.x;
  const rawY =
    typeof raw?.y === 'number' && Number.isFinite(raw.y)
      ? raw.y
      : DEFAULT_OCR_REGION.y;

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
  region: OcrRegion,
): PixelCropRect {
  const safe = clampOcrRegion(region);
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
  region: OcrRegion,
): { left: number; top: number; width: number; height: number } {
  const safe = clampOcrRegion(region);
  return {
    left: videoRect.left + safe.x * videoRect.width,
    top: videoRect.top + safe.y * videoRect.height,
    width: safe.width * videoRect.width,
    height: safe.height * videoRect.height,
  };
}

export function computeViewportCropRect(
  videoRect: RectLike,
  region: OcrRegion,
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

// --- Fast Downscaled Grayscale Frame Change Detection ---

export function computeGrayscaleSignature(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  gridW = 32,
  gridH = 12,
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
  cellDiffThreshold = 18,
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
  madThreshold = 0.032,
  changedCellRatioThreshold = 0.045,
): boolean {
  const stats = computeFrameDifference(prev, next);
  return stats.meanAbsDiff >= madThreshold || stats.changedCellRatio >= changedCellRatioThreshold;
}

// --- Subtitle Pixel Preprocessing ---

export interface SubtitlePreprocessOptions {
  lumThreshold?: number;
  softBand?: number;
  maxSaturation?: number;
}

export interface SubtitlePreprocessResult {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  polarity: 'bright_on_dark' | 'dark_on_light';
  inkRatio: number;
}

/**
 * Converts a cropped video subtitle RGBA buffer into crisp dark-text-on-white-background
 * optimized for Tesseract LSTM OCR. Automatically detects dark-on-light scenes (e.g. slides)
 * vs bright-on-dark burned-in video subtitles (white or yellow text with dark outline/shadow).
 */
export function preprocessSubtitleRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: SubtitlePreprocessOptions = {},
): SubtitlePreprocessResult {
  const totalPixels = width * height;
  const out = new Uint8ClampedArray(totalPixels * 4);
  if (totalPixels === 0) {
    return { data: out, width, height, polarity: 'bright_on_dark', inkRatio: 0 };
  }

  const lumThresh = options.lumThreshold ?? 195;
  const softBand = options.softBand ?? 45;
  const maxSat = options.maxSaturation ?? 90;

  let lumSum = 0;
  let brightCount = 0;
  let darkCount = 0;

  for (let i = 0; i < totalPixels; i++) {
    const o = i * 4;
    const lum = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
    lumSum += lum;
    if (lum >= 190) brightCount++;
    else if (lum <= 85) darkCount++;
  }

  const meanLum = lumSum / totalPixels;
  const brightFrac = brightCount / totalPixels;
  const darkFrac = darkCount / totalPixels;

  const isDarkOnLight =
    meanLum >= 175 && brightFrac >= 0.55 && darkFrac >= 0.01 && darkFrac <= 0.45;

  let inkPixels = 0;

  if (isDarkOnLight) {
    // Preserve dark text pixels, push bright background cleanly to white
    const darkCut = 95;
    const lightCut = 175;
    for (let i = 0; i < totalPixels; i++) {
      const o = i * 4;
      const lum = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
      let v: number;
      if (lum <= darkCut) {
        v = 0;
      } else if (lum >= lightCut) {
        v = 255;
      } else {
        v = Math.round(((lum - darkCut) / (lightCut - darkCut)) * 255);
      }
      if (v < 180) inkPixels++;
      out[o] = v;
      out[o + 1] = v;
      out[o + 2] = v;
      out[o + 3] = 255;
    }

    return {
      data: out,
      width,
      height,
      polarity: 'dark_on_light',
      inkRatio: inkPixels / totalPixels,
    };
  }

  // Bright text (white or light-yellow burned-in subtitles) over darker/busy video background
  const softFloor = lumThresh - softBand;
  const softSatCap = maxSat + 25;

  for (let i = 0; i < totalPixels; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = r >= g ? (r >= b ? r : b) : g >= b ? g : b;
    const minC = r <= g ? (r <= b ? r : b) : g <= b ? g : b;
    const sat = maxC - minC;

    // Support classic yellow burned-in subtitles in addition to white/neutral subtitles
    const isYellowSubtitle = r >= 200 && g >= 185 && b <= 155 && lum >= 185;

    let v = 255;
    if (lum >= lumThresh && (sat <= maxSat || isYellowSubtitle)) {
      v = 0;
    } else if (
      softBand > 0 &&
      lum >= softFloor &&
      (sat <= softSatCap || isYellowSubtitle)
    ) {
      const t = (lum - softFloor) / softBand;
      v = Math.round(255 * (1 - t));
    }

    if (v < 180) inkPixels++;
    out[o] = v;
    out[o + 1] = v;
    out[o + 2] = v;
    out[o + 3] = 255;
  }

  return {
    data: out,
    width,
    height,
    polarity: 'bright_on_dark',
    inkRatio: inkPixels / totalPixels,
  };
}

export function computeOcrScaleFactor(cropWidth: number, cropHeight: number): number {
  if (cropWidth <= 0 || cropHeight <= 0) return 1;
  let scale = 1.5;
  if (cropHeight < 70) {
    scale = 2;
  } else if (cropHeight > 220) {
    scale = 1;
  }
  const maxWidth = 1600;
  if (cropWidth * scale > maxWidth) {
    scale = Math.max(1, maxWidth / cropWidth);
  }
  return scale;
}

/**
 * Pure RGBA upscaling + white border padding + subtitle preprocessing pipeline.
 * Matches the browser canvas pipeline so preprocessing can be verified directly in Node tests.
 */
export function prepareOcrImageRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: SubtitlePreprocessOptions & { scale?: number; padding?: number } = {},
): SubtitlePreprocessResult {
  const scale = options.scale ?? computeOcrScaleFactor(width, height);
  const pad = options.padding ?? 20;
  const scaledW = Math.max(1, Math.round(width * scale));
  const scaledH = Math.max(1, Math.round(height * scale));
  const scaled = new Uint8ClampedArray(scaledW * scaledH * 4);

  for (let y = 0; y < scaledH; y++) {
    const gy = (y + 0.5) / scale - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(gy)));
    const y1 = Math.max(0, Math.min(height - 1, y0 + 1));
    const fy = Math.max(0, gy - y0);
    for (let x = 0; x < scaledW; x++) {
      const gx = (x + 0.5) / scale - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(gx)));
      const x1 = Math.max(0, Math.min(width - 1, x0 + 1));
      const fx = Math.max(0, gx - x0);

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const outIdx = (y * scaledW + x) * 4;
      scaled[outIdx] = Math.round(
        rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11,
      );
      scaled[outIdx + 1] = Math.round(
        rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11,
      );
      scaled[outIdx + 2] = Math.round(
        rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11,
      );
      scaled[outIdx + 3] = 255;
    }
  }

  const processed = preprocessSubtitleRgba(scaled, scaledW, scaledH, options);
  if (pad <= 0) {
    return processed;
  }

  const paddedW = scaledW + pad * 2;
  const paddedH = scaledH + pad * 2;
  const padded = new Uint8ClampedArray(paddedW * paddedH * 4);
  padded.fill(255);

  for (let y = 0; y < scaledH; y++) {
    const srcStart = y * scaledW * 4;
    const dstStart = ((y + pad) * paddedW + pad) * 4;
    padded.set(processed.data.subarray(srcStart, srcStart + scaledW * 4), dstStart);
  }

  return {
    data: padded,
    width: paddedW,
    height: paddedH,
    polarity: processed.polarity,
    inkRatio: processed.inkRatio,
  };
}

export function isInkRatioPlausible(inkRatio: number): boolean {
  return inkRatio >= MIN_OCR_INK_RATIO && inkRatio <= MAX_OCR_INK_RATIO;
}

// --- OCR Text Cleanup, Noise Filtering & Fuzzy Deduplication ---

const CJK_CHAR_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff66-\uff9f]/;
const CJK_SPACE_BETWEEN_RE =
  /([\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af、。！？「」『』（）]) +(?=[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af、。！？「」『』（）])/g;
const MEANINGFUL_CHAR_RE =
  /[A-Za-z0-9\u00c0-\u024f\u0400-\u04ff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
const GARBAGE_SYMBOL_RE = /[|\\/_=~^`<>§¤¦¨¬¯±µ¶·¸]/g;
const CLOCK_ONLY_RE = /^\d{1,2}:\d{2}(?::\d{2})?(?:\s*\/\s*\d{1,2}:\d{2}(?::\d{2})?)?$/;

export function cleanOcrText(raw: string, tesseractLang?: string): string {
  if (!raw) return '';

  const lines = raw
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/^[|\\/_=~^`\-–—·•]+\s*/, '')
        .replace(/\s*[|\\/_=~^`\-–—·•]+$/, '')
        .trim(),
    )
    .filter(Boolean);

  if (lines.length === 0) return '';

  let joined = lines.join(' ').replace(/\s+/g, ' ').trim();
  const isCjk =
    (tesseractLang ? CJK_TESSERACT_LANGS.has(tesseractLang) : false) ||
    CJK_CHAR_RE.test(joined);

  if (isCjk) {
    // Tesseract inserts spaces between adjacent CJK glyphs; collapse them cleanly.
    joined = joined.replace(CJK_SPACE_BETWEEN_RE, '$1');
  }

  joined = joined.trim();
  if (!joined) return '';

  if (CLOCK_ONLY_RE.test(joined)) {
    return '';
  }

  const nonSpace = joined.replace(/\s+/g, '');
  if (nonSpace.length < 2) {
    return '';
  }

  const meaningfulMatches = nonSpace.match(MEANINGFUL_CHAR_RE) ?? [];
  if (meaningfulMatches.length < 2) {
    return '';
  }

  const garbageMatches = nonSpace.match(GARBAGE_SYMBOL_RE) ?? [];
  if (garbageMatches.length / nonSpace.length > 0.35) {
    return '';
  }

  // Reject strings where more than 55% of characters are non-meaningful symbols/punctuation
  if (meaningfulMatches.length / nonSpace.length < 0.45) {
    return '';
  }

  return joined;
}

export function normalizeForFuzzyCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s.,!?;:'"()[\]{}、。！？「」『』（）・\-–—…~`]/g, '');
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

export function computeTextSimilarity(a: string, b: string): number {
  const na = normalizeForFuzzyCompare(a);
  const nb = normalizeForFuzzyCompare(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  const maxLen = Math.max(na.length, nb.length);
  const dist = levenshteinDistance(na, nb);
  return Math.max(0, 1 - dist / maxLen);
}

export interface OcrDeduplicatorOptions {
  similarityThreshold?: number;
  minConfidence?: number;
}

/**
 * Cleans OCR output, filters low-confidence background noise, and suppresses
 * minor 1-2 character frame-to-frame OCR jitter so DeepSeek is only called
 * when the burned-in subtitle genuinely changes.
 */
export class OcrTextDeduplicator {
  private lastNorm = '';
  private readonly similarityThreshold: number;
  private readonly minConfidence: number;

  constructor(options: OcrDeduplicatorOptions = {}) {
    this.similarityThreshold = options.similarityThreshold ?? 0.82;
    this.minConfidence = options.minConfidence ?? 32;
  }

  accept(
    rawText: string,
    tesseractLang?: string,
    confidence?: number,
  ): string | null {
    if (
      typeof confidence === 'number' &&
      Number.isFinite(confidence) &&
      confidence < this.minConfidence
    ) {
      return null;
    }

    const cleaned = cleanOcrText(rawText, tesseractLang);
    if (!cleaned) return null;

    const norm = normalizeForFuzzyCompare(cleaned);
    if (!norm) return null;

    if (this.lastNorm) {
      if (norm === this.lastNorm) {
        return null;
      }

      const similarity = computeTextSimilarity(norm, this.lastNorm);
      if (similarity >= this.similarityThreshold) {
        return null;
      }

      // Suppress partial fade-out tail/substring glitches of the current subtitle
      if (
        norm.length >= 3 &&
        this.lastNorm.length > norm.length &&
        this.lastNorm.includes(norm) &&
        norm.length / this.lastNorm.length >= 0.5
      ) {
        return null;
      }
    }

    this.lastNorm = norm;
    return cleaned;
  }

  reset(): void {
    this.lastNorm = '';
  }
}
