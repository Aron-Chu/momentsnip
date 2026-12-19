/** Finding the page's videos and following one on screen. */
import { LIMITS } from '../shared/contracts';
import { isEligible } from '../detect/video-facts';

/** Open shadow roots are searched this deep (player web components nest a few levels). */
const MAX_SHADOW_DEPTH = 4;

/** Momentsnip's own hosts (`<momentsnip-bar>`, `<momentsnip-pill>`) are never searched. */
function isOwnHost(el: Element): boolean {
  return el.localName.startsWith('momentsnip-');
}

function collect(root: Document | ShadowRoot, depth: number, out: HTMLVideoElement[], frames?: HTMLIFrameElement[]): void {
  for (const v of root.querySelectorAll('video')) out.push(v);
  // Only the no-video fallback asks for frames. Reuse this walk for players inside web components.
  if (frames) for (const f of root.querySelectorAll<HTMLIFrameElement>('iframe, frame')) frames.push(f);
  if (depth >= MAX_SHADOW_DEPTH) return;
  // One pass over the elements of this root; only runs on invoke, never in the background.
  for (const el of root.querySelectorAll('*')) {
    const sr = el.shadowRoot;
    if (sr && !isOwnHost(el)) collect(sr, depth + 1, out, frames);
  }
}

/** Every <video> in the document and its open shadow roots, outside Momentsnip's own UI. */
function allVideos(root: Document, frames?: HTMLIFrameElement[]): HTMLVideoElement[] {
  const out: HTMLVideoElement[] = [];
  collect(root, 0, out, frames);
  return out.filter((v) => !v.closest('momentsnip-bar, momentsnip-pill'));
}

export function findVideos(root: Document, frames?: HTMLIFrameElement[]): { eligible: HTMLVideoElement[]; tooSmall: number } {
  const eligible: HTMLVideoElement[] = [];
  let tooSmall = 0;
  for (const v of allVideos(root, frames)) {
    const rect = v.getBoundingClientRect();
    if (isEligible(v, rect, LIMITS)) {
      eligible.push(v);
      continue;
    }
    // Rendered but under the minimum size, and would otherwise qualify.
    const small = rect.width < LIMITS.minVideoWidth || rect.height < LIMITS.minVideoHeight;
    if (small && rect.width > 0 && rect.height > 0 && isEligible(v, bigRect(rect), LIMITS)) tooSmall++;
  }
  return { eligible, tooSmall };
}

/** The size requirement waived; the real edges stay, so a video off screen is still off screen. */
function bigRect(r: DOMRectReadOnly): DOMRectReadOnly {
  const w = Math.max(r.width, LIMITS.minVideoWidth);
  const h = Math.max(r.height, LIMITS.minVideoHeight);
  return { x: r.x, y: r.y, left: r.left, top: r.top, width: w, height: h, right: r.right, bottom: r.bottom, toJSON: () => ({}) };
}

/**
 * True when another <video> in the document also plays from blob: (MSE). The requests the document
 * made (registry, resource timing) cannot then be tied to one of them. A playlist resolves the
 * ambiguity only if the other player's duration rules it out.
 */
export function sharesRequests(video: HTMLVideoElement, within?: number, duration = video.duration): boolean {
  return allVideos(video.ownerDocument).some(
    (v) =>
      v !== video &&
      v.currentSrc.startsWith('blob:') &&
      (within === undefined || !Number.isFinite(v.duration) || Math.abs(v.duration - duration) <= within),
  );
}

const noFragment = (u: string): string => u.split('#')[0] ?? u;

/**
 * The videos playing `srcUrl` (context menu), by currentSrc, else those listing it as src or a <source>
 * child. Several players of one file all come back: the URL cannot say which one was right-clicked.
 */
export function matchBySrc(videos: readonly HTMLVideoElement[], srcUrl: string): HTMLVideoElement[] {
  const want = noFragment(srcUrl);
  // The videos playing it win over ones that only list the same file as a fallback.
  const playing = videos.filter((v) => noFragment(v.currentSrc) === want);
  return playing.length
    ? playing
    : videos.filter((v) => noFragment(v.src) === want || [...v.querySelectorAll('source')].some((s) => noFragment(s.src) === want));
}

export function sameRect(a: DOMRectReadOnly | null, b: DOMRectReadOnly): boolean {
  return !!a && a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

/** Frames a rect must stay unchanged before the loop stops (smooth scrolling pauses for a frame now and then). */
const STABLE_FRAMES = 3;

/** Document events after which the element may have moved: fullscreen, and CSS transitions and animations (a transform moves it without a resize). */
const MOTION_EVENTS = ['fullscreenchange', 'transitionstart', 'transitionend', 'animationstart', 'animationend'];

/**
 * Calls `onRect` with the element's rect now and whenever it may have moved:
 * scroll, resize, fullscreen change, a CSS transition or animation starting or
 * ending, and the element's own resize start a requestAnimationFrame loop that
 * runs until the rect has been stable for a few frames, then stops. A viewport
 * resize reports the rect even when it did not change, since placement depends
 * on the viewport too. Returns a function that removes everything.
 */
export function trackRect(el: Element, onRect: (rect: DOMRectReadOnly) => void): () => void {
  const win = el.ownerDocument.defaultView ?? window;
  const doc = el.ownerDocument;
  let last: DOMRectReadOnly | null = null;
  let frame = 0;
  let stable = 0;

  const measure = (): boolean => {
    const r = el.getBoundingClientRect();
    if (sameRect(last, r)) return false;
    last = r;
    onRect(r);
    return true;
  };
  const tick = (): void => {
    frame = 0;
    stable = measure() ? 0 : stable + 1;
    if (stable < STABLE_FRAMES) frame = win.requestAnimationFrame(tick);
  };
  const wake = (): void => {
    stable = 0;
    if (!frame) frame = win.requestAnimationFrame(tick);
  };
  const resized = (): void => {
    last = null;
    wake();
  };

  const opts: AddEventListenerOptions = { passive: true, capture: true };
  win.addEventListener('scroll', wake, opts);
  win.addEventListener('resize', resized, opts);
  for (const type of MOTION_EVENTS) doc.addEventListener(type, wake, opts);
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(wake) : null;
  ro?.observe(el);
  measure();

  return () => {
    win.removeEventListener('scroll', wake, opts);
    win.removeEventListener('resize', resized, opts);
    for (const type of MOTION_EVENTS) doc.removeEventListener(type, wake, opts);
    ro?.disconnect();
    if (frame) win.cancelAnimationFrame(frame);
    frame = 0;
  };
}
