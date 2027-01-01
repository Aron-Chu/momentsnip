/**
 * Entry of content/picker.js, injected into a frame when the user invokes
 * Momentsnip. Idempotent: a second injection finds the first through a symbol on
 * globalThis and does nothing, the worker's 'pc/activate' then re-activates.
 * Once nothing of Momentsnip is left in the frame (no bar, pills or notice), its
 * message listener goes and the symbol is cleared (check 10): the next
 * invocation injects it afresh.
 *
 * The exported functions take their deps, so the demo page drives the same code
 * without extension APIs.
 */
import { isBlockedHost, isBlockedUrl, isHttpUrl, LIMITS, PAGE_ESC, type ContentReplies, type StopReason, type ToContent, type ToWorker } from '../shared/contracts';
import { t } from '../shared/i18n';
import { createClipBar } from '../ui/bar';
import { above, createPill, GLASS_SOLID, mountHost, type Pill } from '../ui/pill';
import { currentController, openController, stopState } from './controller';
import { chromeDeps, type ControllerDeps } from './deps';
import { allVideos, captureVideo, findVideos, matchBySrc, trackRect } from './videos';

const GUARD = Symbol.for('momentsnip.picker');
/** boot.js leaves the video whose Clip pill was clicked here: both run in this frame's one isolated world. */
const CLICKED = Symbol.for('momentsnip.clicked');
/** How long the "no video" sentence stays (DESIGN §4: 6 s default toast). */
const NOTICE_MS = 6000;
/** Let the live region exist empty for a moment, so screen readers announce the sentence. */
const HINT_DELAY_MS = 100;

const HINT_CSS =
  '.h{margin:auto;width:fit-content;box-sizing:border-box;max-width:420px;padding:8px 14px;border-radius:6px;pointer-events:none;' +
  `${GLASS_SOLID};color:#faf9f4;` +
  'font:500 13px/1.35 system-ui,sans-serif;box-shadow:0 8px 24px #00000073}' +
  '';

/** Completes the current load reply on either readiness or cancellation. */
let finishWait: (() => void) | undefined;
/** Ends picking here; restoreFocus is false when the user acted in another frame. */
let cancelPicking: ((restoreFocus?: boolean) => void) | null = null;
let extDeps: ControllerDeps | null = null;
/** One set of deps per frame, so the engine is injected once. */
const frameDeps = (): ControllerDeps => (extDeps ??= chromeDeps());
let dismissNotice: (() => void) | null = null;
/** This copy of picker.js has its message listener on (an extension content script, not the demo page). */
let listening = false;

/**
 * Check 10: when nothing of Momentsnip is left in this frame, the message listener goes and the guard
 * is cleared. A microtask later, so a chosen pill, which ends picking just before its bar opens, keeps it.
 */
function releaseWhenIdle(): void {
  if (!listening) return;
  queueMicrotask(() => {
    if (!listening || currentController() || cancelPicking || dismissNotice) return;
    listening = false;
    chrome.runtime.onMessage.removeListener(onMessage);
    delete (globalThis as unknown as Record<symbol, boolean>)[GUARD];
  });
}

/** Opens the bar; when it has closed, this frame may let its listener go. */
function open(video: HTMLVideoElement, deps: ControllerDeps): void {
  void openController(video, deps).closed.then(releaseWhenIdle);
}

/** One short sentence at the bottom of the viewport while picking, also read by screen readers. */
function showHint(win: Window, waiting: boolean): () => void {
  const host = mountHost('momentsnip-hint', HINT_CSS, '<div class="h" role="status"></div>', {
    left: '16px',
    right: '16px',
    top: 'auto',
    bottom: '24px',
  });
  const timer = win.setTimeout(() => {
    host.root.querySelector('.h')!.textContent = t(waiting ? 'waitingHint' : 'pickingHint');
  }, waiting ? 0 : HINT_DELAY_MS);
  return () => {
    win.clearTimeout(timer);
    host.remove();
  };
}

/** Tells the worker picking ended here (a pill, Esc or a click elsewhere), so it ends it in the tab's other frames. */
function notifyPickingEnded(): void {
  if (!globalThis.chrome?.runtime?.id) return;
  const msg: ToWorker = { type: 'pc/picked' };
  void (chrome.runtime.sendMessage(msg) as Promise<unknown>).catch(() => undefined);
}

/** Ends picking in this frame ('pc/cancel-picking': a pill was chosen in another frame). */
export function endPicking(): void {
  cancelPicking?.(false);
}

