export type CaptionMode = 'bilingual' | 'translated_only' | 'cleanup_only';

export type CaptionSource = 'auto' | 'native_cc' | 'video_vision';

export type CaptionInputSource = 'native_cc' | 'video_vision';

export type VisionProviderId =
  | 'deepseek'
  | 'openai'
  | 'gemini'
  | 'openrouter'
  | 'dashscope'
  | 'siliconflow'
  | 'custom';

/**
 * Normalized capture region relative to the active `<video>` element (values in `0..1`).
 */
export interface CaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExtensionSettings {
  visionProvider: VisionProviderId;
  visionApiKey: string;
  visionEndpoint: string;
  visionModel: string;
  captionSource: CaptionSource;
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
  | 'vision_active'
  | 'error';

export interface SessionStatus {
  active: boolean;
  tabId: number | null;
  phase: SessionPhase;
  activeSource?: CaptionInputSource;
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
  | { type: 'OPEN_CAPTURE_REGION_EDITOR' }
  | { type: 'RESET_CAPTURE_REGION' }
  // Background -> Popup
  | { type: 'STATUS_UPDATE'; status: SessionStatus }
  // Background -> Content
  | { type: 'CONTENT_PING' }
  | {
      type: 'CONTENT_START_CC_MONITOR';
      sourceLanguage: string;
      captionSource: CaptionSource;
      captureRegion: CaptureRegion;
    }
  | { type: 'CONTENT_UPDATE_SOURCE_LANGUAGE'; sourceLanguage: string }
  | { type: 'CONTENT_SET_VISION_ACTIVE'; enabled: boolean }
  | { type: 'CONTENT_SET_CAPTURE_REGION_EDIT'; editing: boolean; region?: CaptureRegion }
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
    }
  | { type: 'VISION_FRAME_REQUEST'; imageDataUrl: string; urgent?: boolean }
  | { type: 'CAPTURE_VISIBLE_TAB_REQUEST' }
  | { type: 'CAPTURE_REGION_UPDATED'; region: CaptureRegion };
