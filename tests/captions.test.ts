import { describe, expect, it } from 'vitest';
import {
  CaptionStateManager,
  formatCaptionPayload,
  normalizeWhisperTranscript,
} from '../src/lib/captions';

describe('normalizeWhisperTranscript', () => {
  it('filters silence tags, music markers, and punctuation-only hallucinations', () => {
    expect(normalizeWhisperTranscript('   ')).toBe('');
    expect(normalizeWhisperTranscript('[BLANK_AUDIO]')).toBe('');
    expect(normalizeWhisperTranscript('[Silence]')).toBe('');
    expect(normalizeWhisperTranscript('(music)')).toBe('');
    expect(normalizeWhisperTranscript('♪♪')).toBe('');
    expect(normalizeWhisperTranscript('...')).toBe('');
  });

  it('collapses internal whitespace while keeping real speech', () => {
    expect(normalizeWhisperTranscript('  Hello   world \n today  ')).toBe('Hello world today');
  });
});

describe('formatCaptionPayload', () => {
  it('formats bilingual mode with translated primary and cleaned secondary lines', () => {
    const payload = formatCaptionPayload({
      id: 1,
      timestamp: 1000,
      mode: 'bilingual',
      rawText: 'hello everyone',
      processed: {
        cleanedOriginal: 'Hello, everyone!',
        translated: '大家好！',
        isFallback: false,
      },
    });

    expect(payload.primaryText).toBe('大家好！');
    expect(payload.secondaryText).toBe('Hello, everyone!');
    expect(payload.isFallback).toBe(false);
    expect(payload.note).toBeUndefined();
  });

  it('avoids redundant duplicate line in bilingual mode when translation matches original', () => {
    const payload = formatCaptionPayload({
      id: 2,
      timestamp: 2000,
      mode: 'bilingual',
      rawText: 'hello',
      processed: {
        cleanedOriginal: 'Hello.',
        translated: 'Hello.',
        isFallback: false,
      },
    });

    expect(payload.primaryText).toBe('Hello.');
    expect(payload.secondaryText).toBeUndefined();
  });

  it('formats translated_only and cleanup_only modes cleanly', () => {
    const translated = formatCaptionPayload({
      id: 3,
      timestamp: 3000,
      mode: 'translated_only',
      rawText: 'good night',
      processed: {
        cleanedOriginal: 'Good night.',
        translated: '晚安。',
        isFallback: false,
      },
    });
    expect(translated.primaryText).toBe('晚安。');
    expect(translated.secondaryText).toBeUndefined();

    const cleaned = formatCaptionPayload({
      id: 4,
      timestamp: 4000,
      mode: 'cleanup_only',
      rawText: 'good night',
      processed: {
        cleanedOriginal: 'Good night.',
        translated: '',
        isFallback: false,
      },
    });
    expect(cleaned.primaryText).toBe('Good night.');
    expect(cleaned.secondaryText).toBeUndefined();
  });

  it('renders raw transcript with subtle status note on fallback', () => {
    const fallback = formatCaptionPayload({
      id: 5,
      timestamp: 5000,
      mode: 'bilingual',
      rawText: 'raw whisper output',
      processed: {
        cleanedOriginal: 'raw whisper output',
        translated: '',
        isFallback: true,
        note: 'Raw transcript (no DeepSeek API key)',
      },
    });

    expect(fallback.primaryText).toBe('raw whisper output');
    expect(fallback.secondaryText).toBeUndefined();
    expect(fallback.isFallback).toBe(true);
    expect(fallback.note).toBe('Raw transcript (no DeepSeek API key)');
  });
});

describe('CaptionStateManager', () => {
  it('suppresses consecutive duplicates and maintains bounded rolling context', () => {
    const state = new CaptionStateManager(2);

    expect(state.acceptRawTranscript('[BLANK_AUDIO]')).toBeNull();
    expect(state.acceptRawTranscript('Hello world')).toBe('Hello world');
    expect(state.acceptRawTranscript('  hello   world ')).toBeNull();

    const c1 = state.commit('Hello world', 'bilingual', {
      cleanedOriginal: 'Hello, world.',
      translated: '你好，世界。',
      isFallback: false,
    });
    expect(c1.id).toBe(1);
    expect(state.getRecentContext()).toEqual(['Hello, world.']);

    expect(state.acceptRawTranscript('Second line')).toBe('Second line');
    state.commit('Second line', 'bilingual', {
      cleanedOriginal: 'Second line.',
      translated: '第二行。',
      isFallback: false,
    });

    expect(state.acceptRawTranscript('Third line')).toBe('Third line');
    const c3 = state.commit('Third line', 'bilingual', {
      cleanedOriginal: 'Third line.',
      translated: '第三行。',
      isFallback: false,
    });
    expect(c3.id).toBe(3);
    expect(state.getRecentContext()).toEqual(['Second line.', 'Third line.']);
    expect(state.getLatest()?.id).toBe(3);

    state.reset();
    expect(state.getLatest()).toBeNull();
    expect(state.getRecentContext()).toEqual([]);
    expect(state.acceptRawTranscript('Third line')).toBe('Third line');
  });
});
