import type { CaptionSource, OriginalCcProbeResult, SessionStatus } from '../types/protocol';

export type SourceTransitionAction =
  | { kind: 'use_original_cc'; startWatchdog: boolean; status: SessionStatus }
  | { kind: 'start_speech_fallback'; status: SessionStatus }
  | { kind: 'switch_to_original_cc'; status: SessionStatus }
  | { kind: 'switch_to_speech'; status: SessionStatus }
  | { kind: 'process_original_cc'; status: SessionStatus }
  | { kind: 'noop' };

export function formatSourceListeningMessage(source: CaptionSource): string {
  return source === 'original_cc'
    ? 'Listening (Original CC)'
    : 'Listening (Speech / Whisper)';
}

export function formatSourceTranscribingMessage(): string {
  return 'Transcribing (Speech / Whisper)…';
}

/**
 * Pure state machine governing Original-CC-first detection, Speech/Whisper fallback,
 * and seamless dynamic switching between the two caption sources.
 */
export class CaptionSourceController {
  private active = false;
  private tabId: number | null = null;
  private source: CaptionSource | null = null;
  private confirmedOriginalCc = false;

  startSession(tabId: number): SessionStatus {
    this.active = true;
    this.tabId = tabId;
    this.source = null;
    this.confirmedOriginalCc = false;

    return {
      active: true,
      tabId,
      phase: 'detecting',
      message: 'Checking for original captions…',
    };
  }

  stopSession(): SessionStatus {
    this.active = false;
    this.tabId = null;
    this.source = null;
    this.confirmedOriginalCc = false;

    return {
      active: false,
      tabId: null,
      phase: 'idle',
      message: 'Ready',
    };
  }

  getActiveSource(): CaptionSource | null {
    return this.source;
  }

  getActiveTabId(): number | null {
    return this.tabId;
  }

  isActive(): boolean {
    return this.active;
  }

  isConfirmedOriginalCc(): boolean {
    return this.confirmedOriginalCc;
  }

  /**
   * Decides initial caption source based on the content script's immediate inspection
   * of video.textTracks and DOM caption containers.
   */
  handleInitialProbe(probe: OriginalCcProbeResult): SourceTransitionAction {
    if (!this.active || this.tabId === null) {
      return { kind: 'noop' };
    }

    const hasImmediateText = Boolean(probe.initialText && probe.initialText.trim().length > 0);
    if (probe.hasDomCaption || probe.hasLoadedCues || hasImmediateText) {
      this.source = 'original_cc';
      this.confirmedOriginalCc = true;
      return {
        kind: 'use_original_cc',
        startWatchdog: false,
        status: {
          active: true,
          tabId: this.tabId,
          phase: 'listening',
          source: 'original_cc',
          message: formatSourceListeningMessage('original_cc'),
        },
      };
    }

    if (probe.hasTrack) {
      this.source = 'original_cc';
      this.confirmedOriginalCc = false;
      return {
        kind: 'use_original_cc',
        startWatchdog: true,
        status: {
          active: true,
          tabId: this.tabId,
          phase: 'listening',
          source: 'original_cc',
          message: formatSourceListeningMessage('original_cc'),
        },
      };
    }

    this.source = 'speech';
    this.confirmedOriginalCc = false;
    return {
      kind: 'start_speech_fallback',
      status: {
        active: true,
        tabId: this.tabId,
        phase: 'starting',
        source: 'speech',
        message: 'Starting Speech / Whisper fallback…',
      },
    };
  }

  /**
   * Called when an unloaded `<track>` fails to produce any cues within the probe window.
   */
  handleWatchdogTimeout(): SourceTransitionAction {
    if (!this.active || this.tabId === null) {
      return { kind: 'noop' };
    }
    if (this.source !== 'original_cc' || this.confirmedOriginalCc) {
      return { kind: 'noop' };
    }

    this.source = 'speech';
    return {
      kind: 'switch_to_speech',
      status: {
        active: true,
        tabId: this.tabId,
        phase: 'starting',
        source: 'speech',
        message: 'Starting Speech / Whisper fallback…',
      },
    };
  }

  /**
   * Called when the content script reports that original captions became available or unavailable.
   */
  handleOriginalCcStatus(available: boolean, hasLoadedCues = false): SourceTransitionAction {
    if (!this.active || this.tabId === null) {
      return { kind: 'noop' };
    }

    if (available) {
      if (hasLoadedCues) {
        this.confirmedOriginalCc = true;
      }
      if (this.source !== 'original_cc') {
        this.source = 'original_cc';
        return {
          kind: 'switch_to_original_cc',
          status: {
            active: true,
            tabId: this.tabId,
            phase: 'listening',
            source: 'original_cc',
            message: formatSourceListeningMessage('original_cc'),
          },
        };
      }
      return { kind: 'noop' };
    }

    // Original CC explicitly disappeared (e.g. track removed/disabled)
    if (this.source === 'original_cc') {
      this.source = 'speech';
      this.confirmedOriginalCc = false;
      return {
        kind: 'switch_to_speech',
        status: {
          active: true,
          tabId: this.tabId,
          phase: 'starting',
          source: 'speech',
          message: 'Original CC ended — switching to Speech / Whisper…',
        },
      };
    }

    return { kind: 'noop' };
  }

  /**
   * Called when actual original caption text arrives from the page.
   * Automatically upgrades from Speech/Whisper to Original CC so Whisper can shut down.
   */
  handleOriginalCcText(): SourceTransitionAction {
    if (!this.active || this.tabId === null) {
      return { kind: 'noop' };
    }

    this.confirmedOriginalCc = true;
    const status: SessionStatus = {
      active: true,
      tabId: this.tabId,
      phase: 'listening',
      source: 'original_cc',
      message: formatSourceListeningMessage('original_cc'),
    };

    if (this.source !== 'original_cc') {
      this.source = 'original_cc';
      return { kind: 'switch_to_original_cc', status };
    }

    return { kind: 'process_original_cc', status };
  }
}
