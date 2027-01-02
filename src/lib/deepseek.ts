import type { CaptionMode, ExtensionSettings } from '../types/protocol';
import {
  DEEPSEEK_API_URL,
  DEEPSEEK_MODEL,
  getLanguagePromptName,
  getSourceLanguagePromptName,
  getVisionProviderPreset,
} from './constants';
import {
  extractPartialJsonStringField,
  isEventStreamResponse,
  readOpenAiChatStream,
  shouldRetryWithoutStream,
} from './sse';
import { hasUsableVisionConfig, isLocalVisionEndpoint } from './vision';

export interface DeepSeekProcessInput {
  rawText: string;
  apiKey: string;
  mode: CaptionMode;
  targetLanguage: string;
  sourceLanguage?: string;
  recentContext?: string[];
  stream?: boolean;
  onPartial?: (partialText: string) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
  model?: string;
  providerLabel?: string;
  allowEmptyKey?: boolean;
}

export interface DeepSeekProcessResult {
  cleanedOriginal: string;
  translated: string;
  isFallback: boolean;
  note?: string;
}

export interface ResolvedTextTranslator {
  apiKey: string;
  endpoint: string;
  model: string;
  providerLabel: string;
  allowEmptyKey: boolean;
}

interface DeepSeekChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
  };
}

/**
 * Resolves the unified configured API provider for Native CC text-only translation.
 */
export function resolveNativeCcTranslator(
  settings: Pick<
    ExtensionSettings,
    'visionProvider' | 'visionApiKey' | 'visionEndpoint' | 'visionModel'
  >,
): ResolvedTextTranslator {
  const presetLabel =
    settings.visionProvider === 'custom'
      ? 'API'
      : getVisionProviderPreset(settings.visionProvider).label;

  const visionCheck = hasUsableVisionConfig(settings);
  if (visionCheck.ok) {
    const endpoint = settings.visionEndpoint.trim();
    return {
      apiKey: settings.visionApiKey.trim(),
      endpoint,
      model: settings.visionModel.trim(),
      providerLabel: presetLabel,
      allowEmptyKey: isLocalVisionEndpoint(endpoint),
    };
  }

  return {
    apiKey: '',
    endpoint: settings.visionEndpoint.trim() || DEEPSEEK_API_URL,
    model: settings.visionModel.trim() || DEEPSEEK_MODEL,
    providerLabel: presetLabel,
    allowEmptyKey: false,
  };
}

