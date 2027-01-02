export type CaptionMode = 'bilingual' | 'translated_only' | 'cleanup_only';

export type CaptionSource = 'original_cc' | 'speech';

export type WhisperModelId =
  | 'Xenova/whisper-tiny'
  | 'Xenova/whisper-tiny.en'
  | 'Xenova/whisper-base'
  | 'Xenova/whisper-base.en'
  | 'Xenova/whisper-small';

export interface ExtensionSettings {
  deepseekApiKey: string;
  sourceLanguage: string;
  targetLanguage: string;
  captionMode: CaptionMode;
  whisperModel: WhisperModelId;
  fontSize: number;
}

export type SessionPhase =
  | 'idle'
  | 'starting'
  | 'detecting'
  | 'loading_model'
  | 'listening'
  | 'transcribing'
  | 'error';

export interface SessionStatus {
  active: boolean;
  tabId: number | null;
  phase: SessionPhase;
  source?: CaptionSource;
  message: string;
  modelProgress?: number; // 0..100
  modelFile?: string;
  warning?: string;
  error?: string;
}

export interface CaptionPayload {
  id: number;
  timestamp: number;
  mode: CaptionMode;
  source?: CaptionSource;
  primaryText: string;
  secondaryText?: string;
  rawText: string;
  note?: string;
  isFallback: boolean;
}

export interface OriginalCcProbeResult {
  hasTrack: boolean;
  hasLoadedCues: boolean;
  hasDomCaption: boolean;
  initialText?: string;
  trackLanguage?: string;
  detail?: string;
}

export type RuntimeMessage =
  // Popup -> Background
  | { type: 'START_CAPTURE'; tabId?: number }
  | { type: 'STOP_CAPTURE' }
  | { type: 'GET_STATUS' }
  | { type: 'SETTINGS_UPDATED'; settings: ExtensionSettings }
  // Background -> Offscreen
  | {
      type: 'OFFSCREEN_START';
      tabId: number;
      streamId: string;
      settings: ExtensionSettings;
    }
  | { type: 'OFFSCREEN_STOP' }
  | { type: 'OFFSCREEN_UPDATE_SETTINGS'; settings: ExtensionSettings }
  // Offscreen -> Background -> Popup/Content
  | { type: 'STATUS_UPDATE'; status: SessionStatus }
  | { type: 'CAPTION_UPDATE'; tabId: number; caption: CaptionPayload }
  // Background -> Content
  | { type: 'CONTENT_PING' }
  | { type: 'CONTENT_START_CC_MONITOR'; sourceLanguage: string }
  | { type: 'CONTENT_UPDATE_SOURCE_LANGUAGE'; sourceLanguage: string }
  | { type: 'CONTENT_SHOW_CAPTION'; caption: CaptionPayload }
  | { type: 'CONTENT_STATUS'; status: SessionStatus }
  | { type: 'CONTENT_UPDATE_STYLE'; fontSize: number }
  | { type: 'CONTENT_STOP' }
  // Content -> Background
  | { type: 'ORIGINAL_CC_TEXT'; text: string; trackLanguage?: string }
  | {
      type: 'ORIGINAL_CC_STATUS';
      available: boolean;
      hasLoadedCues?: boolean;
      detail?: string;
    };

export type WhisperWorkerRequest =
  | { type: 'LOAD_MODEL'; modelId: WhisperModelId }
  | {
      type: 'TRANSCRIBE';
      id: number;
      audio: Float32Array;
      modelId: WhisperModelId;
      sourceLanguage?: string;
    };

export type WhisperWorkerResponse =
  | {
      type: 'MODEL_PROGRESS';
      modelId: WhisperModelId;
      progress: number;
      file?: string;
      status: string;
    }
  | { type: 'MODEL_READY'; modelId: WhisperModelId }
  | { type: 'TRANSCRIPT'; id: number; text: string }
  | { type: 'ERROR'; id?: number; error: string };
