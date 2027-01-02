import { describe, expect, it } from 'vitest';
import { DEFAULT_OCR_REGION } from '../src/lib/constants';
import {
  MIN_OCR_REGION_HEIGHT,
  MIN_OCR_REGION_WIDTH,
  OcrTextDeduplicator,
  clampOcrRegion,
  cleanOcrText,
  computeFrameDifference,
  computeGrayscaleSignature,
  computeOcrScaleFactor,
  computeRegionOverlayRect,
  computeTextSimilarity,
  computeVideoCropRect,
  computeViewportCropRect,
  formatOcrActiveMessage,
  formatOcrLoadingMessage,
  getOcrAutoLanguageHint,
  hasFrameChanged,
  isInkRatioPlausible,
  levenshteinDistance,
  mapSourceLanguageToTesseract,
  prepareOcrImageRgba,
  preprocessSubtitleRgba,
} from '../src/lib/video-ocr';

function createSolidRgba(width: number, height: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

function fillRectRgba(
  buf: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let y = y0; y < y0 + rh; y++) {
    for (let x = x0; x < x0 + rw; x++) {
      const idx = (y * width + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = 255;
    }
  }
}

describe('Tesseract language mapping & status formatters', () => {
  it('maps supported source languages to Tesseract language codes', () => {
    expect(mapSourceLanguageToTesseract('en')).toEqual({
      tesseractLang: 'eng',
      displayName: 'English',
      isAutoFallback: false,
    });
    expect(mapSourceLanguageToTesseract('ja')).toEqual({
      tesseractLang: 'jpn',
      displayName: 'Japanese',
      isAutoFallback: false,
    });
    expect(mapSourceLanguageToTesseract('zh')).toEqual({
      tesseractLang: 'chi_sim',
      displayName: 'Chinese',
      isAutoFallback: false,
    });
    expect(mapSourceLanguageToTesseract('ko').tesseractLang).toBe('kor');
    expect(mapSourceLanguageToTesseract('es').tesseractLang).toBe('spa');
    expect(mapSourceLanguageToTesseract('fr').tesseractLang).toBe('fra');
    expect(mapSourceLanguageToTesseract('de').tesseractLang).toBe('deu');
    expect(mapSourceLanguageToTesseract('pt').tesseractLang).toBe('por');
    expect(mapSourceLanguageToTesseract('ru').tesseractLang).toBe('rus');
    expect(mapSourceLanguageToTesseract('ja-JP').tesseractLang).toBe('jpn');
  });

  it('defaults auto/unknown languages to eng and exposes a user hint', () => {
    expect(mapSourceLanguageToTesseract('auto')).toEqual({
      tesseractLang: 'eng',
      displayName: 'English',
      isAutoFallback: true,
    });
    expect(getOcrAutoLanguageHint('auto')).toContain('Source Language');
    expect(getOcrAutoLanguageHint('ja')).toBeUndefined();
  });

  it('formats OCR loading and active status messages', () => {
    expect(formatOcrLoadingMessage('ja', 45)).toBe('Loading OCR (Japanese)… 45%');
    expect(formatOcrLoadingMessage('ja')).toBe('Loading OCR (Japanese)…');
    expect(formatOcrActiveMessage('ja')).toBe('Reading Video Text (OCR — Japanese)');
    expect(formatOcrActiveMessage('auto')).toBe('Reading Video Text (OCR — English)');
  });
});

describe('normalized OCR region math', () => {
  it('clamps out-of-range and undersized region values safely', () => {
    expect(clampOcrRegion(undefined)).toEqual(DEFAULT_OCR_REGION);
    expect(clampOcrRegion({ x: -0.5, y: 2, width: 0.01, height: 0.01 })).toEqual({
      x: 0,
      y: 1 - MIN_OCR_REGION_HEIGHT,
      width: MIN_OCR_REGION_WIDTH,
      height: MIN_OCR_REGION_HEIGHT,
    });
    expect(clampOcrRegion({ x: 0.8, y: 0.8, width: 0.5, height: 0.5 })).toEqual({
      x: 0.5,
      y: 0.5,
      width: 0.5,
      height: 0.5,
    });
  });

  it('maps normalized region to video pixel crop rect', () => {
    const crop = computeVideoCropRect(1920, 1080, {
      x: 0.1,
      y: 0.35,
      width: 0.8,
      height: 0.2,
    });
    expect(crop).toEqual({ sx: 192, sy: 378, sw: 1536, sh: 216 });
  });

  it('maps normalized region to viewport capture rect respecting devicePixelRatio and clipping', () => {
    const videoRect = { left: 100, top: 50, right: 900, bottom: 500, width: 800, height: 450 };
    const region = { x: 0.1, y: 0.4, width: 0.8, height: 0.2 };

    expect(computeRegionOverlayRect(videoRect, region)).toEqual({
      left: 180,
      top: 230,
      width: 640,
      height: 90,
    });

    expect(computeViewportCropRect(videoRect, region, 2, 1280, 720)).toEqual({
      sx: 360,
      sy: 460,
      sw: 1280,
      sh: 180,
    });

    // Completely off-screen video returns null
    const offscreen = { left: -1000, top: -500, right: -200, bottom: -50, width: 800, height: 450 };
    expect(computeViewportCropRect(offscreen, region, 1, 1280, 720)).toBeNull();
  });
});

describe('frame signature & change detection', () => {
  it('treats identical or subtly noisy frames as unchanged and subtitle updates as changed', () => {
    const base = createSolidRgba(160, 60, 35, 35, 35);
    const sigBase = computeGrayscaleSignature(base, 160, 60);

    // First frame always counts as changed
    expect(hasFrameChanged(null, sigBase)).toBe(true);
    expect(hasFrameChanged(sigBase, sigBase)).toBe(false);

    // Tiny compression jitter (+3 luminance) should not trigger OCR
    const jitter = createSolidRgba(160, 60, 38, 38, 38);
    const sigJitter = computeGrayscaleSignature(jitter, 160, 60);
    expect(hasFrameChanged(sigBase, sigJitter)).toBe(false);

    // White subtitle band appearing inside region triggers change detection
    const withSub = createSolidRgba(160, 60, 35, 35, 35);
    fillRectRgba(withSub, 160, 20, 22, 120, 14, 248, 248, 248);
    const sigWithSub = computeGrayscaleSignature(withSub, 160, 60);

    const diff = computeFrameDifference(sigBase, sigWithSub);
    expect(diff.changedCellRatio).toBeGreaterThan(0.1);
    expect(hasFrameChanged(sigBase, sigWithSub)).toBe(true);
  });
});

describe('subtitle preprocessing', () => {
  it('converts bright white and yellow subtitles on dark video into black-on-white', () => {
    const img = createSolidRgba(120, 40, 40, 45, 50);
    // White text stroke
    fillRectRgba(img, 120, 10, 12, 40, 12, 245, 245, 245);
    // Yellow text stroke
    fillRectRgba(img, 120, 60, 12, 40, 12, 245, 235, 70);

    const result = preprocessSubtitleRgba(img, 120, 40);
    expect(result.polarity).toBe('bright_on_dark');
    expect(isInkRatioPlausible(result.inkRatio)).toBe(true);

    // Background pixel (0,0) becomes pure white (255)
    expect(result.data[0]).toBe(255);
    // White subtitle pixel (15, 16) becomes crisp black (0)
    const whiteIdx = (16 * 120 + 15) * 4;
    expect(result.data[whiteIdx]).toBe(0);
    // Yellow subtitle pixel (70, 16) becomes crisp black (0)
    const yellowIdx = (16 * 120 + 70) * 4;
    expect(result.data[yellowIdx]).toBe(0);
  });

  it('detects dark text on light slide background and preserves polarity', () => {
    const slide = createSolidRgba(120, 40, 242, 242, 242);
    fillRectRgba(slide, 120, 16, 12, 80, 12, 20, 20, 20);

    const result = preprocessSubtitleRgba(slide, 120, 40);
    expect(result.polarity).toBe('dark_on_light');
    expect(isInkRatioPlausible(result.inkRatio)).toBe(true);

    expect(result.data[0]).toBe(255);
    const textIdx = (16 * 120 + 25) * 4;
    expect(result.data[textIdx]).toBe(0);
  });

  it('upscales and adds white border padding in prepareOcrImageRgba', () => {
    const small = createSolidRgba(100, 40, 30, 30, 30);
    fillRectRgba(small, 100, 15, 12, 70, 12, 250, 250, 250);

    expect(computeOcrScaleFactor(100, 40)).toBe(2);
    const prepared = prepareOcrImageRgba(small, 100, 40, { padding: 10 });
    expect(prepared.width).toBe(220);
    expect(prepared.height).toBe(100);
    // Border padding is pure white
    expect(prepared.data[0]).toBe(255);
  });
});

describe('OCR text cleanup, similarity, and fuzzy deduplication', () => {
  it('collapses spurious CJK spaces and strips border noise while rejecting garbage', () => {
    expect(
      cleanOcrText('なか なか 通えない 状況 の 方、 いらっしゃる と 思います', 'jpn'),
    ).toBe('なかなか通えない状況の方、いらっしゃると思います');

    expect(cleanOcrText('|  Welcome back to the lesson!  _', 'eng')).toBe(
      'Welcome back to the lesson!',
    );

    expect(cleanOcrText('1:13', 'eng')).toBe('');
    expect(cleanOcrText('02:45 / 12:00', 'eng')).toBe('');
    expect(cleanOcrText('||| === ~~~', 'eng')).toBe('');
    expect(cleanOcrText('a', 'eng')).toBe('');
  });

  it('computes accurate Levenshtein distance and normalized similarity', () => {
    expect(levenshteinDistance('kitten', 'sitting')).toBe(3);
    expect(
      computeTextSimilarity(
        'なかなか通えない状況の方、いらっしゃると思います',
        'なかなか通えない状況の方、いらっしゃると時います',
      ),
    ).toBeGreaterThan(0.9);
  });

  it('suppresses minor 1-2 character OCR jitter and low-confidence noise while emitting new captions', () => {
    const dedup = new OcrTextDeduplicator();

    // Low-confidence background artifact rejected
    expect(dedup.accept('random bg noise', 'eng', 18)).toBeNull();

    // First real Japanese subtitle accepted
    expect(
      dedup.accept('なか なか 通えない 状況の方、いらっしゃると思います', 'jpn', 82),
    ).toBe('なかなか通えない状況の方、いらっしゃると思います');

    // Minor 1-character jitter on next frame suppressed
    expect(
      dedup.accept('なかなか通えない状況の方、いらっしゃると時います', 'jpn', 78),
    ).toBeNull();

    // Partial fade-out substring suppressed
    expect(dedup.accept('状況の方、いらっしゃると思います', 'jpn', 75)).toBeNull();

    // Distinct next subtitle line accepted
    expect(
      dedup.accept('そんな方のためにオンラインレッスンを用意しました', 'jpn', 84),
    ).toBe('そんな方のためにオンラインレッスンを用意しました');

    dedup.reset();
    expect(
      dedup.accept('そんな方のためにオンラインレッスンを用意しました', 'jpn', 84),
    ).toBe('そんな方のためにオンラインレッスンを用意しました');
  });
});
