import { describe, expect, it, vi } from 'vitest';
import { DEEPSEEK_API_URL, DEEPSEEK_MODEL } from '../src/lib/constants';
import {
  buildDeepSeekSystemPrompt,
  buildDeepSeekUserPrompt,
  parseDeepSeekContent,
  processCaptionWithDeepSeek,
  resolveNativeCcTranslator,
} from '../src/lib/deepseek';

describe('resolveNativeCcTranslator', () => {
  it('uses unified DeepSeek provider config when configured', () => {
    const resolved = resolveNativeCcTranslator({
      visionProvider: 'deepseek',
      visionApiKey: 'sk-deepseek',
      visionEndpoint: DEEPSEEK_API_URL,
      visionModel: 'deepseek-flash',
    });
    expect(resolved).toEqual({
      apiKey: 'sk-deepseek',
      endpoint: DEEPSEEK_API_URL,
      model: 'deepseek-flash',
      providerLabel: 'DeepSeek',
      allowEmptyKey: false,
    });
  });

  it('uses unified OpenAI or local custom provider config cleanly', () => {
    const resolved = resolveNativeCcTranslator({
      visionProvider: 'openai',
      visionApiKey: 'sk-vision-only',
      visionEndpoint: 'https://api.openai.com/v1/chat/completions',
      visionModel: 'gpt-4o-mini',
    });
    expect(resolved).toEqual({
      apiKey: 'sk-vision-only',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      providerLabel: 'OpenAI',
      allowEmptyKey: false,
    });

    const local = resolveNativeCcTranslator({
      visionProvider: 'custom',
      visionApiKey: '',
      visionEndpoint: 'http://localhost:11434/v1/chat/completions',
      visionModel: 'qwen2.5vl:7b',
    });
    expect(local.allowEmptyKey).toBe(true);
    expect(local.providerLabel).toBe('API');
  });
});

describe('DeepSeek prompt builders & response parser', () => {
  it('builds mode-specific system prompts and includes sourceLanguage when specified', () => {
    expect(buildDeepSeekSystemPrompt('bilingual', 'zh-CN')).toContain('Simplified Chinese');
    expect(buildDeepSeekSystemPrompt('bilingual', 'zh-CN')).toContain('"translated"');
    expect(buildDeepSeekSystemPrompt('bilingual', 'zh-CN')).toContain('closed-caption snippet');
    expect(buildDeepSeekSystemPrompt('translated_only', 'ja')).toContain('Japanese');
    expect(buildDeepSeekSystemPrompt('cleanup_only', 'zh-CN')).toContain('cleaned caption text');

    const withSource = buildDeepSeekSystemPrompt('bilingual', 'zh-CN', 'ja');
    expect(withSource).toContain('Japanese (ja)');
    expect(withSource).toContain('from Japanese');
    expect(withSource).toContain('closed-caption snippet');

    const autoSource = buildDeepSeekSystemPrompt('bilingual', 'zh-CN', 'auto');
    expect(autoSource).not.toContain('Auto-detect');
  });

  it('includes up to 2 lines of rolling context in user prompt', () => {
    const prompt = buildDeepSeekUserPrompt('and then we deploy it', [
      'first line',
      'second line',
      'third line',
    ]);
    expect(prompt).not.toContain('first line');
    expect(prompt).toContain('- second line');
    expect(prompt).toContain('- third line');
    expect(prompt).toContain('and then we deploy it');
  });

  it('parses valid JSON, fenced JSON, and plain-text fallbacks', () => {
    const clean = parseDeepSeekContent(
      '{"cleaned":"Hello, world!","translated":"你好，世界！"}',
      'bilingual',
      'hello world',
    );
    expect(clean).toEqual({ cleanedOriginal: 'Hello, world!', translated: '你好，世界！' });

    const fenced = parseDeepSeekContent(
      '```json\n{"cleaned": "Good morning.", "translated": "早上好。"}\n```',
      'bilingual',
      'good morning',
    );
    expect(fenced).toEqual({ cleanedOriginal: 'Good morning.', translated: '早上好。' });

    const plainBilingual = parseDeepSeekContent(
      'Welcome back everyone.\n欢迎大家回来。',
      'bilingual',
      'welcome back everyone',
    );
    expect(plainBilingual).toEqual({
      cleanedOriginal: 'Welcome back everyone.',
      translated: '欢迎大家回来。',
    });

    const translatedOnly = parseDeepSeekContent(
      '{"translated":"这是测试。"}',
      'translated_only',
      'this is a test',
    );
    expect(translatedOnly.translated).toBe('这是测试。');

    const cleanupOnly = parseDeepSeekContent(
      '{"cleaned":"This is a test."}',
      'cleanup_only',
      'this is a test',
    );
    expect(cleanupOnly).toEqual({ cleanedOriginal: 'This is a test.', translated: '' });
  });
});

