import { describe, expect, it } from 'vitest';
import { DEFAULT_CAPTURE_REGION } from '../src/lib/constants';
import {
  FRAME_DIFF_GRID_H,
  FRAME_DIFF_GRID_W,
  MIN_CAPTURE_REGION_HEIGHT,
  MIN_CAPTURE_REGION_WIDTH,
  TranslationCache,
  VisionCaptionDeduplicator,
  areSubtitlesEquivalent,
  clampCaptureRegion,
  computeFrameDifference,
  computeGrayscaleSignature,
  computeRegionOverlayRect,
  computeScaledDimensions,
  computeVideoCropRect,
  computeViewportCropRect,
  hasFrameChanged,
  normalizeSubtitleForCompare,
  rectsOverlap,
  shouldEmitStreamPreview,
} from '../src/lib/video-frame';

function makeSolidRgba(width: number, height: number, r: number, g: number, b: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = 255;
  }
  return out;
}

function paintRectRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let y = Math.max(0, ry); y < Math.min(height, ry + rh); y++) {
    for (let x = Math.max(0, rx); x < Math.min(width, rx + rw); x++) {
      const o = (y * width + x) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    }
  }
}

describe('capture region math & scaling', () => {
  it('defaults to x: 0.03..0.97, y: 0.35..0.99 covering both centered and bottom subtitles', () => {
    expect(DEFAULT_CAPTURE_REGION).toEqual({
      x: 0.03,
      y: 0.35,
      width: 0.94,
      height: 0.64,
    });
    expect(DEFAULT_CAPTURE_REGION.x + DEFAULT_CAPTURE_REGION.width).toBeCloseTo(0.97, 4);
    expect(DEFAULT_CAPTURE_REGION.y + DEFAULT_CAPTURE_REGION.height).toBeCloseTo(0.99, 4);
  });

  it('clamps out-of-bounds and too-small capture regions safely', () => {
    const tiny = clampCaptureRegion({ x: -0.5, y: 2, width: 0.01, height: 0.01 });
    expect(tiny.width).toBe(MIN_CAPTURE_REGION_WIDTH);
    expect(tiny.height).toBe(MIN_CAPTURE_REGION_HEIGHT);
    expect(tiny.x).toBe(0);
    expect(tiny.y).toBeCloseTo(1 - MIN_CAPTURE_REGION_HEIGHT, 4);

    const oversized = clampCaptureRegion({ x: 0.8, y: 0.8, width: 0.5, height: 0.5 });
    expect(oversized.x).toBeCloseTo(0.5, 4);
    expect(oversized.y).toBeCloseTo(0.5, 4);
  });

  it('computes accurate pixel crop rectangles for video canvas and viewport captureVisibleTab', () => {
    const crop = computeVideoCropRect(1920, 1080, DEFAULT_CAPTURE_REGION);
    expect(crop).toEqual({ sx: 58, sy: 378, sw: 1805, sh: 691 });

    const overlay = computeRegionOverlayRect(
      { left: 100, top: 50, right: 900, bottom: 500, width: 800, height: 450 },
      DEFAULT_CAPTURE_REGION,
    );
    expect(overlay.left).toBeCloseTo(124, 1);
    expect(overlay.top).toBeCloseTo(207.5, 1);
    expect(overlay.width).toBeCloseTo(752, 1);
    expect(overlay.height).toBeCloseTo(288, 1);

    const viewportCrop = computeViewportCropRect(
      { left: 100, top: 50, right: 900, bottom: 500, width: 800, height: 450 },
      DEFAULT_CAPTURE_REGION,
      2,
      1280,
      720,
    );
    expect(viewportCrop).toEqual({ sx: 248, sy: 415, sw: 1504, sh: 576 });
  });

  it('scales large frames down to maxWidth and maxHeight without upscaling small frames', () => {
    expect(computeScaledDimensions(1805, 691, 1024, 1024)).toEqual({ width: 1024, height: 392 });
    expect(computeScaledDimensions(1805, 691)).toEqual({ width: 768, height: 294 });
    expect(computeScaledDimensions(800, 1000, 768, 480)).toEqual({ width: 384, height: 480 });
    expect(computeScaledDimensions(640, 320, 768, 480)).toEqual({ width: 640, height: 320 });
  });

  it('detects bounding-box overlap for overlay hiding optimization', () => {
    expect(
      rectsOverlap(
        { left: 100, top: 400, right: 500, bottom: 460 },
        { left: 50, top: 200, right: 600, bottom: 420 },
      ),
    ).toBe(true);
    expect(
      rectsOverlap(
        { left: 100, top: 10, right: 500, bottom: 80 },
        { left: 50, top: 200, right: 600, bottom: 420 },
      ),
    ).toBe(false);
  });
});

describe('64x32 grayscale frame-diff change detection', () => {
  it('skips identical frames and minor video compression noise', () => {
    const frameA = makeSolidRgba(320, 180, 40, 45, 50);
    const frameB = makeSolidRgba(320, 180, 43, 47, 52);

    const sigA = computeGrayscaleSignature(frameA, 320, 180);
    const sigB = computeGrayscaleSignature(frameB, 320, 180);

    expect(sigA.length).toBe(FRAME_DIFF_GRID_W * FRAME_DIFF_GRID_H);
    expect(hasFrameChanged(null, sigA)).toBe(true);
    expect(hasFrameChanged(sigA, sigA)).toBe(false);
    expect(hasFrameChanged(sigA, sigB)).toBe(false);
  });

  it('detects bottom or centered burned-in subtitle text appearing inside the large default region', () => {
    const emptyScene = makeSolidRgba(320, 180, 35, 38, 42);
    const bottomSubtitle = new Uint8ClampedArray(emptyScene);
    // Simulate a bright subtitle band at the bottom (~10% height, 70% width)
    paintRectRgba(bottomSubtitle, 320, 180, 48, 152, 224, 18, 250, 250, 250);

    const sigEmpty = computeGrayscaleSignature(emptyScene, 320, 180);
    const sigBottom = computeGrayscaleSignature(bottomSubtitle, 320, 180);

    const diff = computeFrameDifference(sigEmpty, sigBottom);
    expect(diff.changedCellRatio).toBeGreaterThan(0.05);
    expect(hasFrameChanged(sigEmpty, sigBottom)).toBe(true);

    const centeredSubtitle = new Uint8ClampedArray(emptyScene);
    paintRectRgba(centeredSubtitle, 320, 180, 40, 16, 240, 18, 250, 250, 250);
    const sigCenter = computeGrayscaleSignature(centeredSubtitle, 320, 180);
    expect(hasFrameChanged(sigEmpty, sigCenter)).toBe(true);
  });
});

