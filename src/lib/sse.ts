export function isEventStreamResponse(response: Response): boolean {
  const contentType = response.headers.get('content-type') ?? '';
  return contentType.toLowerCase().includes('text/event-stream');
}

export function extractDeltaContent(
  raw: string | Array<{ type?: string; text?: string }> | null | undefined,
): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('');
  }
  return '';
}

interface StreamChunkPayload {
  choices?: Array<{
    delta?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
    };
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
    };
  }>;
}

/**
 * Reads an OpenAI-compatible `text/event-stream` chat completion response,
 * emitting accumulated content incrementally via `onAccumulated`.
 */
export async function readOpenAiChatStream(
  response: Response,
  onAccumulated?: (accumulated: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';
  let doneStream = false;

  const processLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':') || !line.startsWith('data:')) {
      return;
    }

    const payloadText = line.slice(5).trim();
    if (!payloadText) return;
    if (payloadText === '[DONE]') {
      doneStream = true;
      return;
    }

    try {
      const parsed = JSON.parse(payloadText) as StreamChunkPayload;
      const choice = parsed.choices?.[0];
      const delta = extractDeltaContent(choice?.delta?.content ?? choice?.message?.content);
      if (delta) {
        accumulated += delta;
        onAccumulated?.(accumulated);
      }
    } catch {
      // Ignore partial/non-JSON keepalive frames
    }
  };

  try {
    while (!doneStream && !signal?.aborted) {
      const { value, done } = await reader.read();
      if (done || signal?.aborted) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIndex = buffer.indexOf('\n');
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        processLine(line);
        if (doneStream || signal?.aborted) break;
        nlIndex = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (!doneStream && !signal?.aborted && buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) {
        processLine(line);
        if (doneStream || signal?.aborted) break;
      }
    }
  } finally {
    if (signal?.aborted) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel failures
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore release failures
    }
  }

  return accumulated;
}

/**
 * Best-effort extraction of an in-progress JSON string field (e.g. `"translated": "你好...`)
 * while a JSON object is still streaming in.
 */
export function extractPartialJsonStringField(raw: string, keys: readonly string[]): string {
  for (const key of keys) {
    const pattern = new RegExp(`"${key}"\\s*:\\s*"`, 'i');
    const match = pattern.exec(raw);
    if (!match) continue;

    let i = match.index + match[0].length;
    let out = '';
    while (i < raw.length) {
      const ch = raw[i];
      if (ch === '\\') {
        if (i + 1 >= raw.length) break;
        const next = raw[i + 1];
        if (next === 'n') {
          out += ' ';
          i += 2;
        } else if (next === 't') {
          out += ' ';
          i += 2;
        } else if (next === '"' || next === '\\' || next === '/') {
          out += next;
          i += 2;
        } else if (next === 'u' && i + 5 < raw.length) {
          const hex = raw.slice(i + 2, i + 6);
          const code = Number.parseInt(hex, 16);
          if (!Number.isNaN(code)) {
            out += String.fromCharCode(code);
            i += 6;
          } else {
            break;
          }
        } else {
          break;
        }
        continue;
      }
      if (ch === '"') {
        break;
      }
      out += ch;
      i++;
    }

    const normalized = out.replace(/\s+/g, ' ').trim();
    if (normalized) {
      return normalized;
    }
  }

  return '';
}

export function shouldRetryWithoutStream(status: number, detail: string): boolean {
  if (status !== 400) return false;
  const lower = detail.toLowerCase();
  return lower.includes('stream');
}
