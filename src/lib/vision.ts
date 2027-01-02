import type { CaptionMode, ExtensionSettings, VisionProviderId } from '../types/protocol';
import {
  STATUS_VISION_MISSING_KEY,
  getLanguagePromptName,
  getSourceLanguagePromptName,
} from './constants';
import {
  extractPartialJsonStringField,
  isEventStreamResponse,
  readOpenAiChatStream,
  shouldRetryWithoutStream,
} from './sse';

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
  stream?: boolean;
  onPartial?: (partialText: string) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface VisionExtractResult {
  hasText: boolean;
  original: string;
  translated: string;
  error?: string;
  isMissingKey?: boolean;
  isRateLimited?: boolean;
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
  /^(?:none|null|n\/a|no text|no subtitle|no captions?)\.?$/i,
  /^\[(?:no text|none|music|silence|applause|blank_audio)\]$/i,
  /^[.\s,!?…\-–—♪♫"']+$/,
];

const EMPTY_SENTINELS = ['NONE', 'NULL', 'N/A', 'NO TEXT', 'NO SUBTITLE', 'NO CAPTIONS'];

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
      ? `Burned-in subtitle language: ${sourceName} (${sourceCode}).`
      : undefined;

  const ignoreRule =
    'Read ONLY burned-in subtitle text. Ignore signs, logos, watermarks, timestamps/clocks, and UI controls.';

  if (mode === 'cleanup_only') {
    return [
      'Real-time video subtitle OCR.',
      sourceHint,
      ignoreRule,
      'Reply ONLY with the cleanly punctuated subtitle in its original language without translating (no JSON, no quotes, no commentary).',
      'If no subtitle is visible, reply ONLY: NONE',
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (mode === 'translated_only') {
    return [
      'Real-time video subtitle OCR and translator.',
      sourceHint,
      ignoreRule,
      `Translate the subtitle naturally and concisely${sourceName ? ` from ${sourceName}` : ''} into ${targetName} (${targetLanguage}).`,
      'Reply ONLY with the translation (no original text, no JSON, no quotes, no commentary).',
      'If no subtitle is visible, reply ONLY: NONE',
    ]
      .filter(Boolean)
      .join(' ');
  }

  return [
    'Real-time video subtitle OCR and translator.',
    sourceHint,
    ignoreRule,
    `Transcribe the subtitle in "original" and translate naturally${sourceName ? ` from ${sourceName}` : ''} into ${targetName} (${targetLanguage}) in "translated".`,
    'If no subtitle is visible, reply strictly as JSON: {"has_text": false, "original": "", "translated": ""}.',
    'Otherwise reply strictly as JSON: {"has_text": true, "original": "...", "translated": "..."}.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function buildVisionUserText(recentContext?: string[]): string {
  const contextLines = (recentContext ?? [])
    .slice(-2)
    .map((line) => line.trim())
    .filter(Boolean);

  if (contextLines.length === 0) {
    return 'Read the burned-in subtitle in this frame.';
  }

  return [
    'Recent subtitles (context only; do not repeat unless shown):',
    ...contextLines.map((line) => `- ${line}`),
    'Read the burned-in subtitle in this frame.',
  ].join('\n');
}

function stripCodeFences(content: string): string {
  const trimmed = content.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function stripOuterQuotes(text: string): string {
  const trimmed = text.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('“') && trimmed.endsWith('”')))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function cleanExtractedText(raw: string): string {
  const normalized = stripOuterQuotes(raw.replace(/\s+/g, ' ').trim());
  if (!normalized) return '';
  for (const pattern of NON_SUBTITLE_NOISE_PATTERNS) {
    if (pattern.test(normalized)) {
      return '';
    }
  }
  return normalized;
}

function isPotentialEmptySentinel(text: string): boolean {
  const upper = text.trim().toUpperCase().replace(/[.!?]+$/, '');
  if (!upper) return true;
  return EMPTY_SENTINELS.some((sentinel) => sentinel.startsWith(upper) || upper === sentinel);
}

/**
 * Extracts safe displayable preview text while a Vision API response is still streaming.
 * Suppresses sentinel prefixes (`N`, `NO`, `NONE`), timestamps, and raw JSON syntax.
 */
export function extractVisionStreamPreview(accumulated: string, mode: CaptionMode): string {
  const trimmed = accumulated.trimStart();
  if (!trimmed) return '';

  if (trimmed.startsWith('{') || trimmed.startsWith('```')) {
    if (/"has_?text"\s*:\s*false/i.test(trimmed)) {
      return '';
    }
    const keys =
      mode === 'cleanup_only'
        ? ['original', 'cleaned', 'subtitle', 'text']
        : ['translated', 'translation', 'target'];
    const partialField = extractPartialJsonStringField(trimmed, keys);
    if (!partialField || isPotentialEmptySentinel(partialField)) {
      return '';
    }
    return cleanExtractedText(partialField);
  }

  // Strip a single leading quote while streaming so partial output doesn't show `"`
  const unquoted = trimmed.replace(/^["'“]+/, '').replace(/["'”]+$/, '');
  const collapsed = unquoted.replace(/\s+/g, ' ').trim();
  if (!collapsed || isPotentialEmptySentinel(collapsed)) {
    return '';
  }
  return cleanExtractedText(collapsed);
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

  // Direct plain-text response (primary path for translated_only and cleanup_only)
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
 * (with SSE streaming for lowest time-to-first-token) to extract and translate burned-in
 * video subtitles. Never throws.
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
  const timeoutMs = input.timeoutMs ?? 12_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const onExternalAbort = (): void => {
    controller.abort();
  };
  if (input.signal) {
    if (input.signal.aborted) {
      clearTimeout(timer);
      return { hasText: false, original: '', translated: '' };
    }
    input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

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

  const wantsJsonFormat = input.mode === 'bilingual';
  const wantsStream = input.stream !== false;
  const maxTokens = input.mode === 'bilingual' ? 200 : 120;

  const sendRequest = async (opts: {
    includeResponseFormat: boolean;
    stream: boolean;
  }): Promise<Response> => {
    const payload: Record<string, unknown> = {
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: baseMessages,
    };
    if (opts.includeResponseFormat) {
      payload.response_format = { type: 'json_object' };
    }
    if (opts.stream) {
      payload.stream = true;
    }
    return fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  };

  try {
    let includeResponseFormat = wantsJsonFormat;
    let useStream = wantsStream;
    let response = await sendRequest({ includeResponseFormat, stream: useStream });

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

      const combinedErr = `${detail} ${rawErrorBody}`;
      const retryNoFormat =
        includeResponseFormat && shouldRetryWithoutResponseFormat(response.status, combinedErr);
      const retryNoStream = useStream && shouldRetryWithoutStream(response.status, combinedErr);

      if (retryNoFormat || retryNoStream) {
        if (retryNoFormat) includeResponseFormat = false;
        if (retryNoStream) useStream = false;
        response = await sendRequest({ includeResponseFormat, stream: useStream });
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
            isRateLimited: response.status === 429,
          };
        }
      } else {
        const rateLimitHint = response.status === 429 ? 'Rate limited — ' : '';
        return {
          hasText: false,
          original: '',
          translated: '',
          error: `${rateLimitHint}Vision API error (${detail})`,
          isRateLimited: response.status === 429,
        };
      }
    }

    let rawContent = '';
    if (isEventStreamResponse(response)) {
      let lastPreview = '';
      rawContent = await readOpenAiChatStream(response, (accumulated) => {
        if (!input.onPartial) return;
        const preview = extractVisionStreamPreview(accumulated, input.mode);
        if (preview && preview !== lastPreview) {
          lastPreview = preview;
          input.onPartial(preview);
        }
      });
    } else {
      const data = (await response.json()) as VisionChatCompletionResponse;
      rawContent = extractMessageContentString(data?.choices?.[0]?.message?.content);
    }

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
    if (input.signal?.aborted) {
      return { hasText: false, original: '', translated: '' };
    }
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
    if (input.signal) {
      input.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
