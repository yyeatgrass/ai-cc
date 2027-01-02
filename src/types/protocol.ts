export type CaptionMode = 'bilingual' | 'translated_only' | 'cleanup_only';

export interface ExtensionSettings {
  deepseekApiKey: string;
  sourceLanguage: string;
  targetLanguage: string;
  captionMode: CaptionMode;
  fontSize: number;
}

export type SessionPhase =
  | 'idle'
  | 'starting'
  | 'waiting'
  | 'listening'
  | 'error';

export interface SessionStatus {
  active: boolean;
  tabId: number | null;
  phase: SessionPhase;
  message: string;
  warning?: string;
  error?: string;
}

export interface CaptionPayload {
  id: number;
  timestamp: number;
  mode: CaptionMode;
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
  // Background -> Popup
  | { type: 'STATUS_UPDATE'; status: SessionStatus }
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
