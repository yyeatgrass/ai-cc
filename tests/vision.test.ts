import { describe, expect, it, vi } from 'vitest';
import { formatCaptionPayload } from '../src/lib/captions';
import {
  DEFAULT_SETTINGS,
  STATUS_VISION_MISSING_KEY,
  VISION_PROVIDERS,
  getVisionProviderPreset,
} from '../src/lib/constants';
import {
  buildVisionSystemPrompt,
  buildVisionUserText,
  extractAndTranslateVideoFrame,
  extractVisionStreamPreview,
  extractVisionStreamState,
  hasUsableVisionConfig,
  isLocalVisionEndpoint,
  parseVisionResponseContent,
  resolveVisionDisplayMode,
} from '../src/lib/vision';

describe('Vision API provider presets & config checks', () => {
  it('provides all expected OpenAI-compatible provider presets with DeepSeek first', () => {
    const ids = VISION_PROVIDERS.map((p) => p.id);
    expect(ids).toEqual([
      'deepseek',
      'openai',
      'gemini',
      'openrouter',
      'dashscope',
      'siliconflow',
      'custom',
    ]);
    expect(getVisionProviderPreset('deepseek').endpoint).toBe(
      'https://api.deepseek.com/chat/completions',
    );
    expect(getVisionProviderPreset('deepseek').defaultModel).toBe('deepseek-flash');
    expect(getVisionProviderPreset('openai').endpoint).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(getVisionProviderPreset('gemini').defaultModel).toBe('gemini-2.5-flash');
    expect(getVisionProviderPreset('dashscope').defaultModel).toBe('qwen-vl-plus');
    expect(getVisionProviderPreset('siliconflow').defaultModel).toBe(
      'Qwen/Qwen2.5-VL-7B-Instruct',
    );
  });

  it('requires API key for remote HTTPS providers but allows empty key for localhost/127.0.0.1', () => {
    expect(isLocalVisionEndpoint('http://localhost:11434/v1/chat/completions')).toBe(true);
    expect(isLocalVisionEndpoint('http://127.0.0.1:8000/v1/chat/completions')).toBe(true);
    expect(isLocalVisionEndpoint('https://api.openai.com/v1/chat/completions')).toBe(false);

    const missingKey = hasUsableVisionConfig({
      visionApiKey: '',
      visionEndpoint: 'https://api.openai.com/v1/chat/completions',
      visionModel: 'gpt-4o-mini',
    });
    expect(missingKey.ok).toBe(false);
    expect(missingKey.isMissingKey).toBe(true);
    expect(missingKey.reason).toBe(STATUS_VISION_MISSING_KEY);

    const localOllama = hasUsableVisionConfig({
      visionApiKey: '',
      visionEndpoint: 'http://localhost:11434/v1/chat/completions',
      visionModel: 'qwen2.5vl:7b',
    });
    expect(localOllama.ok).toBe(true);
  });

  it('defaults to translated_only and omits redundant burned-in source line in Vision display mode', () => {
    expect(DEFAULT_SETTINGS.captionMode).toBe('translated_only');
    expect(resolveVisionDisplayMode('bilingual')).toBe('translated_only');
    expect(resolveVisionDisplayMode('translated_only')).toBe('translated_only');
    expect(resolveVisionDisplayMode('cleanup_only')).toBe('cleanup_only');

    const payload = formatCaptionPayload({
      id: 1,
      timestamp: 1000,
      mode: resolveVisionDisplayMode('bilingual'),
      rawText: '自分に合った早さで練習してみてください',
      processed: {
        cleanedOriginal: '自分に合った早さで練習してみてください',
        translated: '请按照适合自己的速度来练习',
        isFallback: false,
      },
    });
    expect(payload.primaryText).toBe('请按照适合自己的速度来练习');
    expect(payload.secondaryText).toBeUndefined();
  });
});