/**
 * Keep the picker inside clipping ancestors even during a scroll, before
 * IntersectionObserver supplies the final bounds. Only explicit choices
 * traverse parents, and only when their player actually moves.
 */
function visibleChoice(video: HTMLVideoElement, rect: DOMRectReadOnly): DOMRectReadOnly {
  let { left, top, right, bottom } = rect;
  let el: Element | null = video;
  while ((el = above(el))) {
    const style = getComputedStyle(el);
    if (!style.overflow || style.overflow === 'visible' || style.display === 'contents') continue;
    const box = el.getBoundingClientRect();
    if (style.overflowX !== 'visible') {
      left = Math.max(left, box.left);
      right = Math.min(right, box.right);
    }
    if (style.overflowY !== 'visible') {
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
  }
  return new DOMRectReadOnly(left, top, Math.max(0, right-left), Math.max(0, bottom-top));
}

/**
 * One pill per video; choosing one opens the bar on it. Esc or a click elsewhere cancels.
 * `acrossFrames`: other frames show pills from the same activation, so a choice here ends theirs.
 */
function startPicking(
  doc: Document,
  videos: HTMLVideoElement[],
  deps: ControllerDeps,
  acrossFrames = false,
  numbering?: { first: number; total: number },
): void {
  cancelPicking?.();
  const win = doc.defaultView ?? window;
  const pills: Pill[] = [];
  const cleanups: (() => void)[] = [];
  // Where the user was: focus goes back there when picking ends, so the bar's Close can return it too.
  const before = doc.activeElement;
  const cancel = (restoreFocus = true): void => {
    if (cancelPicking !== cancel) return;
    cancelPicking = null;
    finishWait?.();
    for (const off of cleanups) off();
    const onPill = pills.some((p) => p.el.contains(doc.activeElement));
    for (const p of pills) p.destroy();
    if (restoreFocus && before instanceof HTMLElement && before !== doc.body && before.isConnected &&
        (onPill || !doc.activeElement || doc.activeElement === doc.body)) {
      before.focus({ preventScroll: true });
    }
    releaseWhenIdle();
  };
  /** Ends picking here and, for pills from a tab-wide activation, in the other frames too. */
  const end = (): boolean => {
    if (cancelPicking !== cancel) return false;
    cancel();
    if (acrossFrames) notifyPickingEnded();
    return true;
  };
  cancelPicking = cancel;

  const { first = 1, total = videos.length } = numbering ?? {};
  const boxes = videos.map((v) => v.getBoundingClientRect());
  videos.forEach((video, i) => {
    let placed: DOMRectReadOnly | null = null;
    // Players stacked on one spot: each pill keeps its own place, one under the other.
    const under = boxes.slice(0, i).filter((b) => Math.abs(b.left - boxes[i]!.left) < 60 && Math.abs(b.top - boxes[i]!.top) < 36).length * 36;
    const put = (r: DOMRectReadOnly): void => pill.place(under ? new DOMRectReadOnly(r.x, r.y + under, r.width, r.height - under) : r);
    const current = captureVideo(video);
    const pill = createPill({
      label: t('pillClip'),
      // Several identical "Clip this video" buttons could not be told apart, here or across frames.
      ariaLabel: t('pillClipAriaIndex', [String(first + i), String(total)]),
      near: video,
      onClick: () => {
        // A choice that was cancelled meanwhile opens nothing.
        if (!end()) return;
        // A page that is still settling moves its player a little under the pointer. One that moved by a pill's
        // height or more is a feed that put another post there.
        const now = video.getBoundingClientRect();
        if (current() && placed && Math.hypot(now.left - placed.left, now.top - placed.top) < 28) open(video, deps);
      },
    });
    pills.push(pill);
    // End a stale numbered set if SPA navigation replaced one of its videos.
    // Let the registration return its teardown before ending the picker.
    cleanups.push(trackRect(video, rect => {
      if (!current()) return queueMicrotask(end);
      placed = rect;
      put(visibleChoice(video, rect));
    }, put));
  });
  if (videos.length || win === win.top) cleanups.push(showHint(win, !videos.length));

  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    // The path, not the target: an input inside a page's shadow root reaches this listener as its host.
    if (e.composedPath().some((n) => n instanceof Element && n.matches(PAGE_ESC))) return;
    e.preventDefault();
    e.stopPropagation();
    end();
  };
  const onPointer = (e: Event): void => {
    const path = e.composedPath();
    if (!pills.some((p) => path.includes(p.el))) end();
  };
  // Esc is consumed only while the picker is active (DESIGN §6).
  const ac = new AbortController();
  const options = { capture: true, signal: ac.signal };
  // A disappearing choice invalidates the numbering. An unfinished frame
  // without a choice may still be replaced by a player before load.
  if (videos.length) win.addEventListener('pagehide', end, options);
  win.addEventListener('keydown', onKey, options);
  doc.addEventListener('pointerdown', onPointer, { ...options, passive: true });
  cleanups.push(() => ac.abort());
  // The pills sit at the end of the document: bring keyboard and screen-reader users to them. Across frames
  // only the frame with pill 1 takes focus, so frames do not race for it.
  if (first === 1) pills[0]?.focus();
}