describe('VisionCaptionDeduplicator', () => {
  it('suppresses identical and punctuation-only duplicate subtitles while accepting new subtitles', () => {
    const dedup = new VisionCaptionDeduplicator(3);
    expect(normalizeSubtitleForCompare('胸と膝でお腹を挟むイメージ。')).toBe(
      normalizeSubtitleForCompare('胸と膝でお腹を挟むイメージ'),
    );

    expect(dedup.accept('胸と膝でお腹を挟むイメージ')).toBe('胸と膝でお腹を挟むイメージ');
    expect(dedup.accept('胸と膝でお腹を挟むイメージ。')).toBeNull();

    // Brief empty frames do not cause immediate flicker re-renders
    dedup.recordEmpty();
    dedup.recordEmpty();
    expect(dedup.accept('胸と膝でお腹を挟むイメージ')).toBeNull();

    // Different subtitle renders immediately
    expect(dedup.accept('なかなか通えない状況の方、いらっしゃると思います')).toBe(
      'なかなか通えない状況の方、いらっしゃると思います',
    );

    // After sustained empty frames (3+), a returning subtitle is accepted again
    dedup.recordEmpty();
    dedup.recordEmpty();
    dedup.recordEmpty();
    expect(dedup.accept('なかなか通えない状況の方、いらっしゃると思います')).toBe(
      'なかなか通えない状況の方、いらっしゃると思います',
    );
  });

  it('holds matching stream prefixes to prevent flicker and emits immediately on new text', () => {
    expect(shouldEmitStreamPreview('请', '')).toBe(true);
    expect(shouldEmitStreamPreview('请按', '请按照适合自己的速度来练习')).toBe(false);
    expect(shouldEmitStreamPreview('请按照适合自己的速度来练习', '请按照适合自己的速度来练习')).toBe(
      false,
    );
    expect(shouldEmitStreamPreview('想', '请按照适合自己的速度来练习')).toBe(true);
    expect(shouldEmitStreamPreview('请深', '请按照适合自己的速度来练习')).toBe(true);
  });

  it('matches equivalent source subtitles across punctuation/width/minor OCR jitter without conflating short lines', () => {
    const src = '出来れば、つま先立てずに ベタ足の状態でもできるように!!';
    expect(
      areSubtitlesEquivalent(src, '出来れば つま先立てずに　ベタ足の状態でもできるように！！'),
    ).toBe(true);
    // 1-char OCR glitch on a 25-char Japanese subtitle
    expect(
      areSubtitlesEquivalent(src, '出来れは、つま先立てずに ベタ足の状態でもできるように!!'),
    ).toBe(true);

    // Distinct short subtitles stay distinct
    expect(areSubtitlesEquivalent('右足を前に出して', '左足を前に出して')).toBe(false);
    expect(areSubtitlesEquivalent('ステップ1', 'ステップ2')).toBe(false);

    const dedup = new VisionCaptionDeduplicator(3);
    expect(dedup.accept(src)).toBe(src);
    expect(dedup.getCurrentText()).toBe(src);
    expect(
      dedup.isSameAsCurrent('出来れは、つま先立てずに ベタ足の状態でもできるように！！'),
    ).toBe(true);
    expect(dedup.accept('出来れは、つま先立てずに ベタ足の状態でもできるように！！')).toBeNull();

    // touchActive prevents empty streak from clearing active subtitle on SAME responses
    dedup.recordEmpty();
    dedup.recordEmpty();
    dedup.touchActive();
    dedup.recordEmpty();
    expect(dedup.getCurrentText()).toBe(src);
  });

  it('reuses cached translations for identical or OCR-jittered source text with LRU eviction', () => {
    const cache = new TranslationCache<string>(2);
    const src1 = '出来れば、つま先立てずに ベタ足の状態でもできるように!!';
    const tr1 = '尽量不踮脚尖，在全脚掌着地的状态下也能做到！！';
    cache.set(src1, tr1);

    // Exact & punctuation/width normalized hit
    expect(cache.get('出来れば つま先立てずに ベタ足の状態でもできるように！！')).toBe(tr1);
    // Minor OCR-jitter hit on long subtitle
    expect(cache.get('出来れは、つま先立てずに ベタ足の状態でもできるように!!')).toBe(tr1);

    // LRU eviction preserves recently accessed src1 over older src2
    cache.set('次のステップに行きましょう', '我们进入下一步吧');
    expect(cache.get(src1)).toBe(tr1);
    cache.set('最後にリズムを合わせます', '最后来配合节奏');
    expect(cache.size).toBe(2);
    expect(cache.get(src1)).toBe(tr1);
    expect(cache.get('次のステップに行きましょう')).toBeUndefined();

    cache.clear();
    expect(cache.size).toBe(0);
  });
});