describe('Vision prompt builders & resilient response parser', () => {
  it('builds mode-specific prompts honoring sourceLanguage and ignoring timestamps/UI', () => {
    const bilingual = buildVisionSystemPrompt('bilingual', 'zh-CN', 'ja');
    expect(bilingual).toContain('Japanese (ja)');
    expect(bilingual).toContain('Simplified Chinese (zh-CN)');
    expect(bilingual).toContain('timestamps');
    expect(bilingual).toContain('has_text');

    const cleanup = buildVisionSystemPrompt('cleanup_only', 'zh-CN', 'auto');
    expect(cleanup).not.toContain('Auto-detect');
    expect(cleanup).toContain('without translating');
    expect(cleanup).toContain('NONE');

    const translatedOnly = buildVisionSystemPrompt('translated_only', 'en', 'ja');
    expect(translatedOnly).toContain('English (en)');
    expect(translatedOnly).toContain('from Japanese');
    expect(translatedOnly).toContain('S:');
    expect(translatedOnly).toContain('T:');
    expect(translatedOnly).toContain('SAME');
    expect(translatedOnly).toContain('NONE');
  });

  it('extracts safe streaming previews without flashing NONE, SAME, source text, or raw JSON', () => {
    expect(extractVisionStreamPreview('N', 'translated_only')).toBe('');
    expect(extractVisionStreamPreview('NO', 'translated_only')).toBe('');
    expect(extractVisionStreamPreview('NONE', 'translated_only')).toBe('');
    expect(extractVisionStreamPreview('S', 'translated_only')).toBe('');
    expect(extractVisionStreamPreview('SA', 'translated_only')).toBe('');
    expect(extractVisionStreamPreview('SAME', 'translated_only')).toBe('');
    expect(
      extractVisionStreamPreview(
        'S: 出来れば、つま先立てずに\nベタ足の状態でもできるように!!',
        'translated_only',
      ),
    ).toBe('');

    const midStream = extractVisionStreamState(
      'S: 出来れば、つま先立てずに\nベタ足の状態でもできるように!!\nT: 尽量不踮脚尖',
      'translated_only',
    );
    expect(midStream).toEqual({
      completedSource: '出来れば、つま先立てずに ベタ足の状態でもできるように!!',
      preview: '尽量不踮脚尖',
    });

    expect(extractVisionStreamPreview('请', 'cleanup_only')).toBe('请');
    expect(
      extractVisionStreamPreview(
        'S: 自分に合った早さで\nT: 请按照适合自己的速度',
        'translated_only',
      ),
    ).toBe('请按照适合自己的速度');
    expect(
      extractVisionStreamPreview('{"has_text": true, "translated": "你好世', 'bilingual'),
    ).toBe('你好世');
    expect(extractVisionStreamPreview('{"has_text": false', 'bilingual')).toBe('');
    expect(extractVisionStreamPreview('{"unchanged": true}', 'bilingual')).toBe('');
  });

  it('includes up to 2 recent subtitle lines and current on-screen subtitle without duplication', () => {
    const text = buildVisionUserText(['line 1', 'line 2', 'line 3']);
    expect(text).not.toContain('line 1');
    expect(text).toContain('- line 2');
    expect(text).toContain('- line 3');

    const withCurrent = buildVisionUserText(
      ['前の字幕', '出来れば、つま先立てずに ベタ足の状態でもできるように!!'],
      '出来れば、つま先立てずに ベタ足の状態でもできるように!!',
    );
    expect(withCurrent).toContain('- 前の字幕');
    expect(withCurrent).not.toContain('- 出来れば');
    expect(withCurrent).toContain(
      'Current on-screen subtitle (reply ONLY SAME if still shown): 出来れば、つま先立てずに ベタ足の状態でもできるように!!',
    );
  });

  it('parses strict JSON, tagged S:/T: lines, SAME sentinel, and plain-text fallbacks', () => {
    expect(
      parseVisionResponseContent(
        '{"has_text": true, "original": "胸と膝でお腹を挟むイメージ", "translated": "想象用胸部和膝盖夹住腹部"}',
        'bilingual',
      ),
    ).toEqual({
      hasText: true,
      original: '胸と膝でお腹を挟むイメージ',
      translated: '想象用胸部和膝盖夹住腹部',
    });

    expect(
      parseVisionResponseContent(
        '```json\n{"has_text": false, "original": "", "translated": ""}\n```',
        'bilingual',
      ),
    ).toEqual({
      hasText: false,
      original: '',
      translated: '',
    });

    expect(
      parseVisionResponseContent(
        'Here is the extracted subtitle:\n{"hasText": true, "subtitle": "なかなか通えない状況の方", "translation": "很难经常去上课的人"}',
        'bilingual',
      ),
    ).toEqual({
      hasText: true,
      original: 'なかなか通えない状況の方',
      translated: '很难经常去上课的人',
    });

    expect(
      parseVisionResponseContent(
        '{"has_text": true, "original": "1:13", "translated": ""}',
        'bilingual',
      ),
    ).toEqual({
      hasText: false,
      original: '',
      translated: '',
    });

    expect(
      parseVisionResponseContent(
        '{"has_text": true, "original": "胸と膝でお腹を挟むイメージ"}',
        'cleanup_only',
      ),
    ).toEqual({
      hasText: true,
      original: '胸と膝でお腹を挟むイメージ',
      translated: '',
    });

    // Tagged S:/T: including multi-line burned-in source subtitle
    expect(
      parseVisionResponseContent(
        'S: 出来れば、つま先立てずに\nベタ足の状態でもできるように!!\nT: 尽量不踮脚尖，在全脚掌着地的状态下也能做到！！',
        'translated_only',
      ),
    ).toEqual({
      hasText: true,
      original: '出来れば、つま先立てずに ベタ足の状態でもできるように!!',
      translated: '尽量不踮脚尖，在全脚掌着地的状态下也能做到！！',
    });

    // SAME / unchanged sentinels
    expect(parseVisionResponseContent('SAME', 'translated_only')).toEqual({
      hasText: true,
      unchanged: true,
      original: '',
      translated: '',
    });
    expect(parseVisionResponseContent('{"unchanged": true}', 'bilingual')).toEqual({
      hasText: true,
      unchanged: true,
      original: '',
      translated: '',
    });

    // Single-line plain-text fallback & NONE sentinel handling
    expect(parseVisionResponseContent('请按照适合自己的速度来练习', 'translated_only')).toEqual({
      hasText: true,
      original: '请按照适合自己的速度来练习',
      translated: '请按照适合自己的速度来练习',
    });
    expect(parseVisionResponseContent('NONE', 'translated_only')).toEqual({
      hasText: false,
      original: '',
      translated: '',
    });
  });
});

