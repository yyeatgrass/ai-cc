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
import { normalizeSubtitleForCompare } from './video-frame';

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
  currentSubtitle?: string;
  imageDetail?: 'low' | 'high' | 'auto';
  stream?: boolean;
  onSource?: (sourceText: string) => void;
  onPartial?: (partialText: string) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface VisionExtractResult {
  hasText: boolean;
  unchanged?: boolean;
  original: string;
  translated: string;
  error?: string;
  isMissingKey?: boolean;
  isRateLimited?: boolean;
}

export interface VisionStreamState {
  completedSource: string;
  preview: string;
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
const UNCHANGED_SENTINELS = ['SAME', 'UNCHANGED', 'NO CHANGE'];
const SOURCE_LABEL_RE = /^(?:s|src|source|original)\s*[:：]\s*(.*)$/i;
const TRANSLATION_LABEL_RE = /^(?:t|tr|trans|translated|translation)\s*[:：]\s*(.*)$/i;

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
      'If no subtitle is visible, reply ONLY: NONE',
      'If a current on-screen subtitle is provided and this frame shows the same subtitle (ignoring minor punctuation/spacing differences), reply ONLY: SAME',
      'Otherwise reply ONLY with the cleanly punctuated subtitle in its original language without translating (no JSON, no quotes, no commentary).',
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (mode === 'translated_only') {
    return [
      'Real-time video subtitle OCR and translator.',
      sourceHint,
      ignoreRule,
      'If no subtitle is visible, reply ONLY: NONE',
      'If a current on-screen subtitle is provided and this frame shows the same subtitle (ignoring minor punctuation/spacing differences), reply ONLY: SAME',
      'Otherwise reply with EXACTLY 2 lines (no JSON, no quotes, no commentary), joining multi-line subtitles onto one line with spaces:',
      'S: <exact burned-in subtitle in its original language>',
      `T: <natural, concise translation${sourceName ? ` from ${sourceName}` : ''} into ${targetName} (${targetLanguage})>`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    'Real-time video subtitle OCR and translator.',
    sourceHint,
    ignoreRule,
    `Transcribe the subtitle in "original" and translate naturally${sourceName ? ` from ${sourceName}` : ''} into ${targetName} (${targetLanguage}) in "translated".`,
    'If no subtitle is visible, reply strictly as JSON: {"has_text": false, "original": "", "translated": ""}.',
    'If a current on-screen subtitle is provided and this frame shows the same subtitle, reply strictly as JSON: {"unchanged": true}.',
    'Otherwise reply strictly as JSON: {"has_text": true, "original": "...", "translated": "..."}.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function buildVisionUserText(
  recentContext?: string[],
  currentSubtitle?: string,
): string {
  const active = currentSubtitle?.trim() ?? '';
  const activeKey = active ? normalizeSubtitleForCompare(active) : '';

  const contextLines = (recentContext ?? [])
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 && (!activeKey || normalizeSubtitleForCompare(line) !== activeKey),
    )
    .slice(-2);

  const parts: string[] = [];
  if (contextLines.length > 0) {
    parts.push(
      'Recent subtitles (context only; do not repeat unless shown):',
      ...contextLines.map((line) => `- ${line}`),
    );
  }
  if (active) {
    parts.push(`Current on-screen subtitle (reply ONLY SAME if still shown): ${active}`);
  }
  parts.push('Read the burned-in subtitle in this frame.');
  return parts.join('\n');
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

function normalizeSentinelCandidate(text: string): string {
  const stripped = stripOuterQuotes(text.trim())
    .replace(/^\[|\]$/g, '')
    .trim()
    .toUpperCase()
    .replace(/[.!?]+$/, '')
    .trim();
  return stripped;
}

function isUnchangedSentinel(text: string): boolean {
  const upper = normalizeSentinelCandidate(text);
  if (!upper) return false;
  return UNCHANGED_SENTINELS.includes(upper);
}

function isPotentialSentinel(text: string): boolean {
  const upper = normalizeSentinelCandidate(text);
  if (!upper) return true;
  return (
    EMPTY_SENTINELS.some((sentinel) => sentinel.startsWith(upper) || upper === sentinel) ||
    UNCHANGED_SENTINELS.some((sentinel) => sentinel.startsWith(upper) || upper === sentinel)
  );
}

function cleanStreamingFragment(raw: string): string {
  const unquoted = raw.replace(/^["'“]+/, '').replace(/["'”]+$/, '');
  const collapsed = unquoted.replace(/\s+/g, ' ').trim();
  if (!collapsed || isPotentialSentinel(collapsed)) {
    return '';
  }
  return cleanExtractedText(collapsed);
}

function extractCompletedJsonStringField(raw: string, keys: readonly string[]): string {
  for (const key of keys) {
    const pattern = new RegExp(`"${key}"\\s*:\\s*"`, 'i');
    const match = pattern.exec(raw);
    if (!match) continue;

    let i = match.index + match[0].length;
    let out = '';
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '\\') {
        if (i + 1 >= raw.length) return '';
        const next = raw[i + 1];
        if (next === 'n' || next === 't') {
          out += ' ';
          i += 2;
        } else if (next === '"' || next === '\\' || next === '/') {
          out += next;
          i += 2;
        } else if (next === 'u' && i + 5 < raw.length) {
          const code = Number.parseInt(raw.slice(i + 2, i + 6), 16);
          if (!Number.isNaN(code)) {
            out += String.fromCharCode(code);
            i += 6;
          } else {
            return '';
          }
        } else {
          return '';
        }
        continue;
      }
      if (ch === '"') {
        const cleaned = cleanExtractedText(out);
        if (cleaned && !isUnchangedSentinel(cleaned)) {
          return cleaned;
        }
        return '';
      }
      out += ch;
      i++;
    }
  }
  return '';
}

/**
 * Extracts completed burned-in source text (once line 1 / `"original"` completes) and safe
 * displayable preview text while a Vision API response is still streaming.
 * Suppresses sentinel prefixes (`NONE`, `SAME`), timestamps, source-only prefixes, and raw JSON.
 */
export function extractVisionStreamState(
  accumulated: string,
  mode: CaptionMode,
): VisionStreamState {
  const trimmed = accumulated.trimStart();
  if (!trimmed) return { completedSource: '', preview: '' };

  if (trimmed.startsWith('{') || trimmed.startsWith('```')) {
    if (
      /"has_?text"\s*:\s*false/i.test(trimmed) ||
      /"unchanged"\s*:\s*true/i.test(trimmed)
    ) {
      return { completedSource: '', preview: '' };
    }
    const completedSource = extractCompletedJsonStringField(trimmed, [
      'original',
      'cleaned',
      'subtitle',
      'text',
      'source',
    ]);
    const keys =
      mode === 'cleanup_only'
        ? ['original', 'cleaned', 'subtitle', 'text']
        : ['translated', 'translation', 'target'];
    const partialField = extractPartialJsonStringField(trimmed, keys);
    const preview =
      partialField && !isPotentialSentinel(partialField)
        ? cleanExtractedText(partialField)
        : '';
    return { completedSource, preview };
  }

  if (mode === 'cleanup_only') {
    const strippedLabel = trimmed.replace(SOURCE_LABEL_RE, '$1');
    return {
      completedSource: '',
      preview: cleanStreamingFragment(strippedLabel),
    };
  }

  // `translated_only` (and plain-text `bilingual`) uses `S: <source>\nT: <translation>`
  const rawLines = trimmed.split(/\r?\n/);

  let translationLineIdx = -1;
  let translationFirstText = '';
  for (let i = 0; i < rawLines.length; i++) {
    const match = rawLines[i].trimStart().match(TRANSLATION_LABEL_RE);
    if (match) {
      translationLineIdx = i;
      translationFirstText = match[1];
      break;
    }
  }

  if (translationLineIdx !== -1) {
    const sourceLines = rawLines
      .slice(0, translationLineIdx)
      .map((line, idx) => {
        const t = line.trim();
        if (idx === 0) {
          const m = t.match(SOURCE_LABEL_RE);
          return m ? m[1] : t;
        }
        return t;
      })
      .filter(Boolean);

    const rawSource = cleanExtractedText(sourceLines.join(' '));
    const completedSource = rawSource && !isUnchangedSentinel(rawSource) ? rawSource : '';

    const translationParts = [
      translationFirstText,
      ...rawLines.slice(translationLineIdx + 1),
    ];
    const preview = cleanStreamingFragment(translationParts.join(' '));
    return { completedSource, preview };
  }

  // If line 0 starts with `S:` (or partial `S`), wait for the `T:` line so we never
  // flash burned-in source text (including multi-line source text) as a translation preview.
  if (SOURCE_LABEL_RE.test(rawLines[0].trimStart())) {
    return { completedSource: '', preview: '' };
  }

  // Fallback for unlabeled 2-line output (`<source>\n<translation>`)
  if (rawLines.length >= 2) {
    const rawSource = cleanExtractedText(rawLines[0]);
    const completedSource = rawSource && !isUnchangedSentinel(rawSource) ? rawSource : '';
    const preview = cleanStreamingFragment(rawLines.slice(1).join(' '));
    return { completedSource, preview };
  }

  // Still on line 1 without `T:` label — wait for `\n` or `T:` to avoid flashing source/SAME/NONE
  return { completedSource: '', preview: '' };
}

/**
 * Extracts safe displayable preview text while a Vision API response is still streaming.
 * Suppresses sentinel prefixes (`N`, `NO`, `NONE`, `SAME`), source line `S:`, timestamps,
 * and raw JSON syntax.
 */
export function extractVisionStreamPreview(accumulated: string, mode: CaptionMode): string {
  return extractVisionStreamState(accumulated, mode).preview;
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
): { hasText: boolean; unchanged?: boolean; original: string; translated: string } {
  const stripped = stripCodeFences(content);
  if (!stripped) {
    return { hasText: false, original: '', translated: '' };
  }

  if (isUnchangedSentinel(stripped)) {
    return { hasText: true, unchanged: true, original: '', translated: '' };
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
    const explicitUnchanged = readBooleanField(parsed, [
      'unchanged',
      'is_same',
      'isSame',
      'same',
    ]);
    if (explicitUnchanged === true) {
      return { hasText: true, unchanged: true, original: '', translated: '' };
    }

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

    const rawOriginal = readStringField(parsed, ['original', 'cleaned', 'subtitle', 'text', 'source']);
    const rawTranslated = readStringField(parsed, ['translated', 'translation', 'target']);
    if (isUnchangedSentinel(rawOriginal) || isUnchangedSentinel(rawTranslated)) {
      return { hasText: true, unchanged: true, original: '', translated: '' };
    }

    const original = cleanExtractedText(rawOriginal);
    const translated = cleanExtractedText(rawTranslated);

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

  // Tagged `S: <source>\nT: <translation>` plain-text response
  const rawLines = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let hasTaggedLabels = false;
  let activeSection: 'none' | 'source' | 'translation' = 'none';
  const taggedSourceParts: string[] = [];
  const taggedTranslationParts: string[] = [];

  for (const line of rawLines) {
    const srcMatch = line.match(SOURCE_LABEL_RE);
    if (srcMatch) {
      hasTaggedLabels = true;
      activeSection = 'source';
      if (srcMatch[1].trim()) {
        taggedSourceParts.push(srcMatch[1].trim());
      }
      continue;
    }

    const trMatch = line.match(TRANSLATION_LABEL_RE);
    if (trMatch) {
      hasTaggedLabels = true;
      activeSection = 'translation';
      if (trMatch[1].trim()) {
        taggedTranslationParts.push(trMatch[1].trim());
      }
      continue;
    }

    if (activeSection === 'source') {
      taggedSourceParts.push(line);
    } else if (activeSection === 'translation') {
      taggedTranslationParts.push(line);
    }
  }

  if (hasTaggedLabels) {
    const joinedSource = taggedSourceParts.join(' ');
    const joinedTranslation = taggedTranslationParts.join(' ');
    if (isUnchangedSentinel(joinedSource) || isUnchangedSentinel(joinedTranslation)) {
      return { hasText: true, unchanged: true, original: '', translated: '' };
    }

    const original = cleanExtractedText(joinedSource);
    const translated = cleanExtractedText(joinedTranslation);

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
      translated: mode === 'translated_only' ? translated || original : translated,
    };
  }

  // Unlabeled plain-text response fallback
  const cleanedLines = rawLines
    .map((l) => cleanExtractedText(l))
    .filter(Boolean);

  if (cleanedLines.length === 0) {
    return { hasText: false, original: '', translated: '' };
  }

  if (cleanedLines.length === 1 && isUnchangedSentinel(cleanedLines[0])) {
    return { hasText: true, unchanged: true, original: '', translated: '' };
  }

  if (mode === 'cleanup_only') {
    return { hasText: true, original: cleanedLines.join(' '), translated: '' };
  }
  if (mode === 'translated_only') {
    if (cleanedLines.length >= 2) {
      return {
        hasText: true,
        original: cleanedLines[0],
        translated: cleanedLines.slice(1).join(' '),
      };
    }
    const text = cleanedLines[0];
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
        { type: 'text', text: buildVisionUserText(input.recentContext, input.currentSubtitle) },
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
  const maxTokens = input.mode === 'cleanup_only' ? 120 : 200;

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
      let emittedSource = '';
      rawContent = await readOpenAiChatStream(
        response,
        (accumulated) => {
          const state = extractVisionStreamState(accumulated, input.mode);
          if (state.completedSource && state.completedSource !== emittedSource) {
            emittedSource = state.completedSource;
            input.onSource?.(state.completedSource);
            if (controller.signal.aborted || input.signal?.aborted) {
              return;
            }
          }
          if (!input.onPartial) return;
          if (state.preview && state.preview !== lastPreview) {
            lastPreview = state.preview;
            input.onPartial(state.preview);
          }
        },
        controller.signal,
      );
    } else {
      const data = (await response.json()) as VisionChatCompletionResponse;
      rawContent = extractMessageContentString(data?.choices?.[0]?.message?.content);
    }

    if (input.signal?.aborted) {
      return { hasText: false, original: '', translated: '' };
    }

    if (!rawContent.trim()) {
      return { hasText: false, original: '', translated: '' };
    }

    const parsed = parseVisionResponseContent(rawContent, input.mode);
    return {
      hasText: parsed.hasText,
      ...(parsed.unchanged ? { unchanged: true } : {}),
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
