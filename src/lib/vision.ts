import type { CaptionMode, ExtensionSettings, VisionProviderId } from '../types/protocol';
import {
  STATUS_VISION_MISSING_KEY,
  getLanguagePromptName,
  getSourceLanguagePromptName,
} from './constants';

export interface VisionExtractInput {
  imageDataUrl: string;
  apiKey: string;
  endpoint: string;
  model: string;
  provider?: VisionProviderId;
  mode: CaptionMode;
  targetLanguage: string;
  sourceLanguage?: string;
  recentContext?: string[];
  imageDetail?: 'low' | 'high' | 'auto';
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface VisionExtractResult {
  hasText: boolean;
  original: string;
  translated: string;
  error?: string;
  isMissingKey?: boolean;
}

interface VisionChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
    };
  }>;
  error?: {
    message?: string;
  };
}

const LOCAL_ENDPOINT_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i;
const VALID_ENDPOINT_RE = /^https?:\/\/\S+$/i;

const NON_SUBTITLE_NOISE_PATTERNS: readonly RegExp[] = [
  /^\d{1,2}:\d{2}(?::\d{2})?(?:\s*\/\s*\d{1,2}:\d{2}(?::\d{2})?)?$/,
  /^(?:none|null|n\/a|no text|no subtitle|no captions?)$/i,
  /^\[(?:no text|none|music|silence|applause|blank_audio)\]$/i,
  /^[.\s,!?…\-–—♪♫]+$/,
];

export function isLocalVisionEndpoint(endpoint: string): boolean {
  return LOCAL_ENDPOINT_RE.test(endpoint.trim());
}

/**
 * For burned-in video subtitles (Video Vision), the source-language text is already
 * visible in the video frame itself, so omit the redundant source-language second line
 * unless the user explicitly selected `cleanup_only`.
 */
export function resolveVisionDisplayMode(mode: CaptionMode): CaptionMode {
  return mode === 'cleanup_only' ? 'cleanup_only' : 'translated_only';
}

export function hasUsableVisionConfig(
  settings: Pick<ExtensionSettings, 'visionApiKey' | 'visionEndpoint' | 'visionModel'>,
): { ok: boolean; reason?: string; isMissingKey?: boolean } {
  const endpoint = settings.visionEndpoint.trim();
  const model = settings.visionModel.trim();
  const apiKey = settings.visionApiKey.trim();

  if (!endpoint || !VALID_ENDPOINT_RE.test(endpoint)) {
    return { ok: false, reason: 'Set a valid Vision API endpoint URL in popup.' };
  }
  if (!model) {
    return { ok: false, reason: 'Set a Vision API model name in popup.' };
  }
  if (!apiKey && !isLocalVisionEndpoint(endpoint)) {
    return { ok: false, reason: STATUS_VISION_MISSING_KEY, isMissingKey: true };
  }
  return { ok: true };
}

export function buildVisionSystemPrompt(
  mode: CaptionMode,
  targetLanguage: string,
  sourceLanguage?: string,
): string {
  const targetName = getLanguagePromptName(targetLanguage);
  const sourceName = getSourceLanguagePromptName(sourceLanguage);
  const sourceCode = sourceLanguage?.trim();
  const sourceHint =
    sourceName && sourceCode
      ? `The burned-in subtitle language is ${sourceName} (${sourceCode}).`
      : undefined;

  const commonRules = [
    'You are a real-time video subtitle OCR and translation assistant.',
    sourceHint,
    'Read ONLY burned-in subtitle or caption text visible in the cropped video frame.',
    'STRICTLY ignore background scenery, signs, clothing text, channel logos, watermarks, timestamps or clocks (such as "1:13" or "00:42"), and video player UI controls.',
    'If no subtitle/caption text is visible in the frame, respond strictly with JSON: {"has_text": false, "original": "", "translated": ""}.',
    'Do not repeat previous context and do not add commentary or markdown.',
  ].filter(Boolean);

  if (mode === 'cleanup_only') {
    return [
      ...commonRules,
      'Transcribe and cleanly punctuate the subtitle in its original language without translating.',
      'Respond strictly as JSON: {"has_text": true, "original": "..."} (or has_text: false when absent).',
    ].join(' ');
  }

  if (mode === 'translated_only') {
    return [
      ...commonRules,
      `Transcribe the subtitle in "original" and translate it naturally and concisely${sourceName ? ` from ${sourceName}` : ''} into ${targetName} (${targetLanguage}) in "translated".`,
      'Respond strictly as JSON: {"has_text": true, "original": "...", "translated": "..."}.',
    ].join(' ');
  }

  return [
    ...commonRules,
    `Transcribe the subtitle cleanly in "original" and translate it naturally and concisely${sourceName ? ` from ${sourceName}` : ''} into ${targetName} (${targetLanguage}) in "translated".`,
    'Respond strictly as JSON: {"has_text": true, "original": "...", "translated": "..."}.',
  ].join(' ');
}