describe('extractAndTranslateVideoFrame', () => {
  const sampleImage = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';

  it('returns clear non-crashing missing-key result without calling fetch', async () => {
    const fetchSpy = vi.fn();
    const res = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: '  ',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.hasText).toBe(false);
    expect(res.isMissingKey).toBe(true);
    expect(res.error).toBe(STATUS_VISION_MISSING_KEY);
  });

  it('sends OpenAI-compatible multimodal chat/completions payload and parses Japanese subtitle JSON', async () => {
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  has_text: true,
                  original: '胸と膝でお腹を挟むイメージ',
                  translated: '想象用胸口和膝盖夹住腹部的感觉',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const res = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-vision-key',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      mode: 'bilingual',
      sourceLanguage: 'ja',
      targetLanguage: 'zh-CN',
      recentContext: ['前の字幕'],
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-vision-key');

    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('gpt-4o-mini');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1].content[0].type).toBe('text');
    expect(body.messages[1].content[1]).toEqual({
      type: 'image_url',
      image_url: { url: sampleImage, detail: 'low' },
    });

    expect(res).toEqual({
      hasText: true,
      original: '胸と膝でお腹を挟むイメージ',
      translated: '想象用胸口和膝盖夹住腹部的感觉',
    });
  });

  it('retries once without response_format when a custom provider returns HTTP 400 mentioning response_format', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'response_format json_object is not supported for this model' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '```json\n{"has_text": true, "original": "こんにちは", "translated": "你好"}\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const res = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-custom',
      endpoint: 'https://custom-proxy.example.com/v1/chat/completions',
      model: 'custom-vl',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
    const secondBody = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
    expect(firstBody.response_format).toEqual({ type: 'json_object' });
    expect(secondBody.response_format).toBeUndefined();
    expect(res).toEqual({
      hasText: true,
      original: 'こんにちは',
      translated: '你好',
    });
  });

  it('degrades gracefully on HTTP 429 rate limit and network errors without throwing', async () => {
    const rateLimitFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ error: { message: 'Too many requests' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const rateRes = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-key',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      fetchImpl: rateLimitFetch as unknown as typeof fetch,
    });
    expect(rateRes.hasText).toBe(false);
    expect(rateRes.error).toContain('Rate limited');
    expect(rateRes.error).toContain('429');

    const failFetch = vi.fn(async () => {
      throw new Error('Failed to fetch');
    });
    const netRes = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-key',
      endpoint: 'https://api.openai.com/v1/chat/completions',
      model: 'gpt-4o-mini',
      mode: 'bilingual',
      targetLanguage: 'zh-CN',
      fetchImpl: failFetch as unknown as typeof fetch,
    });
    expect(netRes.hasText).toBe(false);
    expect(netRes.error).toContain('Failed to fetch');
  });

  it('streams SSE S:/T: chunks via onSource and onPartial in translated_only mode', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"S: 自分に合った早さで練習してみてください\\n"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"T: 请按"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"照适合自己的"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"速度练习"}}]}\n\n',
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
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const sources: string[] = [];
    const partials: string[] = [];
    const res = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-deepseek',
      endpoint: 'https://api.deepseek.com/chat/completions',
      model: 'deepseek-flash',
      mode: 'translated_only',
      sourceLanguage: 'ja',
      targetLanguage: 'zh-CN',
      currentSubtitle: '前の字幕',
      onSource: (src) => sources.push(src),
      onPartial: (text) => partials.push(text),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.stream).toBe(true);
    expect(sentBody.temperature).toBe(0);
    expect(sentBody.response_format).toBeUndefined();
    expect(sentBody.messages[1].content[0].text).toContain('前の字幕');
    expect(sources).toEqual(['自分に合った早さで練習してみてください']);
    expect(partials).toEqual(['请按', '请按照适合自己的', '请按照适合自己的速度练习']);
    expect(res).toEqual({
      hasText: true,
      original: '自分に合った早さで練習してみてください',
      translated: '请按照适合自己的速度练习',
    });
  });

  it('short-circuits cleanly on SAME SSE response without emitting partials', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"SA"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ME"}}]}\n\n',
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
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const partials: string[] = [];
    const res = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-deepseek',
      endpoint: 'https://api.deepseek.com/chat/completions',
      model: 'deepseek-flash',
      mode: 'translated_only',
      targetLanguage: 'zh-CN',
      currentSubtitle: '出来れば、つま先立てずに ベタ足の状態でもできるように!!',
      onPartial: (text) => partials.push(text),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(partials).toEqual([]);
    expect(res).toEqual({
      hasText: true,
      unchanged: true,
      original: '',
      translated: '',
    });
  });

  it('allows onSource to abort duplicate source streams before any rephrased translation emits', async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"S: 出来れば、つま先立てずに ベタ足の状態でもできるように!!\\nT: "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"尽可能不踮脚尖，平脚掌状态下也能做到！！"}}]}\n\n',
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
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const abortController = new AbortController();
    const partials: string[] = [];
    const res = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-deepseek',
      endpoint: 'https://api.deepseek.com/chat/completions',
      model: 'deepseek-flash',
      mode: 'translated_only',
      targetLanguage: 'zh-CN',
      signal: abortController.signal,
      onSource: (src) => {
        if (src.includes('出来れば')) {
          abortController.abort();
        }
      },
      onPartial: (text) => partials.push(text),
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(partials).toEqual([]);
    expect(res.hasText).toBe(false);
  });

  it('retries once without stream when a custom provider returns HTTP 400 mentioning stream', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: 'stream parameter is not supported' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '你好世界' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const res = await extractAndTranslateVideoFrame({
      imageDataUrl: sampleImage,
      apiKey: 'sk-custom',
      endpoint: 'https://custom.example.com/v1/chat/completions',
      model: 'custom-vl',
      mode: 'translated_only',
      targetLanguage: 'zh-CN',
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
    const secondBody = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
    expect(firstBody.stream).toBe(true);
    expect(secondBody.stream).toBeUndefined();
    expect(res).toEqual({
      hasText: true,
      original: '你好世界',
      translated: '你好世界',
    });
  });
});
