import type { OriginalCcProbeResult, SessionStatus } from '../types/protocol';
import { STATUS_LISTENING, STATUS_WAITING, matchesLanguageTag } from './constants';

export const AI_CC_HOST_ID = 'ai-cc-overlay-host';

export interface TextTrackCueLike {
  readonly text?: string;
}

export interface TextTrackCueListLike {
  readonly length: number;
  readonly [index: number]: TextTrackCue | TextTrackCueLike;
}

export interface TextTrackLike {
  readonly kind: string;
  readonly language?: string;
  readonly label?: string;
  mode: TextTrackMode;
  readonly activeCues?: TextTrackCueList | TextTrackCueListLike | null;
  readonly cues?: TextTrackCueList | TextTrackCueListLike | null;
}

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface DomElementLike {
  id?: string;
  tagName?: string;
  className?: string | { baseVal?: string };
  textContent?: string | null;
  parentNode?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  contains?: (other: unknown) => boolean;
  getBoundingClientRect?: () => RectLike;
  getRootNode?: () => unknown;
}

export interface DomQueryRootLike {
  querySelectorAll: (selector: string) => ArrayLike<DomElementLike>;
}

export const HIGH_CONFIDENCE_CAPTION_SELECTORS: readonly string[] = [
  '.ytp-caption-segment',
  '.caption-window',
  '.bpx-player-subtitle-panel-text',
  '.bilibili-player-video-subtitle',
  '.vjs-text-track-cue',
  '.vjs-text-track-display',
  '.plyr__caption',
  '.plyr__captions',
  '.jw-text-track-cue',
  '.jw-captions',
  '.player-timedtext-text-container',
  '[data-purpose="captions-cue-text"]',
  '.shaka-text-container',
  '.vjs-captions-text',
];

export const GENERIC_CAPTION_SELECTOR = '[class*="caption"], [class*="subtitle"]';

const IGNORED_TAGS = new Set([
  'FIGCAPTION',
  'BUTTON',
  'INPUT',
  'SELECT',
  'OPTION',
  'TEXTAREA',
  'LABEL',
  'NAV',
  'HEADER',
  'FOOTER',
  'MENU',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'PATH',
]);

const IGNORED_CONTROL_ANCESTOR_SELECTOR = [
  `#${AI_CC_HOST_ID}`,
  'button',
  'nav',
  'menu',
  'figcaption',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="button"]',
  '[role="dialog"]',
  '[role="toolbar"]',
  '.ytp-menuitem',
  '.ytp-panel',
  '.ytp-settings-menu',
  '.ytp-chrome-controls',
  '.ytp-chrome-bottom',
  '.ytp-tooltip',
].join(', ');

const UI_LABEL_NOISE_PATTERNS: readonly RegExp[] = [
  /^(?:cc|captions?|subtitles?|closed captions?)$/i,
  /^subtitles?\/closed captions?(?:\s*\([a-z]\))?$/i,
  /^(?:auto-generated|english\s*\(auto-generated\)|off|on)$/i,
  /^click for settings$/i,
  /^[.\s,!?…\-–—♪♫]+$/,
];

const MAX_CAPTION_TEXT_LENGTH = 350;
const VIDEO_OVERLAP_MARGIN_PX = 48;

/**
 * Returns true if the given DOM node is our own AI CC overlay host or lives inside it
 * (including inside its ShadowRoot).
 */
export function isOwnOverlayNode(node: unknown): boolean {
  let current: unknown = node;
  let depth = 0;

  while (current && typeof current === 'object' && depth < 64) {
    depth++;
    const maybeEl = current as { id?: unknown; parentNode?: unknown; host?: unknown };
    if (maybeEl.id === AI_CC_HOST_ID) {
      return true;
    }
    if (maybeEl.parentNode) {
      current = maybeEl.parentNode;
    } else if (maybeEl.host) {
      current = maybeEl.host;
    } else {
      break;
    }
  }

  return false;
}

/**
 * Strips WebVTT / inline HTML caption tags (e.g. `<i>`, `<c.color>`, `<00:01.200>`)
 * and normalizes whitespace while preserving line breaks between distinct lines.
 */
export function normalizeOriginalCaptionText(raw: string): string {
  if (!raw) return '';

  const withoutTags = raw
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,3})?>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  const lines = withoutTags
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean);

  if (lines.length === 0) return '';

  // Deduplicate adjacent identical lines
  const dedupedLines: string[] = [];
  for (const line of lines) {
    const prev = dedupedLines[dedupedLines.length - 1];
    if (!prev || prev.toLowerCase() !== line.toLowerCase()) {
      dedupedLines.push(line);
    }
  }

  const joined = dedupedLines.join('\n').trim();
  if (!joined) return '';

  const collapsed = joined.replace(/\s+/g, ' ').trim();
  for (const pattern of UI_LABEL_NOISE_PATTERNS) {
    if (pattern.test(collapsed)) {
      return '';
    }
  }

  return joined;
}

function isCaptionTrackKind(kind: string): boolean {
  return kind === 'subtitles' || kind === 'captions';
}

