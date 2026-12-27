import { describe, expect, it } from 'vitest';
import { AudioChunker, computeRms, hasSpeechEnergy, resamplePcm } from '../src/lib/audio';

function makeSineWave(sampleRate: number, durationSec: number, freqHz = 440, amplitude = 0.25): Float32Array {
  const length = Math.round(sampleRate * durationSec);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeSilence(sampleRate: number, durationSec: number): Float32Array {
  return new Float32Array(Math.round(sampleRate * durationSec));
}

describe('audio utilities', () => {
  it('computes RMS energy accurately', () => {
    expect(computeRms(new Float32Array(0))).toBe(0);
    expect(computeRms(makeSilence(16000, 0.5))).toBe(0);

    const dc = new Float32Array(1000).fill(0.5);
    expect(computeRms(dc)).toBeCloseTo(0.5, 5);

    const sine = makeSineWave(16000, 1, 440, 0.4);
    expect(computeRms(sine)).toBeCloseTo(0.4 / Math.SQRT2, 2);
  });

  it('detects speech energy against RMS threshold', () => {
    expect(hasSpeechEnergy(makeSilence(16000, 0.2), 0.012)).toBe(false);
    expect(hasSpeechEnergy(makeSineWave(16000, 0.2, 440, 0.005), 0.012)).toBe(false);
    expect(hasSpeechEnergy(makeSineWave(16000, 0.2, 440, 0.1), 0.012)).toBe(true);
  });

  it('resamples PCM from 48 kHz and 44.1 kHz down to 16 kHz', () => {
    const input48k = makeSineWave(48000, 1.0, 300, 0.3);
    const out16k = resamplePcm(input48k, 48000, 16000);
    expect(out16k.length).toBe(16000);
    expect(computeRms(out16k)).toBeGreaterThan(0.15);

    const input44k = makeSineWave(44100, 0.5, 300, 0.3);
    const outFrom44k = resamplePcm(input44k, 44100, 16000);
    expect(outFrom44k.length).toBe(8000);

    const same = resamplePcm(out16k, 16000, 16000);
    expect(same.length).toBe(16000);
    expect(same).not.toBe(out16k);
  });

  it('throws on non-positive sample rates', () => {
    expect(() => resamplePcm(new Float32Array([0.1, 0.2]), 0, 16000)).toThrow();
    expect(() => resamplePcm(new Float32Array([0.1, 0.2]), 16000, -1)).toThrow();
  });
});

describe('AudioChunker', () => {
  it('discards purely silent audio without emitting chunks', () => {
    const chunker = new AudioChunker({ windowMs: 3000, rmsThreshold: 0.012 });
    const silent = makeSilence(48000, 6.0);
    const emitted = chunker.push(silent, 48000);
    expect(emitted).toHaveLength(0);
    expect(chunker.flush()).toBeNull();
  });

  it('emits a 16 kHz chunk once continuous speech reaches the window duration', () => {
    const chunker = new AudioChunker({
      targetSampleRate: 16000,
      windowMs: 3500,
      rmsThreshold: 0.012,
    });

    // Feed 2 seconds of silence followed by 4 seconds of speech at 48 kHz
    expect(chunker.push(makeSilence(48000, 2.0), 48000)).toHaveLength(0);

    const emitted = chunker.push(makeSineWave(48000, 4.0, 350, 0.2), 48000);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].samples.length).toBe(Math.round(3.5 * 16000));
    expect(emitted[0].durationMs).toBe(3500);
    expect(emitted[0].rms).toBeGreaterThan(0.05);

    // Remaining 0.5s of speech can be flushed manually
    const tail = chunker.flush();
    expect(tail).not.toBeNull();
    expect(tail?.durationMs).toBe(500);
  });

  it('flushes early when trailing silence follows enough active speech', () => {
    const chunker = new AudioChunker({
      targetSampleRate: 16000,
      windowMs: 4000,
      minSpeechMs: 1200,
      silenceFlushMs: 600,
      rmsThreshold: 0.012,
    });

    const speech = makeSineWave(16000, 1.5, 440, 0.25);
    const silence = makeSilence(16000, 0.8);

    expect(chunker.push(speech, 16000)).toHaveLength(0);
    const emitted = chunker.push(silence, 16000);
    expect(emitted).toHaveLength(1);
    // 1.5s speech + 0.6s silence trigger = 2.1s emitted (remaining 0.2s leading silence skipped)
    expect(emitted[0].durationMs).toBe(2100);
  });

  it('ignores tiny click bursts with insufficient speech energy', () => {
    const chunker = new AudioChunker({
      targetSampleRate: 16000,
      windowMs: 2000,
      rmsThreshold: 0.02,
      vadFrameMs: 100,
    });

    const tinyClick = makeSineWave(16000, 0.05, 500, 0.04);
    const longSilence = makeSilence(16000, 2.5);
    const combined = new Float32Array(tinyClick.length + longSilence.length);
    combined.set(tinyClick, 0);
    combined.set(longSilence, tinyClick.length);

    expect(chunker.push(combined, 16000)).toHaveLength(0);
  });
});