export function buildVisionUserText(recentContext?: string[]): string {
  const contextLines = (recentContext ?? [])
    .slice(-2)
    .map((line) => line.trim())
    .filter(Boolean);

  if (contextLines.length === 0) {
    return 'Extract any burned-in subtitle text from this cropped video frame and return strict JSON.';
  }

  return [
    'Recent subtitles (for continuity only — do NOT repeat them unless still shown in this frame):',
    ...contextLines.map((line) => `- ${line}`),
    '',
    'Extract any burned-in subtitle text from this cropped video frame and return strict JSON.',
  ].join('\n');
}

function stripCodeFences(content: string): string {
  const trimmed = content.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function cleanExtractedText(raw: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  for (const pattern of NON_SUBTITLE_NOISE_PATTERNS) {
    if (pattern.test(normalized)) {
      return '';
    }
  }
  return normalized;
}

function readStringField(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function readBooleanField(obj: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') return val;
    if (typeof val === 'string') {
      const lower = val.trim().toLowerCase();
      if (lower === 'true') return true;
      if (lower === 'false') return false;
    }
  }
  return undefined;
}

function extractMessageContentString(
  raw: string | Array<{ type?: string; text?: string }> | null | undefined,
): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function parseVisionResponseContent(
  content: string,
  mode: CaptionMode,
): { hasText: boolean; original: string; translated: string } {
  const stripped = stripCodeFences(content);
  if (!stripped) {
    return { hasText: false, original: '', translated: '' };
  }

  const tryParseJson = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let parsed = tryParseJson(stripped);
  if (!parsed) {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start !== -1 && end > start) {
      parsed = tryParseJson(stripped.slice(start, end + 1));
    }
  }

  if (parsed) {
    const explicitHasText = readBooleanField(parsed, [
      'has_text',
      'hasText',
      'has_subtitle',
      'hasSubtitle',
      'found',
    ]);
    if (explicitHasText === false) {
      return { hasText: false, original: '', translated: '' };
    }

    const original = cleanExtractedText(
      readStringField(parsed, ['original', 'cleaned', 'subtitle', 'text', 'source']),
    );
    const translated = cleanExtractedText(
      readStringField(parsed, ['translated', 'translation', 'target']),
    );

    if (mode === 'cleanup_only') {
      const finalOriginal = original || translated;
      if (!finalOriginal) {
        return { hasText: false, original: '', translated: '' };
      }
      return { hasText: true, original: finalOriginal, translated: '' };
    }

    if (!original && !translated) {
      return { hasText: false, original: '', translated: '' };
    }

    return {
      hasText: true,
      original: original || translated,
      translated,
    };
  }

  // Plain-text fallback when a custom model ignores JSON formatting
  const cleanedLines = stripped
    .split(/\r?\n/)
    .map((l) => cleanExtractedText(l))
    .filter(Boolean);

  if (cleanedLines.length === 0) {
    return { hasText: false, original: '', translated: '' };
  }

  if (mode === 'cleanup_only') {
    return { hasText: true, original: cleanedLines.join(' '), translated: '' };
  }
  if (mode === 'translated_only') {
    const text = cleanedLines.join(' ');
    return { hasText: true, original: text, translated: text };
  }
  if (cleanedLines.length >= 2) {
    return {
      hasText: true,
      original: cleanedLines[0],
      translated: cleanedLines.slice(1).join(' '),
    };
  }
  return { hasText: true, original: cleanedLines[0], translated: '' };
}