/** Handles 'pc/count': eligible videos in this frame, showing nothing. */
export function countVideos(doc: Document): ContentReplies['pc/count'] {
  const { eligible, tooSmall } = findVideos(doc);
  const open = currentController();
  // A frame with an open bar holds a video even if the page shrank it since; the worker then only focuses it.
  if (open?.video.isConnected) return { videos: Math.max(1, eligible.length), tooSmall, open: true };
  return { videos: eligible.length, tooSmall };
}

/**
 * Handles 'pc/activate' in this frame. `mode` comes from the worker after it has
 * counted every frame: 'open' opens the bar (this frame holds the only video),
 * 'pills' shows pills even for one video (other frames have videos too). Without
 * it, one video opens the bar and more show pills. `clicked` (the hover pill's
 * video) or else `srcUrl` (context menu, hover pill) picks one video, even while
 * a bar is open on another. The URL is only a hint: two players may share one,
 * and then each of them gets a pill.
 */
export function activatePicker(
  doc: Document,
  deps: ControllerDeps,
  srcUrl?: string,
  mode?: 'open' | 'pills',
  numbering?: { first: number; total: number },
  clicked?: HTMLVideoElement,
): ContentReplies['pc/activate'] {
  dismissNotice?.();
  const { eligible, tooSmall, covered } = findVideos(doc);
  let byUrl = srcUrl ? matchBySrc(eligible, srcUrl) : [];
  // Chrome's menu names the video under the pointer: that one was in front where it was clicked.
  if (srcUrl && !byUrl.length) byUrl = matchBySrc(covered, srcUrl);
  const match = clicked && [...eligible, ...covered].includes(clicked) ? clicked : byUrl.length === 1 ? byUrl[0] : undefined;
  // Several players of the one URL: only they get pills, and the user picks.
  const choices = byUrl.length > 1 ? byUrl : eligible;
  const bar = currentController();
  if (bar && bar.video.isConnected) {
    // The user chose another video: switch, unless the open bar is busy saving.
    if (match && match !== bar.video && !bar.busy) {
      cancelPicking?.();
      open(match, deps);
    } else bar.focus();
    return { videos: 1, tooSmall: 0 };
  }
  if (srcUrl && !match && choices === eligible && eligible.length) {
    // The player the user pointed at is too small, or has left or changed file. Never open another in its place.
    cancelPicking?.();
    void showNoVideoNotice(doc, deps, matchBySrc(allVideos(doc), srcUrl).length, 'interrupted-player');
  } else if (match || (eligible.length === 1 && mode !== 'pills')) {
    cancelPicking?.();
    open((match ?? eligible[0])!, deps);
  } else if (eligible.length > 0 || mode === 'pills') {
    const across = mode === 'pills';
    // Numbers across the tab only when they fit this frame's pills; otherwise number locally.
    const fits = across && numbering && numbering.first >= 1 && numbering.first + choices.length - 1 <= numbering.total;
    startPicking(doc, choices, deps, across, fits ? numbering : undefined);
  }
  return { videos: match ? 1 : choices.length, tooSmall };
}

/** A visible frame big enough to hold a clippable video, whose document this frame cannot reach. */
function blockedPlayer(f: HTMLIFrameElement): boolean {
  return bigEnough(f) && !f.hasAttribute('srcdoc') && isBlockedUrl(f.src);
}

function bigEnough(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.width >= LIMITS.minVideoWidth && r.height >= LIMITS.minVideoHeight;
}

function unreachableVideoFrames(frames: HTMLIFrameElement[]): HTMLIFrameElement[] {
  return frames.filter((f) => {
    try {
      return bigEnough(f) && !blockedPlayer(f) && !f.contentDocument;
    } catch {
      return true;
    }
  });
}