describe('processCaptionWithDeepSeek', () => {
  it('gracefully falls back to native caption when API key is missing', async () => {
    const fetchSpy = vi.fn();
    const res = await processCaptionWithDeepSeek({
      rawText: 'hello from native captions',
      apiKey: '   ',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.isFallback).toBe(true);
    expect(res.cleanedOriginal).toBe('hello from native captions');
    expect(res.note).toBe('Native CC (no DeepSeek API key)');
  });

  it('sends expected DeepSeek chat/completions payload and parses bilingual output', async () => {
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  cleaned: 'Welcome to the demo!',
                  translated: '欢迎观看演示！',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await processCaptionWithDeepSeek({
      rawText: 'welcome to the demo',
      apiKey: 'sk-test-key',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      recentContext: ['Previous sentence.'],
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(DEEPSEEK_API_URL);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test-key');

    const body = JSON.parse(init.body as string);
    expect(body.model).toBe(DEEPSEEK_MODEL);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages).toHaveLength(2);

    expect(res).toEqual({
      cleanedOriginal: 'Welcome to the demo!',
      translated: '欢迎观看演示！',
      isFallback: false,
    });
  });

  it('supports Vision API text fallback with custom endpoint and model', async () => {
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  cleaned: 'こんにちは、みなさん。',
                  translated: '大家好。',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await processCaptionWithDeepSeek({
      rawText: 'こんにちは、みなさん。',
      apiKey: 'sk-vision',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      providerLabel: 'Vision API',
      mode: 'bilingual',
      sourceLanguage: 'ja',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('gpt-4o-mini');
    expect(body.messages[0].content).toContain('Japanese (ja)');
    expect(res.translated).toBe('大家好。');
  });

  it('gracefully falls back on HTTP errors with status details', async () => {
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: { message: 'Invalid API key' } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await processCaptionWithDeepSeek({
      rawText: 'testing fallback',
      apiKey: 'sk-bad',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(res.isFallback).toBe(true);
    expect(res.cleanedOriginal).toBe('testing fallback');
    expect(res.note).toContain('Native CC');
    expect(res.note).toContain('401');
    expect(res.note).toContain('Invalid API key');
  });

  it('gracefully falls back on network failure without throwing', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('Failed to fetch');
    });

    const res = await processCaptionWithDeepSeek({
      rawText: 'offline caption line',
      apiKey: 'sk-test',
      mode: 'translated_only',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(res.isFallback).toBe(true);
    expect(res.cleanedOriginal).toBe('offline caption line');
    expect(res.note).toContain('Native CC');
    expect(res.note).toContain('Failed to fetch');
  });

  it('streams Native CC translated_only responses incrementally via SSE onPartial', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"欢迎"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"观看演示！"}}]}\n\n',
      'data: [DONE]\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });

    const fetchSpy = vi.fn(async () => {
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

    const partials: string[] = [];
    const res = await processCaptionWithDeepSeek({
      rawText: 'welcome to the demo',
      apiKey: 'sk-test',
      mode: 'translated_only',
      targetLanguage: 'zh-CN',
      onPartial: (p) => partials.push(p),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.stream).toBe(true);
    expect(body.temperature).toBe(0);
    expect(body.response_format).toBeUndefined();
    expect(partials).toEqual(['欢迎', '欢迎观看演示！']);
    expect(res).toEqual({
      cleanedOriginal: 'welcome to the demo',
      translated: '欢迎观看演示！',
      isFallback: false,
    });
  });
});
