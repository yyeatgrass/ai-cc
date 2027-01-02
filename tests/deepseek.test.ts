import { describe, expect, it, vi } from 'vitest';
import { DEEPSEEK_API_URL, DEEPSEEK_MODEL } from '../src/lib/constants';
import {
  buildDeepSeekSystemPrompt,
  buildDeepSeekUserPrompt,
  parseDeepSeekContent,
  processCaptionWithDeepSeek,
} from '../src/lib/deepseek';

describe('DeepSeek prompt builders & response parser', () => {
  it('builds mode-specific system prompts and includes sourceLanguage & OCR guidance when specified', () => {
    expect(buildDeepSeekSystemPrompt('bilingual', 'zh-CN')).toContain('Simplified Chinese');
    expect(buildDeepSeekSystemPrompt('bilingual', 'zh-CN')).toContain('"translated"');
    expect(buildDeepSeekSystemPrompt('bilingual', 'zh-CN')).toContain('closed-caption snippet');
    expect(buildDeepSeekSystemPrompt('translated_only', 'ja')).toContain('Japanese');
    expect(buildDeepSeekSystemPrompt('cleanup_only', 'zh-CN')).toContain('"cleaned"');

    const withSource = buildDeepSeekSystemPrompt('bilingual', 'zh-CN', 'ja');
    expect(withSource).toContain('Japanese (ja)');
    expect(withSource).toContain('from Japanese');
    expect(withSource).not.toContain('local OCR');

    const withOcr = buildDeepSeekSystemPrompt('bilingual', 'zh-CN', 'ja', 'video_ocr');
    expect(withOcr).toContain('local OCR');
    expect(withOcr).toContain('OCR typos');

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
  it('gracefully falls back with source-appropriate label when API key is missing', async () => {
    const fetchSpy = vi.fn();
    const nativeRes = await processCaptionWithDeepSeek({
      rawText: 'hello from native captions',
      apiKey: '   ',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(nativeRes.isFallback).toBe(true);
    expect(nativeRes.cleanedOriginal).toBe('hello from native captions');
    expect(nativeRes.note).toBe('Native CC (no DeepSeek API key)');

    const ocrRes = await processCaptionWithDeepSeek({
      rawText: 'なかなか通えない状況の方、いらっしゃると思います',
      apiKey: '',
      mode: 'bilingual',
      sourceLanguage: 'ja',
      targetLanguage: 'zh-CN',
      inputSource: 'video_ocr',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(ocrRes.isFallback).toBe(true);
    expect(ocrRes.note).toBe('Video OCR (no DeepSeek API key)');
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

  it('includes sourceLanguage and OCR typo correction hint for video_ocr requests', async () => {
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  cleaned: 'なかなか通えない状況の方、いらっしゃると思います',
                  translated: '我想应该有不少朋友因为各种原因很难经常来上课。',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await processCaptionWithDeepSeek({
      rawText: 'なかなか通えない状況の方、いらっしゃると時います',
      apiKey: 'sk-test-key',
      mode: 'bilingual',
      sourceLanguage: 'ja',
      targetLanguage: 'zh-CN',
      inputSource: 'video_ocr',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.messages[0].content).toContain('Japanese (ja)');
    expect(body.messages[0].content).toContain('local OCR');
    expect(res.cleanedOriginal).toBe('なかなか通えない状況の方、いらっしゃると思います');
    expect(res.translated).toBe('我想应该有不少朋友因为各种原因很难经常来上课。');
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
      inputSource: 'video_ocr',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(res.isFallback).toBe(true);
    expect(res.cleanedOriginal).toBe('offline caption line');
    expect(res.note).toContain('Video OCR');
    expect(res.note).toContain('Failed to fetch');
  });
});
