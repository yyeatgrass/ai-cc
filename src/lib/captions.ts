import type { CaptionMode, CaptionPayload, CaptionSource } from '../types/protocol';
import type { DeepSeekProcessResult } from './deepseek';

const NOISE_PATTERNS: readonly RegExp[] = [
  /^\[(?:blank_audio|silence|music|applause|laughter|inaudible|no speech|noise)\]$/i,
  /^\((?:music|silence|applause|laughter|sighs?|inaudible|blank audio)\)$/i,
  /^♪+$/,
  /^[.\s,!?…\-–—]+$/,
];

/**
 * Normalizes raw Whisper output and rejects common silence/hallucination artifacts.
 * Returns empty string if the utterance should be skipped.
 */
export function normalizeWhisperTranscript(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';

  for (const pattern of NOISE_PATTERNS) {
    if (pattern.test(collapsed)) {
      return '';
    }
  }

  return collapsed;
}

/**
 * Formats a processed transcript into a display-ready CaptionPayload for the chosen mode.
 */
export function formatCaptionPayload(params: {
  id: number;
  timestamp: number;
  mode: CaptionMode;
  source?: CaptionSource;
  rawText: string;
  processed: DeepSeekProcessResult;
}): CaptionPayload {
  const { id, timestamp, mode, source, rawText, processed } = params;
  const cleaned = processed.cleanedOriginal.trim() || rawText.trim();
  const translated = processed.translated.trim();

  if (processed.isFallback) {
    return {
      id,
      timestamp,
      mode,
      ...(source ? { source } : {}),
      primaryText: rawText.trim(),
      rawText: rawText.trim(),
      note: processed.note,
      isFallback: true,
    };
  }

  if (mode === 'cleanup_only') {
    return {
      id,
      timestamp,
      mode,
      ...(source ? { source } : {}),
      primaryText: cleaned,
      rawText: rawText.trim(),
      isFallback: false,
    };
  }

  if (mode === 'translated_only') {
    return {
      id,
      timestamp,
      mode,
      ...(source ? { source } : {}),
      primaryText: translated || cleaned,
      rawText: rawText.trim(),
      isFallback: false,
    };
  }

  // Bilingual mode: translated line prominent on primary line (or cleaned if identical/empty),
  // cleaned original shown cleanly as secondary line.
  const hasDistinctTranslation =
    translated.length > 0 && translated.toLowerCase() !== cleaned.toLowerCase();

  return {
    id,
    timestamp,
    mode,
    ...(source ? { source } : {}),
    primaryText: hasDistinctTranslation ? translated : cleaned,
    secondaryText: hasDistinctTranslation ? cleaned : undefined,
    rawText: rawText.trim(),
    isFallback: false,
  };
}

/**
 * Tracks caption sequence IDs, rolling continuity context for DeepSeek,
 * and suppresses consecutive duplicate Whisper transcripts.
 */
export class CaptionStateManager {
  private nextId = 1;
  private lastRawNormalized = '';
  private recentCleaned: string[] = [];
  private latest: CaptionPayload | null = null;
  private readonly maxContextItems: number;

  constructor(maxContextItems = 3) {
    this.maxContextItems = maxContextItems;
  }

  /**
   * Validates and deduplicates a raw Whisper transcript before sending to DeepSeek.
   * Returns normalized text or null if the utterance is noise or a back-to-back duplicate.
   */
  acceptRawTranscript(raw: string): string | null {
    const normalized = normalizeWhisperTranscript(raw);
    if (!normalized) return null;

    const dedupeKey = normalized.toLowerCase();
    if (dedupeKey === this.lastRawNormalized) {
      return null;
    }

    this.lastRawNormalized = dedupeKey;
    return normalized;
  }

  /**
   * Returns recent cleaned lines to provide continuity to DeepSeek.
   */
  getRecentContext(): string[] {
    return [...this.recentCleaned];
  }

  /**
   * Commits a processed transcript into the latest CaptionPayload and updates rolling context.
   */
  commit(
    rawText: string,
    mode: CaptionMode,
    processed: DeepSeekProcessResult,
    timestamp = Date.now(),
    source?: CaptionSource,
  ): CaptionPayload {
    const payload = formatCaptionPayload({
      id: this.nextId++,
      timestamp,
      mode,
      source,
      rawText,
      processed,
    });

    const contextLine = processed.cleanedOriginal.trim() || rawText.trim();
    if (contextLine) {
      this.recentCleaned.push(contextLine);
      if (this.recentCleaned.length > this.maxContextItems) {
        this.recentCleaned.shift();
      }
    }

    this.latest = payload;
    return payload;
  }

  getLatest(): CaptionPayload | null {
    return this.latest;
  }

  reset(): void {
    this.lastRawNormalized = '';
    this.recentCleaned = [];
    this.latest = null;
  }
}