function shouldRetryWithoutResponseFormat(status: number, detail: string): boolean {
  if (status !== 400) return false;
  const lower = detail.toLowerCase();
  return (
    lower.includes('response_format') ||
    lower.includes('json_object') ||
    lower.includes('structured output')
  );
}

/**
 * Calls an OpenAI-compatible Vision Chat Completions endpoint in a single multimodal call
 * to extract burned-in subtitle text and translate it. Never throws.
 */
export async function extractAndTranslateVideoFrame(
  input: VisionExtractInput,
): Promise<VisionExtractResult> {
  if (!input.imageDataUrl || !input.imageDataUrl.startsWith('data:image/')) {
    return { hasText: false, original: '', translated: '' };
  }

  const endpoint = input.endpoint.trim();
  const model = input.model.trim();
  const apiKey = input.apiKey.trim();

  const configCheck = hasUsableVisionConfig({
    visionApiKey: apiKey,
    visionEndpoint: endpoint,
    visionModel: model,
  });
  if (!configCheck.ok) {
    return {
      hasText: false,
      original: '',
      translated: '',
      error: configCheck.reason,
      isMissingKey: configCheck.isMissingKey,
    };
  }

  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const baseMessages = [
    {
      role: 'system',
      content: buildVisionSystemPrompt(input.mode, input.targetLanguage, input.sourceLanguage),
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: buildVisionUserText(input.recentContext) },
        {
          type: 'image_url',
          image_url: {
            url: input.imageDataUrl,
            detail: input.imageDetail ?? 'low',
          },
        },
      ],
    },
  ];

  const sendRequest = async (includeResponseFormat: boolean): Promise<Response> => {
    const payload: Record<string, unknown> = {
      model,
      temperature: 0.1,
      max_tokens: 300,
      messages: baseMessages,
    };
    if (includeResponseFormat) {
      payload.response_format = { type: 'json_object' };
    }
    return fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  };

  try {
    let response = await sendRequest(true);

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      let rawErrorBody = '';
      try {
        rawErrorBody = await response.text();
        const errBody = JSON.parse(rawErrorBody) as VisionChatCompletionResponse;
        if (errBody?.error?.message) {
          detail = `${response.status}: ${errBody.error.message}`;
        }
      } catch {
        if (rawErrorBody.trim()) {
          detail = `${response.status}: ${rawErrorBody.trim().slice(0, 140)}`;
        }
      }

      if (shouldRetryWithoutResponseFormat(response.status, `${detail} ${rawErrorBody}`)) {
        response = await sendRequest(false);
        if (!response.ok) {
          let retryDetail = `HTTP ${response.status}`;
          try {
            const retryErr = (await response.json()) as VisionChatCompletionResponse;
            if (retryErr?.error?.message) {
              retryDetail = `${response.status}: ${retryErr.error.message}`;
            }
          } catch {
            // Ignore non-JSON retry error body
          }
          return {
            hasText: false,
            original: '',
            translated: '',
            error: `Vision API error (${retryDetail})`,
          };
        }
      } else {
        const rateLimitHint = response.status === 429 ? 'Rate limited — ' : '';
        return {
          hasText: false,
          original: '',
          translated: '',
          error: `${rateLimitHint}Vision API error (${detail})`,
        };
      }
    }

    const data = (await response.json()) as VisionChatCompletionResponse;
    const rawContent = extractMessageContentString(data?.choices?.[0]?.message?.content);
    if (!rawContent.trim()) {
      return { hasText: false, original: '', translated: '' };
    }

    const parsed = parseVisionResponseContent(rawContent, input.mode);
    return {
      hasText: parsed.hasText,
      original: parsed.original,
      translated: parsed.translated,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const reason = isAbort
      ? 'request timed out'
      : err instanceof Error
        ? err.message
        : 'network error';
    return {
      hasText: false,
      original: '',
      translated: '',
      error: `Vision API ${reason}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
