import { WHISPER_SAMPLE_RATE } from './constants';

export interface AudioChunkerOptions {
  /** Target output sample rate in Hz (default: 16000 for Whisper). */
  targetSampleRate?: number;
  /** Maximum chunk length in milliseconds before emitting (default: 3500ms). */
  windowMs?: number;
  /** Minimum active speech duration before trailing silence triggers an early flush (default: 1200ms). */
  minSpeechMs?: number;
  /** Trailing silence duration required to flush early (default: 650ms). */
  silenceFlushMs?: number;
  /** RMS amplitude threshold above which audio is considered speech (default: 0.012). */
  rmsThreshold?: number;
  /** Frame size in milliseconds used for per-frame RMS VAD (default: 100ms). */
  vadFrameMs?: number;
}

export interface EmittedAudioChunk {
  samples: Float32Array;
  rms: number;
  durationMs: number;
}

/**
 * Computes Root Mean Square (RMS) energy of a PCM Float32 buffer.
 */
export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSquares += v * v;
  }
  return Math.sqrt(sumSquares / samples.length);
}

/**
 * Checks whether a PCM buffer contains enough energy to be treated as non-silent speech.
 */
export function hasSpeechEnergy(samples: Float32Array, rmsThreshold = 0.012): boolean {
  return computeRms(samples) >= rmsThreshold;
}

/**
 * Linearly resamples mono Float32 PCM audio from `inputSampleRate` to `targetSampleRate`.
 * Applies a simple box-filter anti-aliasing average when downsampling by an integer-like ratio.
 */
export function resamplePcm(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = WHISPER_SAMPLE_RATE,
): Float32Array {
  if (input.length === 0) {
    return new Float32Array(0);
  }
  if (inputSampleRate <= 0 || targetSampleRate <= 0) {
    throw new Error('Sample rates must be positive numbers.');
  }
  if (inputSampleRate === targetSampleRate) {
    return new Float32Array(input);
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  if (ratio > 1) {
    // Downsampling: average samples inside each destination bin to reduce aliasing.
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) {
        sum += input[j];
      }
      output[i] = sum / (end - start);
    }
  } else {
    // Upsampling: linear interpolation.
    for (let i = 0; i < outputLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[Math.min(idx, input.length - 1)];
      const s1 = input[Math.min(idx + 1, input.length - 1)];
      output[i] = s0 + (s1 - s0) * frac;
    }
  }

  return output;
}

/**
 * Accumulates incoming PCM audio, resamples to 16 kHz mono, runs frame-level RMS VAD,
 * and emits short speech windows (3-4s) while discarding purely silent stretches.
 */
export class AudioChunker {
  private readonly targetSampleRate: number;
  private readonly maxWindowSamples: number;
  private readonly minSpeechSamples: number;
  private readonly silenceFlushSamples: number;
  private readonly vadFrameSamples: number;
  private readonly rmsThreshold: number;

  private chunks: Float32Array[] = [];
  private bufferedSamples = 0;
  private speechSamples = 0;
  private trailingSilenceSamples = 0;

  constructor(options: AudioChunkerOptions = {}) {
    this.targetSampleRate = options.targetSampleRate ?? WHISPER_SAMPLE_RATE;
    const windowMs = options.windowMs ?? 3500;
    const minSpeechMs = options.minSpeechMs ?? 1200;
    const silenceFlushMs = options.silenceFlushMs ?? 650;
    const vadFrameMs = options.vadFrameMs ?? 100;

    this.rmsThreshold = options.rmsThreshold ?? 0.012;
    this.maxWindowSamples = Math.round((windowMs / 1000) * this.targetSampleRate);
    this.minSpeechSamples = Math.round((minSpeechMs / 1000) * this.targetSampleRate);
    this.silenceFlushSamples = Math.round((silenceFlushMs / 1000) * this.targetSampleRate);
    this.vadFrameSamples = Math.max(1, Math.round((vadFrameMs / 1000) * this.targetSampleRate));
  }

  /**
   * Feeds raw mono PCM samples at `inputSampleRate` and returns zero or more speech chunks ready for Whisper.
   */
  push(samples: Float32Array, inputSampleRate: number): EmittedAudioChunk[] {
    if (samples.length === 0) return [];
    const resampled = resamplePcm(samples, inputSampleRate, this.targetSampleRate);
    const emitted: EmittedAudioChunk[] = [];

    let offset = 0;
    while (offset < resampled.length) {
      const end = Math.min(resampled.length, offset + this.vadFrameSamples);
      const frame = resampled.subarray(offset, end);
      offset = end;

      const frameRms = computeRms(frame);
      const isSpeech = frameRms >= this.rmsThreshold;

      // Skip leading silence so we don't fill the buffer before speech starts.
      if (this.bufferedSamples === 0 && !isSpeech) {
        continue;
      }

      this.chunks.push(new Float32Array(frame));
      this.bufferedSamples += frame.length;

      if (isSpeech) {
        this.speechSamples += frame.length;
        this.trailingSilenceSamples = 0;
      } else {
        this.trailingSilenceSamples += frame.length;
      }

      const hitMaxWindow = this.bufferedSamples >= this.maxWindowSamples;
      const hitSilenceFlush =
        this.speechSamples >= this.minSpeechSamples &&
        this.trailingSilenceSamples >= this.silenceFlushSamples;

      if (hitMaxWindow || hitSilenceFlush) {
        const chunk = this.drainIfVoiced();
        if (chunk) {
          emitted.push(chunk);
        }
      }
    }

    return emitted;
  }

  /**
   * Flushes any remaining buffered speech (for example when stopping capture).
   */
  flush(): EmittedAudioChunk | null {
    return this.drainIfVoiced(true);
  }

  /**
   * Clears all buffered audio without emitting.
   */
  reset(): void {
    this.chunks = [];
    this.bufferedSamples = 0;
    this.speechSamples = 0;
    this.trailingSilenceSamples = 0;
  }

  private drainIfVoiced(forceAllowShort = false): EmittedAudioChunk | null {
    if (this.bufferedSamples === 0) {
      return null;
    }

    const merged = new Float32Array(this.bufferedSamples);
    let pos = 0;
    for (const part of this.chunks) {
      merged.set(part, pos);
      pos += part.length;
    }

    const hadEnoughSpeech = forceAllowShort
      ? this.speechSamples > 0
      : this.speechSamples >= Math.min(this.vadFrameSamples * 2, this.minSpeechSamples);

    this.reset();

    if (!hadEnoughSpeech) {
      return null;
    }

    const overallRms = computeRms(merged);
    if (overallRms < this.rmsThreshold * 0.5) {
      return null;
    }

    return {
      samples: merged,
      rms: overallRms,
      durationMs: Math.round((merged.length / this.targetSampleRate) * 1000),
    };
  }
}