/**
 * A blocked frame gets a hard stop even with no playable video. Otherwise the
 * top frame gets a temporary notice. A small video takes priority over
 * suggesting all-sites access for a player in an inaccessible frame.
 * `tooSmall` is the worker's count over every frame.
 */
export async function showNoVideoNotice(doc: Document, deps: ControllerDeps, tooSmall = 0, forced?: 'blocked-host' | 'interrupted-player'): Promise<void> {
  if (currentController()) return;
  dismissNotice?.();
  let reason: StopReason = 'no-video';
  const frames: HTMLIFrameElement[] = [];
  let closed: HTMLIFrameElement[] = [];
  if (forced && !tooSmall) reason = forced;
  else if (tooSmall > 0 || findVideos(doc, frames).tooSmall > 0) reason = 'too-small';
  else if ((closed = unreachableVideoFrames(frames)).length) {
    // Keep the listener until the reply. A newer activation cancels this notice.
    const pending = () => { dismissNotice = null; };
    dismissNotice = pending;
    const allSites = (await deps.status().catch(() => ({ allSites: false }))).allSites;
    if (dismissNotice !== pending) return releaseWhenIdle();
    pending();
    // An activation or another notice came while the worker answered: this notice is out of date.
    if (currentController()) return releaseWhenIdle();
    if (!allSites) reason = 'needs-all-sites';
  } else if (frames.some(blockedPlayer)) reason = 'blocked-player';
  else if (allVideos(doc).some(v => {
    const r = v.getBoundingClientRect();
    return bigEnough(v) && (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) &&
      v.duration > 0 && getComputedStyle(v).visibility !== 'hidden';
  })) reason = 'offscreen';
  const win = doc.defaultView ?? window;
  // A player may go full screen; an advertisement that fills as much room may not.
  const player = reason === 'needs-all-sites' ? closed.find((f) => isHttpUrl(f.src) && (f.allowFullscreen || /fullscreen/.test(f.allow))) : undefined;

  const noop = () => {};
  const bar = createClipBar(
    {
      windowStart: 0,
      windowEnd: 0,
      range: { start: 0, end: 0 },
      playhead: 0,
      mode: 'fast',
      state: player
        ? { kind: 'stop', reason, message: t('stopOtherPlayer'), actions: [{ id: 'open-player', label: t('actionOpenPlayer'), primary: true }] }
        : stopState(reason),
      buffered: [],
      played: [],
      modeDetail: '',
      marks: {},
      heights: [],
      height: null,
      maxClip: 0,
    },
    {
      onRangeChange: noop,
      onSave: noop,
      onCancel: noop,
      onClose: () => dismiss(),
      onAction: (id) => {
        if (player) win.open(player.src, '_blank', 'noopener');
        // A page that shuts a player in keeps it from opening tabs too, so the worker opens this one.
        else void chrome.runtime.sendMessage({ type: id === 'open-player' ? 'pc/open-player' : 'pc/open-settings' }).catch(() => {});
        dismiss();
      },
      onPlaySelection: noop,
      onHeight: noop,
    },
  );
  // No video: an off-screen rect docks the bar to the bottom of the viewport (DESIGN §3, rule 3).
  bar.place(new DOMRectReadOnly(0, win.innerHeight + 1, 0, 0), { width: win.innerWidth, height: win.innerHeight });
  // Hard stops stay on Close until dismissed. Only ordinary discovery notices time out.
  let timer: number | undefined;
  const events = new AbortController();
  const dismiss = (): void => {
    if (dismissNotice !== dismiss) return;
    dismissNotice = null;
    events.abort();
    win.clearTimeout(timer);
    bar.destroy();
    releaseWhenIdle();
  };
  dismissNotice = dismiss;
  if (reason !== 'no-video') return bar.focus();
  let hovered = false, focused = false;
  const arm = () => {
    win.clearTimeout(timer);
    if (!hovered && !focused) timer = win.setTimeout(dismiss, NOTICE_MS);
  };
  const opts = { signal: events.signal };
  // The player was only late.
  doc.addEventListener('loadeddata', dismiss, { ...opts, capture: true });
  bar.el.addEventListener('pointerenter', () => { hovered = true; arm(); }, opts);
  bar.el.addEventListener('pointerleave', () => { hovered = false; arm(); }, opts);
  bar.el.addEventListener('focusin', () => { focused = true; arm(); }, opts);
  bar.el.addEventListener('focusout', () => { focused = false; arm(); }, opts);
  arm();
}

type Responder = (reply: ContentReplies[keyof ContentReplies]) => void;