export function buildDeepSeekSystemPrompt(
  mode: CaptionMode,
  targetLanguage: string,
  sourceLanguage?: string,
): string {
  const targetName = getLanguagePromptName(targetLanguage);
  const sourceName = getSourceLanguagePromptName(sourceLanguage);
  const sourceCode = sourceLanguage?.trim();
  const sourceHint =
    sourceName && sourceCode
      ? `Source language: ${sourceName} (${sourceCode}).`
      : undefined;

  if (mode === 'cleanup_only') {
    return [
      'Real-time closed-caption editor.',
      sourceHint,
      'Clean punctuation, casing, and spacing of the closed-caption snippet in its original language.',
      'Reply ONLY with the cleaned caption text (no translation, no JSON, no quotes, no commentary).',
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (mode === 'translated_only') {
    return [
      'Real-time video subtitle translator.',
      sourceHint,
      `Translate the closed-caption snippet${sourceName ? ` from ${sourceName}` : ''} naturally and concisely into ${targetName} (${targetLanguage}).`,
      'Reply ONLY with the translation (no original text, no JSON, no quotes, no commentary).',
    ]
      .filter(Boolean)
      .join(' ');
  }

  return [
    'Real-time bilingual closed-caption editor and translator.',
    sourceHint,
    `Clean the closed-caption snippet in "cleaned" and translate it naturally${sourceName ? ` from ${sourceName}` : ''} into ${targetName} (${targetLanguage}) in "translated".`,
    'Reply strictly as JSON: {"cleaned": "...", "translated": "..."}.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function buildDeepSeekUserPrompt(rawText: string, recentContext?: string[]): string {
  const trimmed = rawText.trim();
  if (!recentContext || recentContext.length === 0) {
    return `Current caption:\n${trimmed}`;
  }

  const contextLines = recentContext
    .slice(-2)
    .map((line) => line.trim())
    .filter(Boolean);

  if (contextLines.length === 0) {
    return `Current caption:\n${trimmed}`;
  }

  return [
    'Previous captions (context only; do not repeat):',
    ...contextLines.map((line) => `- ${line}`),
    '',
    'Current caption:',
    trimmed,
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

function extractTextStreamPreview(accumulated: string, mode: CaptionMode): string {
  const trimmed = accumulated.trimStart();
  if (!trimmed) return '';

  if (trimmed.startsWith('{') || trimmed.startsWith('```')) {
    const keys =
      mode === 'cleanup_only'
        ? ['cleaned', 'original', 'text']
        : ['translated', 'translation', 'target'];
    return extractPartialJsonStringField(trimmed, keys);
  }

  return trimmed.replace(/^["'“]+/, '').replace(/["'”]+$/, '').replace(/\s+/g, ' ').trim();
}

/**
 * Parses Chat Completions content resiliently, supporting direct plain text,
 * strict JSON, markdown-fenced JSON, and alternate key names.
 */
export function parseDeepSeekContent(
  content: string,
  mode: CaptionMode,
  rawText: string,
): { cleanedOriginal: string; translated: string } {
  const fallbackRaw = rawText.trim();
  const stripped = stripCodeFences(content);

  if (!stripped) {
    return { cleanedOriginal: fallbackRaw, translated: '' };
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
    const cleaned = readStringField(parsed, ['cleaned', 'original', 'source', 'text']);
    const translated = readStringField(parsed, ['translated', 'translation', 'target']);

    if (mode === 'cleanup_only') {
      return {
        cleanedOriginal: cleaned || translated || fallbackRaw,
        translated: '',
      };
    }

    if (mode === 'translated_only') {
      return {
        cleanedOriginal: cleaned || fallbackRaw,
        translated: translated || cleaned || fallbackRaw,
      };
    }

    return {
      cleanedOriginal: cleaned || fallbackRaw,
      translated: translated || '',
    };
  }

  // Direct plain-text response (primary path for translated_only and cleanup_only)
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => stripOuterQuotes(l))
    .filter(Boolean);

  if (mode === 'cleanup_only') {
    return { cleanedOriginal: lines.join(' ') || fallbackRaw, translated: '' };
  }
  if (mode === 'translated_only') {
    return { cleanedOriginal: fallbackRaw, translated: lines.join(' ') || fallbackRaw };
  }
  if (lines.length >= 2) {
    return { cleanedOriginal: lines[0], translated: lines.slice(1).join(' ') };
  }
  return { cleanedOriginal: fallbackRaw, translated: lines[0] || '' };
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

function shouldRetryWithoutResponseFormat(status: number, detail: string): boolean {
  if (status !== 400) return false;
  const lower = detail.toLowerCase();
  return lower.includes('response_format') || lower.includes('json_object');
}

/**
 * Calls the configured OpenAI-compatible Chat Completions API (with SSE streaming for
 * lowest time-to-first-token) to clean up and/or translate a native caption.
 * Always degrades gracefully to the original caption text on missing key or errors.
 */
export async function processCaptionWithDeepSeek(
  input: DeepSeekProcessInput,
): Promise<DeepSeekProcessResult> {
  const raw = input.rawText.trim();
  if (!raw) {
    return { cleanedOriginal: '', translated: '', isFallback: false };
  }

  const providerLabel = input.providerLabel ?? 'DeepSeek';
  const apiKey = input.apiKey.trim();
  if (!apiKey && !input.allowEmptyKey) {
    return {
      cleanedOriginal: raw,
      translated: '',
      isFallback: true,
      note: `Native CC (no ${providerLabel} API key)`,
    };
  }

  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 10_000;
  const endpoint = input.endpoint ?? DEEPSEEK_API_URL;
  const model = input.model ?? DEEPSEEK_MODEL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const onExternalAbort = (): void => {
    controller.abort();
  };
  if (input.signal) {
    if (input.signal.aborted) {
      clearTimeout(timer);
      return { cleanedOriginal: raw, translated: '', isFallback: false };
    }
    input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const messages = [
    {
      role: 'system',
      content: buildDeepSeekSystemPrompt(
        input.mode,
        input.targetLanguage,
        input.sourceLanguage,
      ),
    },
    {
      role: 'user',
      content: buildDeepSeekUserPrompt(raw, input.recentContext),
    },
  ];

  const wantsJsonFormat = input.mode === 'bilingual';
  const wantsStream = input.stream !== false;
  const maxTokens = input.mode === 'bilingual' ? 200 : 140;

  const sendRequest = (opts: { includeResponseFormat: boolean; stream: boolean }) => {
    const body: Record<string, unknown> = {
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages,
    };
    if (opts.includeResponseFormat) {
      body.response_format = { type: 'json_object' };
    }
    if (opts.stream) {
      body.stream = true;
    }
    return fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  };

  try {
    let includeResponseFormat = wantsJsonFormat;
    let useStream = wantsStream;
    let response = await sendRequest({ includeResponseFormat, stream: useStream });

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      let rawErrText = '';
      try {
        rawErrText = await response.text();
        const errBody = JSON.parse(rawErrText) as DeepSeekChatCompletionResponse;
        if (errBody?.error?.message) {
          detail = `${response.status}: ${errBody.error.message}`;
        }
      } catch {
        // Ignore non-JSON error body
      }

      const combinedErr = `${detail} ${rawErrText}`;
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
            const retryErr = (await response.json()) as DeepSeekChatCompletionResponse;
            if (retryErr?.error?.message) {
              retryDetail = `${response.status}: ${retryErr.error.message}`;
            }
          } catch {
            // Ignore
          }
          return {
            cleanedOriginal: raw,
            translated: '',
            isFallback: true,
            note: `Native CC (${providerLabel} ${retryDetail})`,
          };
        }
      } else {
        return {
          cleanedOriginal: raw,
          translated: '',
          isFallback: true,
          note: `Native CC (${providerLabel} ${detail})`,
        };
      }
    }

    let content = '';
    if (isEventStreamResponse(response)) {
      let lastPreview = '';
      content = await readOpenAiChatStream(response, (accumulated) => {
        if (!input.onPartial) return;
        const preview = extractTextStreamPreview(accumulated, input.mode);
        if (preview && preview !== lastPreview) {
          lastPreview = preview;
          input.onPartial(preview);
        }
      });
    } else {
      const data = (await response.json()) as DeepSeekChatCompletionResponse;
      content = data?.choices?.[0]?.message?.content ?? '';
    }

    if (typeof content !== 'string' || !content.trim()) {
      return {
        cleanedOriginal: raw,
        translated: '',
        isFallback: true,
        note: `Native CC (empty ${providerLabel} response)`,
      };
    }

    const parsed = parseDeepSeekContent(content, input.mode, raw);
    return {
      cleanedOriginal: parsed.cleanedOriginal,
      translated: parsed.translated,
      isFallback: false,
    };
  } catch (err) {
    if (input.signal?.aborted) {
      return { cleanedOriginal: raw, translated: '', isFallback: false };
    }
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const reason = isAbort
      ? 'timeout'
      : err instanceof Error
        ? err.message
        : 'network error';
    return {
      cleanedOriginal: raw,
      translated: '',
      isFallback: true,
      note: `Native CC (${providerLabel} ${reason})`,
    };
  } finally {
    clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
