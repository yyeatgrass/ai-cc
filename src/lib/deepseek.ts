import type { CaptionMode, CaptionSource } from '../types/protocol';
import {
  DEEPSEEK_API_URL,
  DEEPSEEK_MODEL,
  getLanguagePromptName,
  getSourceLanguagePromptName,
} from './constants';

export interface DeepSeekProcessInput {
  rawTranscript: string;
  apiKey: string;
  mode: CaptionMode;
  targetLanguage: string;
  sourceLanguage?: string;
  inputSource?: CaptionSource;
  recentContext?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  endpoint?: string;
}

export interface DeepSeekProcessResult {
  cleanedOriginal: string;
  translated: string;
  isFallback: boolean;
  note?: string;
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

export function buildDeepSeekSystemPrompt(
  mode: CaptionMode,
  targetLanguage: string,
  sourceLanguage?: string,
  inputSource: CaptionSource = 'speech',
): string {
  const targetName = getLanguagePromptName(targetLanguage);
  const sourceName = getSourceLanguagePromptName(sourceLanguage);
  const sourceCode = sourceLanguage?.trim();
  const sourceHint =
    sourceName && sourceCode
      ? `The source language is ${sourceName} (${sourceCode}).`
      : undefined;

  const snippetDescription =
    inputSource === 'original_cc'
      ? 'closed-caption snippet'
      : 'raw speech-to-text snippet';

  if (mode === 'cleanup_only') {
    return [
      'You are a real-time closed-caption editor.',
      sourceHint,
      inputSource === 'original_cc'
        ? `Clean up the ${snippetDescription} by normalizing punctuation, casing, and line breaks while preserving the original meaning and original language.`
        : `Clean up the ${snippetDescription} by fixing punctuation, casing, and obvious ASR typos while preserving the original meaning and original language.`,
      'Do not translate or add commentary. Do not repeat prior context.',
      'Respond strictly as a JSON object with a single key: {"cleaned": "..."}.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (mode === 'translated_only') {
    return [
      'You are a real-time video subtitle translator.',
      sourceHint,
      inputSource === 'original_cc'
        ? `Translate the ${snippetDescription}${sourceName ? ` from ${sourceName}` : ''} naturally and concisely into ${targetName} (${targetLanguage}).`
        : `Clean up any ASR errors in the ${snippetDescription} mentally and translate it${sourceName ? ` from ${sourceName}` : ''} naturally and concisely into ${targetName} (${targetLanguage}).`,
      'Do not include explanations or repeat prior context.',
      'Respond strictly as a JSON object with a single key: {"translated": "..."}.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  return [
    'You are a real-time bilingual closed-caption editor and translator.',
    sourceHint,
    inputSource === 'original_cc'
      ? `1) Clean up the ${snippetDescription} by normalizing punctuation and casing in its original language.`
      : `1) Clean up the ${snippetDescription} by fixing punctuation, casing, and obvious ASR errors in its original language.`,
    `2) Translate the cleaned snippet${sourceName ? ` from ${sourceName}` : ''} naturally and concisely into ${targetName} (${targetLanguage}).`,
    'Do not repeat prior context and do not add commentary.',
    'Respond strictly as a JSON object with exactly two keys: {"cleaned": "...", "translated": "..."}.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function buildDeepSeekUserPrompt(rawTranscript: string, recentContext?: string[]): string {
  const trimmed = rawTranscript.trim();
  if (!recentContext || recentContext.length === 0) {
    return `Current transcript:\n${trimmed}`;
  }

  const contextLines = recentContext
    .slice(-2)
    .map((line) => line.trim())
    .filter(Boolean);

  if (contextLines.length === 0) {
    return `Current transcript:\n${trimmed}`;
  }

  return [
    'Previous captions (for continuity only — do NOT repeat them):',
    ...contextLines.map((line) => `- ${line}`),
    '',
    'Current transcript:',
    trimmed,
  ].join('\n');
}

function stripCodeFences(content: string): string {
  const trimmed = content.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

/**
 * Parses DeepSeek's JSON content resiliently, tolerating markdown fences,
 * alternate key names, or plain text fallback responses.
 */
export function parseDeepSeekContent(
  content: string,
  mode: CaptionMode,
  rawTranscript: string,
): { cleanedOriginal: string; translated: string } {
  const fallbackRaw = rawTranscript.trim();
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
    // Attempt extracting the first JSON object substring if wrapped in prose.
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

  // Plain-text fallback when model ignores JSON formatting
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.trim())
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

/**
 * Calls DeepSeek Chat Completions to clean up and/or translate a caption or Whisper transcript.
 * Always degrades gracefully to the original text with a subtle status note
 * when the API key is missing or when any network/API error occurs.
 */
export async function processTranscriptWithDeepSeek(
  input: DeepSeekProcessInput,
): Promise<DeepSeekProcessResult> {
  const raw = input.rawTranscript.trim();
  if (!raw) {
    return { cleanedOriginal: '', translated: '', isFallback: false };
  }

  const inputSource = input.inputSource ?? 'speech';
  const fallbackLabel = inputSource === 'original_cc' ? 'Original CC' : 'Raw transcript';

  const apiKey = input.apiKey.trim();
  if (!apiKey) {
    return {
      cleanedOriginal: raw,
      translated: '',
      isFallback: true,
      note: `${fallbackLabel} (no DeepSeek API key)`,
    };
  }

  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 12_000;
  const endpoint = input.endpoint ?? DEEPSEEK_API_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: buildDeepSeekSystemPrompt(
              input.mode,
              input.targetLanguage,
              input.sourceLanguage,
              inputSource,
            ),
          },
          {
            role: 'user',
            content: buildDeepSeekUserPrompt(raw, input.recentContext),
          },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const errBody = (await response.json()) as DeepSeekChatCompletionResponse;
        if (errBody?.error?.message) {
          detail = `${response.status}: ${errBody.error.message}`;
        }
      } catch {
        // Ignore non-JSON error body
      }
      return {
        cleanedOriginal: raw,
        translated: '',
        isFallback: true,
        note: `${fallbackLabel} (DeepSeek ${detail})`,
      };
    }

    const data = (await response.json()) as DeepSeekChatCompletionResponse;
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      return {
        cleanedOriginal: raw,
        translated: '',
        isFallback: true,
        note: `${fallbackLabel} (empty DeepSeek response)`,
      };
    }

    const parsed = parseDeepSeekContent(content, input.mode, raw);
    return {
      cleanedOriginal: parsed.cleanedOriginal,
      translated: parsed.translated,
      isFallback: false,
    };
  } catch (err) {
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
      note: `${fallbackLabel} (DeepSeek ${reason})`,
    };
  } finally {
    clearTimeout(timer);
  }
}
