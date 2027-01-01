/** Finding the page's videos and following one on screen. */
import { LIMITS } from '../shared/contracts';
import { isEligible, shown } from '../detect/video-facts';
import { above } from '../ui/pill';

/** Shadow roots are searched this deep (player web components nest a few levels). */
const MAX_SHADOW_DEPTH = 4;

/** Momentsnip's own hosts (`<momentsnip-bar>`, `<momentsnip-pill>`) are never searched. */
function isOwnHost(el: Element): boolean {
  return el.localName.startsWith('momentsnip-');
}

function collect(
  root: Document | ShadowRoot,
  depth: number,
  out: HTMLVideoElement[],
  frames?: HTMLIFrameElement[],
): void {
  for (const v of root.querySelectorAll('video')) out.push(v);
  // Only the no-video fallback asks for frames. Reuse this walk for players inside web components.
  if (frames) for (const f of root.querySelectorAll<HTMLIFrameElement>('iframe, frame')) frames.push(f);
  if (depth >= MAX_SHADOW_DEPTH) return;
  // One pass over the elements of this root; only runs on invoke, never in the background.
  for (const el of root.querySelectorAll('*')) {
    // Chrome opens a closed one to extensions, not to the page.
    const sr = el.shadowRoot ?? null;
    if (sr && !isOwnHost(el)) collect(sr, depth + 1, out, frames);
  }
}

/** Every <video> in the document and its shadow roots, outside Momentsnip's own UI. */
export function allVideos(root: Document, frames?: HTMLIFrameElement[]): HTMLVideoElement[] {
  const out: HTMLVideoElement[] = [];
  collect(root, 0, out, frames);
  return out.filter((v) => !v.closest('momentsnip-bar, momentsnip-pill'));
}

type Players = Map<HTMLVideoElement, DOMRect>;

/** How much of `el` shows through its own and its ancestors' opacity, 0 to 1. */
function opacity(el: Element): number {
  let shows = 1;
  for (let e: Element | null = el; e; e = above(e)) {
    const o = parseFloat(getComputedStyle(e).opacity);
    if (o < 1) shows *= o;
  }
  return shows;
}

/** A point of a player inside both sizes of its Clip pill. */
const sample = (r: DOMRect): [number, number] => [r.left + 24, Math.max(0, r.top) + 24];

/**
 * True when another player here is plainly in front of `el` at this point and over at least half of it, or
 * shows in its place because `el` has faded out. An empty layer, a frame or a see-through player is not: the
 * user can still see `el`. Nor is an order the page does not give away (the hit test leaves out an element
 * with pointer-events: none): then the user picks. `strict` is for a frame, whose pill cannot rise above the
 * page: a player at this point hides it, however little of the frame it covers.
 */
function behind(el: Element, box: DOMRect, [x, y]: [number, number], players: Players, strict?: boolean): boolean {
  const stack = (el.getRootNode() as Document | ShadowRoot).elementsFromPoint?.(x, y) ?? [];
  const at = stack.indexOf(el);
  const front = opacity(el) < 0.05 || (strict && at < 0) ? stack : stack.slice(0, Math.max(0, at));
  return front.some((e) => {
    const over = e !== el && players.get(e as HTMLVideoElement);
    if (!over) return false;
    const w = Math.min(box.right, over.right) - Math.max(box.left, over.left);
    const h = Math.min(box.bottom, over.bottom) - Math.max(box.top, over.top);
    return (strict || w * h * 2 >= box.width * box.height) && opacity(e) > 0.95;
  });
}

/**
 * A frame's own hit test cannot see the page above it. In every ancestor document this frame may read,
 * the frame's element must be on show and not behind a player there, at the sample point mapped into
 * that document (border and scale included). `away`: a frame that is only scrolled away passes.
 */
function hiddenAbove(w: Window | null, [x, y]: [number, number], away?: boolean): boolean {
  for (let f: HTMLElement | null; w && w !== w.top; w = f.ownerDocument.defaultView) {
    if (!(f = w.frameElement as HTMLElement | null)) return false;
    const r = f.getBoundingClientRect();
    x = r.left + (f.clientLeft + x) * r.width / f.offsetWidth;
    y = r.top + (f.clientTop + y) * r.height / f.offsetHeight;
    if ((!away && !shown(f, r, LIMITS)) || behind(f, r, [x, y], findVideos(f.ownerDocument).players, true)) return true;
  }
  return false;
}

/** The page's clippable videos. One behind another player is only `covered`: nobody pointing there means it. */
export function findVideos(root: Document, frames?: HTMLIFrameElement[]) {
  const players: Players = new Map();
  const eligible: HTMLVideoElement[] = [];
  const covered: HTMLVideoElement[] = [];
  let tooSmall = 0;
  for (const v of allVideos(root, frames)) {
    const rect = v.getBoundingClientRect();
    if (isEligible(v, rect, LIMITS)) {
      players.set(v, rect);
      continue;
    }
    // Rendered but under the minimum size, and would otherwise qualify. The size requirement is
    // waived; the real edges stay, so a video off screen is still off screen.
    const small = rect.width < LIMITS.minVideoWidth || rect.height < LIMITS.minVideoHeight;
    if (small && rect.width > 0 && rect.height > 0 && isEligible(v, rect, { minVideoWidth: 0, minVideoHeight: 0 })) tooSmall++;
  }
  for (const [v, r] of players) {
    (behind(v, r, sample(r), players) || hiddenAbove(root.defaultView, sample(r)) ? covered : eligible).push(v);
  }
  return { eligible, tooSmall, covered, players };
}

