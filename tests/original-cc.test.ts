import { describe, expect, it } from 'vitest';
import { STATUS_LISTENING, STATUS_WAITING } from '../src/lib/constants';
import {
  AI_CC_HOST_ID,
  OriginalCaptionDeduplicator,
  deriveNativeCcStatus,
  extractActiveCuesText,
  extractDomCaptionText,
  isOwnOverlayNode,
  normalizeOriginalCaptionText,
  selectBestTextTrack,
  type DomElementLike,
  type DomQueryRootLike,
  type RectLike,
  type TextTrackLike,
} from '../src/lib/original-cc';

function makeRect(left: number, top: number, width: number, height: number): RectLike {
  return { left, top, right: left + width, bottom: top + height, width, height };
}

function makeElement(opts: {
  id?: string;
  tagName?: string;
  className?: string;
  textContent?: string;
  rect?: RectLike;
  parentNode?: unknown;
  closestMatch?: (selector: string) => boolean;
  children?: DomElementLike[];
  attrs?: Record<string, string>;
}): DomElementLike {
  const children = opts.children ?? [];
  const el: DomElementLike = {
    id: opts.id,
    tagName: opts.tagName ?? 'DIV',
    className: opts.className ?? '',
    textContent: opts.textContent ?? '',
    parentNode: opts.parentNode ?? null,
    getAttribute: (name: string) => opts.attrs?.[name] ?? null,
    closest: (selector: string) => (opts.closestMatch?.(selector) ? el : null),
    contains: (other: unknown) => children.includes(other as DomElementLike),
    getBoundingClientRect: () => opts.rect ?? makeRect(100, 300, 400, 40),
  };
  return el;
}

describe('normalizeOriginalCaptionText', () => {
  it('strips VTT/HTML tags, decodes entities, and normalizes spacing', () => {
    expect(
      normalizeOriginalCaptionText('<i>Hello</i> <c.colorE5E5E5>&amp; welcome</c> <00:01.200>back!'),
    ).toBe('Hello & welcome back!');
  });

  it('filters UI control labels and empty/punctuation-only text', () => {
    expect(normalizeOriginalCaptionText('   ')).toBe('');
    expect(normalizeOriginalCaptionText('Subtitles/closed captions (c)')).toBe('');
    expect(normalizeOriginalCaptionText('English (auto-generated)')).toBe('');
    expect(normalizeOriginalCaptionText('♪♪')).toBe('');
  });
});

describe('selectBestTextTrack & extractActiveCuesText', () => {
  it('ignores non-caption tracks like chapters and metadata', () => {
    const tracks: TextTrackLike[] = [
      { kind: 'chapters', language: 'en', mode: 'showing' },
      { kind: 'metadata', language: 'en', mode: 'showing' },
    ];
    expect(selectBestTextTrack(tracks, 'en')).toBeNull();
  });

  it('prefers matching sourceLanguage when multiple subtitle/caption tracks exist', () => {
    const enTrack: TextTrackLike = {
      kind: 'subtitles',
      language: 'en-US',
      label: 'English',
      mode: 'showing',
      cues: [{ text: 'Hello' }],
    };
    const jaTrack: TextTrackLike = {
      kind: 'subtitles',
      language: 'ja',
      label: 'Japanese',
      mode: 'disabled',
      cues: [{ text: 'こんにちは' }],
    };
    const zhTrack: TextTrackLike = {
      kind: 'captions',
      language: 'zh-Hans',
      label: 'Chinese',
      mode: 'disabled',
    };

    expect(selectBestTextTrack([enTrack, jaTrack, zhTrack], 'ja')).toBe(jaTrack);
    expect(selectBestTextTrack([enTrack, jaTrack, zhTrack], 'zh')).toBe(zhTrack);
    expect(selectBestTextTrack([enTrack, jaTrack, zhTrack], 'en')).toBe(enTrack);
    // In auto mode, prefers already showing track
    expect(selectBestTextTrack([jaTrack, enTrack, zhTrack], 'auto')).toBe(enTrack);
  });

  it('extracts and normalizes text from activeCues', () => {
    const track: TextTrackLike = {
      kind: 'captions',
      language: 'en',
      mode: 'showing',
      activeCues: [
        { text: '<b>First line</b>' },
        { text: 'First line' }, // duplicate cue text
        { text: 'Second &amp; final line' },
      ],
    };

    expect(extractActiveCuesText(track)).toBe('First line\nSecond & final line');
  });
});

