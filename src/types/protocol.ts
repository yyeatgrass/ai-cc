export type CaptionMode = 'bilingual' | 'translated_only' | 'cleanup_only';

export type CaptionSource = 'auto' | 'native_cc' | 'video_ocr';

export type CaptionInputSource = 'native_cc' | 'video_ocr';

export interface OcrRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExtensionSettings {
  deepseekApiKey: string;
  sourceLanguage: string;
  targetLanguage: string;
  captionMode: CaptionMode;
  captionSource: CaptionSource;
  fontSize: number;
}

export type SessionPhase =
  | 'idle'
  | 'starting'
  | 'waiting'
  | 'loading_ocr'
  | 'listening'
  | 'ocr_active'
  | 'error';

export interface SessionStatus {
  active: boolean;
  tabId: number | null;
  phase: SessionPhase;
  message: string;
  activeSource?: CaptionInputSource;
  ocrProgress?: number;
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
  | { type: 'OPEN_OCR_REGION_EDITOR' }
  | { type: 'RESET_OCR_REGION' }
  // Background -> Popup
  | { type: 'STATUS_UPDATE'; status: SessionStatus }
  // Background -> Content
  | { type: 'CONTENT_PING' }
  | {
      type: 'CONTENT_START_CC_MONITOR';
      sourceLanguage: string;
      captionSource: CaptionSource;
      ocrRegion: OcrRegion;
    }
  | { type: 'CONTENT_UPDATE_SOURCE_LANGUAGE'; sourceLanguage: string }
  | { type: 'CONTENT_SET_OCR_ACTIVE'; enabled: boolean }
  | { type: 'CONTENT_SET_OCR_REGION_EDIT'; editing: boolean; region?: OcrRegion }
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
  | { type: 'OCR_FRAME_REQUEST'; imageDataUrl: string }
  | { type: 'CAPTURE_VISIBLE_TAB_REQUEST' }
  | { type: 'OCR_REGION_UPDATED'; region: OcrRegion }
  // Background <-> Offscreen
  | { type: 'OFFSCREEN_OCR_INIT'; target: 'offscreen'; lang: string }
  | {
      type: 'OFFSCREEN_OCR_RECOGNIZE';
      target: 'offscreen';
      imageDataUrl: string;
      lang: string;
    }
  | { type: 'OFFSCREEN_OCR_TERMINATE'; target: 'offscreen' }
  | {
      type: 'OFFSCREEN_OCR_PROGRESS';
      lang: string;
      status: string;
      progress: number;
    };
