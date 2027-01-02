import { describe, expect, it } from 'vitest';
import {
  CaptionSourceController,
  formatSourceListeningMessage,
} from '../src/lib/source-controller';

describe('CaptionSourceController', () => {
  it('selects Original CC immediately when DOM captions or loaded cues exist (skips Whisper)', () => {
    const controller = new CaptionSourceController();
    const detecting = controller.startSession(42);
    expect(detecting.phase).toBe('detecting');

    const action = controller.handleInitialProbe({
      hasTrack: false,
      hasLoadedCues: false,
      hasDomCaption: true,
      initialText: 'Welcome back everyone',
    });

    expect(action.kind).toBe('use_original_cc');
    if (action.kind === 'use_original_cc') {
      expect(action.startWatchdog).toBe(false);
      expect(action.status.source).toBe('original_cc');
      expect(action.status.message).toBe('Listening (Original CC)');
    }
    expect(controller.getActiveSource()).toBe('original_cc');
    expect(controller.isConfirmedOriginalCc()).toBe(true);
  });

  it('falls back immediately to Speech / Whisper when no original CC is detected', () => {
    const controller = new CaptionSourceController();
    controller.startSession(7);

    const action = controller.handleInitialProbe({
      hasTrack: false,
      hasLoadedCues: false,
      hasDomCaption: false,
    });

    expect(action.kind).toBe('start_speech_fallback');
    if (action.kind === 'start_speech_fallback') {
      expect(action.status.source).toBe('speech');
      expect(action.status.message).toContain('Speech / Whisper');
    }
    expect(controller.getActiveSource()).toBe('speech');
  });

  it('uses watchdog for unloaded textTrack and falls back to Speech / Whisper if no cues arrive', () => {
    const controller = new CaptionSourceController();
    controller.startSession(12);

    const initial = controller.handleInitialProbe({
      hasTrack: true,
      hasLoadedCues: false,
      hasDomCaption: false,
    });
    expect(initial.kind).toBe('use_original_cc');
    if (initial.kind === 'use_original_cc') {
      expect(initial.startWatchdog).toBe(true);
    }

    const fallback = controller.handleWatchdogTimeout();
    expect(fallback.kind).toBe('switch_to_speech');
    expect(controller.getActiveSource()).toBe('speech');
  });

  it('cancels watchdog fallback once original CC text arrives', () => {
    const controller = new CaptionSourceController();
    controller.startSession(12);

    controller.handleInitialProbe({
      hasTrack: true,
      hasLoadedCues: false,
      hasDomCaption: false,
    });

    const onText = controller.handleOriginalCcText();
    expect(onText.kind).toBe('process_original_cc');
    expect(controller.isConfirmedOriginalCc()).toBe(true);

    // Watchdog timeout after confirmation is a no-op
    expect(controller.handleWatchdogTimeout().kind).toBe('noop');
    expect(controller.getActiveSource()).toBe('original_cc');
  });

  it('dynamically upgrades from Speech / Whisper to Original CC when captions appear later', () => {
    const controller = new CaptionSourceController();
    controller.startSession(99);

    controller.handleInitialProbe({
      hasTrack: false,
      hasLoadedCues: false,
      hasDomCaption: false,
    });
    expect(controller.getActiveSource()).toBe('speech');

    const upgrade = controller.handleOriginalCcText();
    expect(upgrade.kind).toBe('switch_to_original_cc');
    if (upgrade.kind === 'switch_to_original_cc') {
      expect(upgrade.status.source).toBe('original_cc');
      expect(upgrade.status.message).toBe('Listening (Original CC)');
    }
    expect(controller.getActiveSource()).toBe('original_cc');
  });

  it('switches from Original CC back to Speech / Whisper if original CC becomes unavailable', () => {
    const controller = new CaptionSourceController();
    controller.startSession(5);

    controller.handleInitialProbe({
      hasTrack: true,
      hasLoadedCues: true,
      hasDomCaption: false,
    });
    expect(controller.getActiveSource()).toBe('original_cc');

    const lost = controller.handleOriginalCcStatus(false, false);
    expect(lost.kind).toBe('switch_to_speech');
    if (lost.kind === 'switch_to_speech') {
      expect(lost.status.source).toBe('speech');
    }
    expect(controller.getActiveSource()).toBe('speech');
  });

  it('formats distinct user-facing status labels for each source', () => {
    expect(formatSourceListeningMessage('original_cc')).toBe('Listening (Original CC)');
    expect(formatSourceListeningMessage('speech')).toBe('Listening (Speech / Whisper)');
  });
});