/** True when the page now shows another player where this one was: over it, or instead of it after a fade. */
export function replaced(v: HTMLVideoElement): boolean {
  const doc = v.ownerDocument, r = v.getBoundingClientRect();
  return behind(v, r, sample(r), findVideos(doc).players) || hiddenAbove(doc.defaultView, sample(r), true);
}

/**
 * True when another <video> in the document also plays from blob: (MSE). The requests the document
 * made (registry, resource timing) cannot then be tied to one of them. A playlist resolves the
 * ambiguity only if the other player's duration or verified media ID rules it out.
 */
export function sharesRequests(video: HTMLVideoElement, within?: number, duration = video.duration, exclude?: (v: HTMLVideoElement) => boolean): boolean {
  return allVideos(video.ownerDocument).some(
    (v) =>
      v !== video &&
      v.currentSrc.startsWith('blob:') &&
      (within === undefined || !Number.isFinite(v.duration) || Math.abs(v.duration - duration) <= within) && !exclude?.(v),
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
    : videos.filter(
        (v) => noFragment(v.src) === want || [...v.querySelectorAll('source')].some((s) => noFragment(s.src) === want),
      );
}

export function sameRect(a: DOMRectReadOnly | null, b: DOMRectReadOnly): boolean {
  return !!a && (['left', 'top', 'width', 'height'] as const).every((k) => a[k] === b[k]);
}

// A player can be recycled before Chrome finishes injecting the picker. The
// assigned URL or stream changes synchronously, while currentSrc can lag.
export function captureVideo(video: HTMLVideoElement) {
  const url = video.currentSrc, assigned = video.src, stream = video.srcObject;
  return () => video.isConnected && video.currentSrc === url && video.src === assigned &&
    video.srcObject === stream ? video : null;
}

type Visible = (visible: DOMRectReadOnly) => void;
let thresholds: number[] | undefined;

/** Catch feed reflow and instant transforms without an idle animation loop.
 * The observation root follows the last stable box, so a shift entirely
 * inside the viewport can still cross an intersection threshold.
 */
export function watchShift(el: Element, r: DOMRectReadOnly, changed: () => void, visible?: Visible) {
  if (typeof IntersectionObserver !== 'function' || !r.width || !r.height) return;
  // An implicit observer root excludes classic scrollbars. Using innerWidth
  // here subtracted the scrollbar a second time on Chrome 120 for Windows.
  const root = document.compatMode === 'CSS1Compat' ? document.documentElement : document.body;
  const margin = [
    -r.top,
    r.right - (root?.clientWidth || innerWidth),
    r.bottom - (root?.clientHeight || innerHeight),
    -r.left,
  ]
    .map((n) => Math.min(0, Math.ceil(n) + 1) + 'px')
    .join(' ');
  const watch = new IntersectionObserver(
    (entries) => {
      if (!el.isConnected || !sameRect(r, el.getBoundingClientRect())) changed();
      else visible?.(entries[entries.length - 1]!.intersectionRect);
    },
    // A cropped player can move from 70% to 50% visible without crossing 0
    // or 1. Let the browser deliver fractional changes only while UI is up.
    { rootMargin: margin, threshold: (thresholds ??= Array.from({ length: 101 }, (_, i) => i / 100)) },
  );
  watch.observe(el);
  return watch;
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
export function trackRect(el: Element, onRect: (rect: DOMRectReadOnly) => void, visible?: Visible): () => void {
  const win = el.ownerDocument.defaultView ?? window;
  const doc = el.ownerDocument;
  let last: DOMRectReadOnly | null = null;
  let frame = 0;
  let stable = 0;
  let watch: IntersectionObserver | undefined;
  const ac = new AbortController();
  const { signal } = ac;
  const arm = () => {
    if (!watch && last && el.isConnected) {
      const box = last;
      watch = watchShift(el, box, wake, (r) => {
        if (!signal.aborted && box === last) visible?.(r);
      });
    }
  };

  const measure = (): boolean => {
    const r = el.getBoundingClientRect();
    if (sameRect(last, r)) return false;
    watch?.disconnect();
    watch = undefined;
    last = r;
    onRect(r);
    return true;
  };
  const tick = (): void => {
    frame = 0;
    stable = measure() ? 0 : stable + 1;
    if (stable < STABLE_FRAMES) frame = win.requestAnimationFrame(tick);
    else arm();
  };
  const wake = (): void => {
    if (signal.aborted) return;
    stable = 0;
    if (!frame) frame = win.requestAnimationFrame(tick);
  };
  const resized = (): void => {
    last = null;
    wake();
  };

  const opts: AddEventListenerOptions = { passive: true, capture: true, signal };
  win.addEventListener('scroll', wake, opts);
  // A scroll inside a shadow root stays there, and a player can sit several roots deep.
  for (let r = el.getRootNode(); r instanceof ShadowRoot; r = r.host.getRootNode()) r.addEventListener('scroll', wake, opts);
  win.addEventListener('resize', resized, opts);
  for (const type of MOTION_EVENTS) doc.addEventListener(type, wake, opts);
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(wake) : null;
  ro?.observe(el);
  measure();
  arm();

  return () => {
    ac.abort();
    watch?.disconnect();
    ro?.disconnect();
    win.cancelAnimationFrame(frame);
  };
}