function scoreTextTrack(track: TextTrackLike, sourceLanguage: string): number {
  let score = 0;
  const preferred = sourceLanguage.trim().toLowerCase();
  const trackLang = (track.language ?? '').trim().toLowerCase();

  if (preferred && preferred !== 'auto') {
    if (trackLang === preferred) {
      score += 1000;
    } else if (matchesLanguageTag(trackLang, preferred)) {
      score += 800;
    }
  }

  if (track.mode === 'showing') {
    score += 120;
  } else if (track.mode === 'hidden') {
    score += 90;
  } else {
    score += 20;
  }

  if ((track.activeCues?.length ?? 0) > 0) {
    score += 60;
  }
  if ((track.cues?.length ?? 0) > 0) {
    score += 40;
  }
  if (track.kind === 'captions') {
    score += 5;
  }

  return score;
}

/**
 * Selects the best subtitle/caption TextTrack from a video's textTracks list.
 * When `sourceLanguage` is specified (not `'auto'`), strongly prefers tracks matching it.
 */
export function selectBestTextTrack<T extends TextTrackLike>(
  tracks: ArrayLike<T> | readonly T[] | null | undefined,
  sourceLanguage = 'auto',
): T | null {
  if (!tracks || tracks.length === 0) return null;

  let best: T | null = null;
  let bestScore = -1;

  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    if (!track || !isCaptionTrackKind(track.kind)) continue;

    const score = scoreTextTrack(track, sourceLanguage);
    if (score > bestScore) {
      bestScore = score;
      best = track;
    }
  }

  return best;
}

/**
 * Extracts normalized text from a TextTrack's currently active cues.
 */
export function extractActiveCuesText(track: TextTrackLike | null | undefined): string {
  const activeCues = track?.activeCues;
  if (!activeCues || activeCues.length === 0) return '';

  const parts: string[] = [];
  for (let i = 0; i < activeCues.length; i++) {
    const cue = activeCues[i] as TextTrackCueLike | undefined;
    if (typeof cue?.text === 'string' && cue.text.trim().length > 0) {
      parts.push(cue.text);
    }
  }

  return normalizeOriginalCaptionText(parts.join('\n'));
}

function isElementVisible(
  el: DomElementLike,
  getComputedStyleFn?: (el: DomElementLike) => { display?: string; visibility?: string; opacity?: string },
): boolean {
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('aria-hidden') === 'true' || el.getAttribute('hidden') !== null) {
      return false;
    }
  }

  if (getComputedStyleFn) {
    try {
      const style = getComputedStyleFn(el);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0'
      ) {
        return false;
      }
    } catch {
      // Ignore style read errors on detached or mock nodes
    }
  }

  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
  }

  return true;
}

function rectsOverlap(a: RectLike, b: RectLike, margin = VIDEO_OVERLAP_MARGIN_PX): boolean {
  return (
    a.right >= b.left - margin &&
    a.left <= b.right + margin &&
    a.bottom >= b.top - margin &&
    a.top <= b.bottom + margin
  );
}

function isIgnoredCaptionElement(el: DomElementLike): boolean {
  if (isOwnOverlayNode(el)) return true;

  const tag = (el.tagName ?? '').toUpperCase();
  if (tag && IGNORED_TAGS.has(tag)) return true;

  if (typeof el.closest === 'function') {
    try {
      if (el.closest(IGNORED_CONTROL_ANCESTOR_SELECTOR)) {
        return true;
      }
    } catch {
      // Ignore selector errors on mock nodes
    }
  }

  return false;
}

function filterLeafElements(elements: DomElementLike[]): DomElementLike[] {
  if (elements.length <= 1) return elements;
  return elements.filter(
    (el) =>
      !elements.some(
        (other) => other !== el && typeof el.contains === 'function' && el.contains(other),
      ),
  );
}

export interface ExtractDomCaptionOptions {
  getComputedStyleFn?: (el: DomElementLike) => {
    display?: string;
    visibility?: string;
    opacity?: string;
  };
}

export interface ExtractedDomCaption {
  text: string;
  matchedSelector: string;
}

/**
 * Inspects a DOM tree for visible original closed captions from common web video players
 * (YouTube, Bilibili, Video.js, Plyr, JW Player, etc.) as well as generic caption/subtitle
 * overlays positioned over or near the active video, while ignoring our own AI CC overlay.
 */