function takeClicked(): HTMLVideoElement | null | undefined {
  const g = globalThis as Record<symbol, unknown>;
  const v = g[CLICKED];
  delete g[CLICKED];
  // Only boot.js can leave this closure in the extension's isolated world.
  // A stale selection must never fall through to a different sole candidate.
  if (typeof v === 'function') return v();
  return v instanceof HTMLVideoElement ? v : undefined;
}

function onMessage(msg: unknown, sender: chrome.runtime.MessageSender, respond: Responder): boolean | undefined {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== 'object') return undefined;
  const m = msg as ToContent;
  // A disabled site must never offer player choices or suggest granting more access.
  if ((m.type === 'pc/activate' || m.type === 'pc/notice') && isBlockedHost(frameDeps().hostname())) {
    void showNoVideoNotice(document, frameDeps(), 0, 'blocked-host');
    respond(m.type === 'pc/notice' ? { ok: true } : { videos: 0, tooSmall: 0 });
    return undefined;
  }
  switch (m.type) {
    case 'pc/count': {
      // A complete single document needs one shadow-root walk and no second worker round trip.
      // Keep exclusions on the normal refusal path and leave loading frames provisional.
      if (m.single && document.readyState === 'complete' && !isBlockedHost(frameDeps().hostname())) {
        // A repeat activation over open pills: give focus back first, so the new one returns it there too.
        cancelPicking?.();
        respond({ ...activatePicker(document, frameDeps()), handled: true });
        releaseWhenIdle();
        return undefined;
      }
      const counted = countVideos(document);
      // A document may still be parsing a player or waiting for an embedded one.
      if (document.readyState !== 'complete') counted.loading = true;
      respond(counted);
      // A loading frame retains the listener until the recount or a cancellation.
      if (!counted.videos && !counted.loading) {
        endPicking();
        releaseWhenIdle();
      }
      return undefined;
    }
    case 'pc/settle': {
      // A second invoke, Escape or a choice cancels this one-shot reply. Do not
      // leave a load listener, even when a subframe blocks the page indefinitely.
      finishWait?.();
      const frames = () => Array.from(document.querySelectorAll('iframe'));
      const initial = new Set(frames());
      let target: Window | HTMLIFrameElement = window;
      const done = () => {
        target.removeEventListener('load', loaded);
        finishWait = undefined;
        respond({ ok: !!cancelPicking && document.readyState === 'complete' });
      };
      // replaceWith can synchronously finish the parent during removal.
      // Inspect the completed mutation before resolving a provisional choice.
      const loaded = () => queueMicrotask(() => {
        if (finishWait !== done) return;
        const next = frames().find(f => !initial.has(f) && f.loading !== 'lazy' &&
          /^https?:/.test(f.src) && f.contentDocument?.URL === 'about:blank');
        if (!next || target !== window) return done();
        target = next;
        next.addEventListener('load', loaded);
      });
      if (!cancelPicking || document.readyState === 'complete') done();
      else {
        finishWait = done;
        window.addEventListener('load', loaded, { once: true });
      }
      return true;
    }
    case 'pc/activate': {
      const { srcUrl, mode } = m;
      // Without numbers these do not fit, and the pills are numbered in this frame.
      const numbering = { first: m.first!, total: m.total! };
      // Only an activation aimed at this frame (hover pill, right-click; no mode) takes the video boot.js
      // left; a tab-wide one leaves it.
      const clicked = mode ? undefined : takeClicked();
      if (clicked === null) {
        // The old player went away during injection. Do not switch targets
        // or report an empty page when another player is already there.
        const videos = allVideos(document).length;
        if (videos) void showNoVideoNotice(document, frameDeps(), 0, 'interrupted-player');
        respond({ videos, tooSmall: 0 });
      } else respond(activatePicker(document, frameDeps(), srcUrl, mode, numbering, clicked));
      releaseWhenIdle();
      return undefined;
    }
    case 'pc/notice':
      if (window === window.top && m.reason === 'no-video') {
        void showNoVideoNotice(document, frameDeps(), m.tooSmall);
      } else releaseWhenIdle();
      break;
    case 'pc/cancel-picking':
      endPicking();
      releaseWhenIdle();
      break;
    case 'pc/ping':
      break;
    default:
      return undefined;
  }
  respond({ ok: true });
}

function install(): void {
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[GUARD]) return;
  g[GUARD] = true;
  listening = true;
  chrome.runtime.onMessage.addListener(onMessage);
}

// Only in an extension content script; the demo page imports the functions above.
if (globalThis.chrome?.runtime?.id && chrome.runtime.onMessage) install();