describe('isOwnOverlayNode & extractDomCaptionText', () => {
  it('detects nodes inside the AI CC host element and its ShadowRoot', () => {
    const overlayHost = { id: AI_CC_HOST_ID, parentNode: null };
    const shadowRoot = { host: overlayHost };
    const innerBox = { id: '', parentNode: shadowRoot };
    const textNode = { parentNode: innerBox };

    expect(isOwnOverlayNode(overlayHost)).toBe(true);
    expect(isOwnOverlayNode(innerBox)).toBe(true);
    expect(isOwnOverlayNode(textNode)).toBe(true);
    expect(isOwnOverlayNode({ id: 'other-node', parentNode: null })).toBe(false);
  });

  it('extracts YouTube .ytp-caption-segment captions cleanly', () => {
    const seg1 = makeElement({ className: 'ytp-caption-segment', textContent: 'Welcome to the talk' });
    const seg2 = makeElement({ className: 'ytp-caption-segment', textContent: 'about native captions.' });

    const root: DomQueryRootLike = {
      querySelectorAll: (selector) => (selector === '.ytp-caption-segment' ? [seg1, seg2] : []),
    };

    const result = extractDomCaptionText(root, makeRect(0, 0, 800, 450));
    expect(result).toEqual({
      text: 'Welcome to the talk\nabout native captions.',
      matchedSelector: '.ytp-caption-segment',
    });
  });

  it('ignores our own AI CC Shadow DOM overlay and non-caption UI elements', () => {
    const overlayHost = makeElement({
      id: AI_CC_HOST_ID,
      className: 'caption-overlay',
      textContent: 'Translated AI CC text',
    });
    const ownChild = makeElement({
      className: 'caption-text',
      textContent: 'Own overlay caption',
      parentNode: overlayHost,
    });
    const figcaption = makeElement({
      tagName: 'FIGCAPTION',
      className: 'image-caption',
      textContent: 'Figure 1: Architecture diagram',
    });
    const farAwayCaption = makeElement({
      className: 'article-subtitle',
      textContent: 'Unrelated article subtitle far below video',
      rect: makeRect(0, 1200, 600, 30),
    });
    const realPlayerSubtitle = makeElement({
      className: 'player-subtitle-text',
      textContent: 'Actual video subtitle line',
      rect: makeRect(120, 380, 500, 32),
    });

    const root: DomQueryRootLike = {
      querySelectorAll: (selector) => {
        if (selector.includes('[class*="caption"]')) {
          return [overlayHost, ownChild, figcaption, farAwayCaption, realPlayerSubtitle];
        }
        return [];
      },
    };

    const videoRect = makeRect(0, 0, 800, 450);
    const result = extractDomCaptionText(root, videoRect);
    expect(result?.text).toBe('Actual video subtitle line');
  });

  it('does not match generic caption/subtitle classes when no videoRect is present', () => {
    const articleSubtitle = makeElement({
      className: 'article-subtitle',
      textContent: 'Just a regular article subheading',
    });

    const root: DomQueryRootLike = {
      querySelectorAll: (selector) =>
        selector.includes('[class*="caption"]') ? [articleSubtitle] : [],
    };

    expect(extractDomCaptionText(root, null)).toBeNull();
  });

  it('skips hidden DOM caption nodes', () => {
    const hiddenCue = makeElement({
      className: 'caption-window',
      textContent: 'Hidden caption text',
      attrs: { 'aria-hidden': 'true' },
    });

    const root: DomQueryRootLike = {
      querySelectorAll: (selector) => (selector === '.caption-window' ? [hiddenCue] : []),
    };

    expect(extractDomCaptionText(root, makeRect(0, 0, 800, 450))).toBeNull();
  });
});

describe('OriginalCaptionDeduplicator', () => {
  it('suppresses exact duplicates regardless of casing or extra whitespace', () => {
    const dedup = new OriginalCaptionDeduplicator();
    expect(dedup.accept('Hello   world')).toBe('Hello world');
    expect(dedup.accept('  hello world  ')).toBeNull();
    expect(dedup.accept('Next sentence')).toBe('Next sentence');
  });

  it('extracts only the new trailing line on rolling 2-line caption updates and ignores line shrink', () => {
    const dedup = new OriginalCaptionDeduplicator();
    expect(dedup.accept('First line')).toBe('First line');
    expect(dedup.accept('First line\nSecond line')).toBe('Second line');
    expect(dedup.accept('First line\nSecond line')).toBeNull();
    // When line 1 scrolls off leaving only line 2, do not re-emit line 2
    expect(dedup.accept('Second line')).toBeNull();
    expect(dedup.accept('Second line\nThird line')).toBe('Third line');

    dedup.reset();
    expect(dedup.accept('Third line')).toBe('Third line');
  });
});

describe('deriveNativeCcStatus', () => {
  it('returns active listening status when native captions or tracks are detected', () => {
    expect(
      deriveNativeCcStatus(42, {
        hasTrack: false,
        hasLoadedCues: false,
        hasDomCaption: true,
        initialText: 'Welcome back',
      }),
    ).toEqual({
      active: true,
      tabId: 42,
      phase: 'listening',
      message: STATUS_LISTENING,
    });

    expect(
      deriveNativeCcStatus(42, {
        hasTrack: true,
        hasLoadedCues: false,
        hasDomCaption: false,
      }),
    ).toEqual({
      active: true,
      tabId: 42,
      phase: 'listening',
      message: STATUS_LISTENING,
    });
  });

  it('returns non-error waiting status when no native captions are visible yet', () => {
    const status = deriveNativeCcStatus(7, {
      hasTrack: false,
      hasLoadedCues: false,
      hasDomCaption: false,
    });

    expect(status).toEqual({
      active: true,
      tabId: 7,
      phase: 'waiting',
      message: STATUS_WAITING,
    });
    expect(status.error).toBeUndefined();
  });
});