export function extractDomCaptionText(
  root: DomQueryRootLike | null | undefined,
  videoRect: RectLike | null,
  options: ExtractDomCaptionOptions = {},
): ExtractedDomCaption | null {
  if (!root) return null;

  const computedStyleFn =
    options.getComputedStyleFn ??
    (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? (el: DomElementLike) => window.getComputedStyle(el as unknown as Element)
      : undefined);

  // 1. Check high-confidence player-specific caption selectors first
  for (const selector of HIGH_CONFIDENCE_CAPTION_SELECTORS) {
    let matches: DomElementLike[] = [];
    try {
      matches = Array.from(root.querySelectorAll(selector));
    } catch {
      continue;
    }

    const valid = matches.filter(
      (el) => !isIgnoredCaptionElement(el) && isElementVisible(el, computedStyleFn),
    );
    if (valid.length === 0) continue;

    const leaves = filterLeafElements(valid);
    const rawParts = leaves
      .map((el) => el.textContent ?? '')
      .map((t) => t.trim())
      .filter(Boolean);

    const normalized = normalizeOriginalCaptionText(rawParts.join('\n'));
    if (normalized && normalized.length <= MAX_CAPTION_TEXT_LENGTH) {
      return { text: normalized, matchedSelector: selector };
    }
  }

  // 2. Fall back to generic [class*="caption"] / [class*="subtitle"] overlays near the active video
  if (!videoRect) return null;

  let genericMatches: DomElementLike[] = [];
  try {
    genericMatches = Array.from(root.querySelectorAll(GENERIC_CAPTION_SELECTOR));
  } catch {
    return null;
  }

  const genericValid = genericMatches.filter((el) => {
    if (isIgnoredCaptionElement(el)) return false;
    if (!isElementVisible(el, computedStyleFn)) return false;

    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (!rectsOverlap(rect, videoRect)) {
        return false;
      }
      // Exclude full-page wrappers that happen to contain "caption" in their class name
      if (rect.height > Math.max(videoRect.height * 0.65, 220)) {
        return false;
      }
    }

    const raw = (el.textContent ?? '').trim();
    if (!raw || raw.length > MAX_CAPTION_TEXT_LENGTH) {
      return false;
    }

    return true;
  });

  if (genericValid.length === 0) return null;

  const leaves = filterLeafElements(genericValid);
  const rawParts = leaves
    .map((el) => (el.textContent ?? '').trim())
    .filter(Boolean);

  const normalized = normalizeOriginalCaptionText(rawParts.join('\n'));
  if (!normalized || normalized.length > MAX_CAPTION_TEXT_LENGTH) {
    return null;
  }

  return { text: normalized, matchedSelector: GENERIC_CAPTION_SELECTOR };
}

function normalizeLineKey(line: string): string {
  return line.replace(/\s+/g, ' ').trim().toLowerCase();
}

function isContiguousSublist(needle: string[], haystack: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start++) {
    let allMatch = true;
    for (let i = 0; i < needle.length; i++) {
      if (haystack[start + i] !== needle[i]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

/**
 * Deduplicates rapid original CC updates (cuechange / MutationObserver bursts)
 * and extracts only the newly added line(s) for rolling 2-line caption windows.
 */
export class OriginalCaptionDeduplicator {
  private lastFullKey = '';
  private lastLines: string[] = [];

  accept(rawText: string): string | null {
    const normalized = normalizeOriginalCaptionText(rawText);
    if (!normalized) return null;

    const fullKey = normalizeLineKey(normalized);
    if (fullKey === this.lastFullKey) {
      return null;
    }

    const incomingLines = normalized
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const incomingKeys = incomingLines.map(normalizeLineKey);

    if (this.lastLines.length > 0) {
      // Skip if the incoming lines are just a shrinking subset of what was already emitted
      // (e.g. top line scrolled off a 2-line caption window, leaving line 2 alone).
      if (isContiguousSublist(incomingKeys, this.lastLines)) {
        this.lastFullKey = fullKey;
        this.lastLines = incomingKeys;
        return null;
      }

      // If the tail of previous lines matches a prefix of incoming lines,
      // emit only the newly appended line(s) instead of re-translating the old line.
      const maxOverlap = Math.min(this.lastLines.length, incomingKeys.length - 1);
      for (let overlap = maxOverlap; overlap >= 1; overlap--) {
        let matches = true;
        for (let i = 0; i < overlap; i++) {
          if (this.lastLines[this.lastLines.length - overlap + i] !== incomingKeys[i]) {
            matches = false;
            break;
          }
        }
        if (matches) {
          const delta = incomingLines.slice(overlap).join('\n').trim();
          this.lastFullKey = fullKey;
          this.lastLines = incomingKeys;
          return delta || null;
        }
      }
    }

    this.lastFullKey = fullKey;
    this.lastLines = incomingKeys;
    return normalized;
  }

  reset(): void {
    this.lastFullKey = '';
    this.lastLines = [];
  }
}

/**
 * Derives the active session status from an initial or post-navigation native CC probe.
 * Returns a non-error waiting status when captions are not yet visible/enabled so monitoring stays active.
 */
export function deriveNativeCcStatus(
  tabId: number,
  probe: OriginalCcProbeResult,
): SessionStatus {
  const hasNativeCc =
    probe.hasDomCaption ||
    probe.hasLoadedCues ||
    probe.hasTrack ||
    Boolean(probe.initialText && probe.initialText.trim().length > 0);

  return hasNativeCc
    ? {
        active: true,
        tabId,
        phase: 'listening',
        message: STATUS_LISTENING,
      }
    : {
        active: true,
        tabId,
        phase: 'waiting',
        message: STATUS_WAITING,
      };
}
