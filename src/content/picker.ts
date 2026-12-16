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
import { LIMITS, type ContentReplies, type StopReason, type ToContent, type ToWorker } from '../shared/contracts';
import { t } from '../shared/i18n';
import { createClipBar } from '../ui/bar';
import { createPill, GLASS, GLASS_SOLID, mountHost, type Pill } from '../ui/pill';
import { currentController, openController, stopMessage } from './controller';
import { chromeDeps, type ControllerDeps } from './deps';
import { findVideos, matchBySrc, trackRect } from './videos';

const GUARD = Symbol.for('momentsnip.picker');
/** boot.js leaves the video whose Clip pill was clicked here: both run in this frame's one isolated world. */
const CLICKED = Symbol.for('momentsnip.clicked');
/** How long the "no video" sentence stays (DESIGN §4: 6 s default toast). */
const NOTICE_MS = 6000;
/** Let the live region exist empty for a moment, so screen readers announce the sentence. */
const HINT_DELAY_MS = 100;

/** Esc typed here belongs to the page (DESIGN §6: never from page inputs or dialogs). */
const PAGE_ESC = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),dialog,[role=dialog],[role=alertdialog]';

const HINT_CSS =
  ':host{all:initial}.w{display:flex;justify-content:center}' +
  '.h{all:initial;box-sizing:border-box;max-width:min(420px,calc(100vw - 32px));padding:8px 14px;border-radius:999px;pointer-events:none;' +
  `${GLASS};color:#fafafa;` +
  'font:500 13px/1.35 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;box-shadow:0 8px 24px rgb(0 0 0/.45)}' +
  `@media (prefers-reduced-transparency:reduce){.h{${GLASS_SOLID}}}` +
  '@media (forced-colors:active){.h{border-color:ButtonText;background:Canvas;color:CanvasText}}';

/** Ends picking here; `restoreFocus` is false when the user acted in another frame. */
let cancelPicking: ((restoreFocus?: boolean) => void) | null = null;
let extDeps: ControllerDeps | null = null;
/** One set of deps per frame, so the engine is injected once. */
const frameDeps = (): ControllerDeps => (extDeps ??= chromeDeps());
let dismissNotice: (() => void) | null = null;
/** Bumped by each activation and notice: a notice still waiting for the worker shows only if it is the last. */
let noticeTurn = 0;
/** A notice is waiting for the worker's status before it shows. */
let noticePending = false;
/** This copy of picker.js has its message listener on (an extension content script, not the demo page). */
let listening = false;

/**
 * Check 10: when nothing of Momentsnip is left in this frame, the message listener goes and the guard
 * is cleared. A microtask later, so a chosen pill, which ends picking just before its bar opens, keeps it.
 */
function releaseWhenIdle(): void {
  if (!listening) return;
  queueMicrotask(() => {
    if (!listening || currentController() || cancelPicking || dismissNotice || noticePending) return;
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
function showHint(win: Window): () => void {
  const host = mountHost('momentsnip-hint', HINT_CSS, '<div class="w"><div class="h" role="status" aria-live="polite"></div></div>', {
    left: '0',
    right: '0',
    top: 'auto',
    bottom: '24px',
  });
  const timer = win.setTimeout(() => {
    host.root.querySelector('.h')!.textContent = t('pickingHint');
  }, HINT_DELAY_MS);
  return () => {
    win.clearTimeout(timer);
    host.remove();
  };
}

/** Tells the worker picking ended here (a pill, Esc or a click elsewhere), so it ends it in the tab's other frames. */
function notifyPickingEnded(): void {
  if (typeof chrome === 'undefined' || !chrome.runtime?.id) return;
  const msg: ToWorker = { type: 'pc/picked' };
  void (chrome.runtime.sendMessage(msg) as Promise<unknown>).catch(() => undefined);
}

/** Ends picking in this frame ('pc/cancel-picking': a pill was chosen in another frame). */
export function endPicking(): void {
  cancelPicking?.(false);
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
  const before = doc.activeElement instanceof HTMLElement && doc.activeElement !== doc.body ? doc.activeElement : null;
  const cancel = (restoreFocus = true): void => {
    if (cancelPicking !== cancel) return;
    cancelPicking = null;
    for (const off of cleanups.splice(0)) off();
    const active = doc.activeElement;
    const onPill = !!active && pills.some((p) => p.el === active || p.el.contains(active));
    for (const p of pills) p.destroy();
    if (restoreFocus && before?.isConnected && (onPill || !doc.activeElement || doc.activeElement === doc.body)) {
      before.focus({ preventScroll: true });
    }
    releaseWhenIdle();
  };
  /** Ends picking here and, for pills from a tab-wide activation, in the other frames too. */
  const end = (): void => {
    cancel();
    if (acrossFrames) notifyPickingEnded();
  };
  cancelPicking = cancel;

  const first = numbering?.first ?? 1;
  const total = numbering?.total ?? videos.length;
  videos.forEach((video, i) => {
    const pill = createPill({
      label: t('pillClip'),
      // Several identical "Clip this video" buttons could not be told apart, here or across frames.
      ariaLabel: t('pillClipAriaIndex', [String(first + i), String(total)]),
      onClick: () => {
        end();
        open(video, deps);
      },
    });
    pills.push(pill);
    cleanups.push(trackRect(video, (rect) => pill.place(rect)));
  });
  cleanups.push(showHint(win));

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
  win.addEventListener('keydown', onKey, true);
  doc.addEventListener('pointerdown', onPointer, { capture: true, passive: true });
  cleanups.push(() => {
    win.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('pointerdown', onPointer, { capture: true });
  });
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
  noticeTurn++;
  noticePending = false; // a notice still waiting is out of date now
  const { eligible, tooSmall } = findVideos(doc);
  const byUrl = srcUrl ? matchBySrc(eligible, srcUrl) : [];
  const match = (clicked && eligible.includes(clicked) ? clicked : null) ?? (byUrl.length === 1 ? byUrl[0]! : null);
  // Several players of the one URL: only they get pills, and the user picks.
  const choices = byUrl.length > 1 ? byUrl : eligible;
  const bar = currentController();
  if (bar && bar.video.isConnected) {
    // The user chose another video: switch, unless the open bar is busy saving or recording.
    if (match && match !== bar.video && !bar.busy) {
      cancelPicking?.();
      open(match, deps);
    } else bar.focus();
    return { videos: 1, tooSmall: 0 };
  }
  if (match || (eligible.length === 1 && mode !== 'pills')) {
    cancelPicking?.();
    open((match ?? eligible[0])!, deps);
  } else if (eligible.length > 0) {
    const across = mode === 'pills';
    // Numbers across the tab only when they fit this frame's pills; otherwise number locally.
    const fits = across && numbering && numbering.first >= 1 && numbering.first + choices.length - 1 <= numbering.total;
    startPicking(doc, choices, deps, across, fits ? numbering : undefined);
  }
  return { videos: match ? 1 : choices.length, tooSmall };
}

/** A visible frame big enough to hold a clippable video, whose document this frame cannot reach. */
function hasUnreachableVideoFrame(doc: Document): boolean {
  for (const f of doc.querySelectorAll<HTMLIFrameElement>('iframe, frame')) {
    const r = f.getBoundingClientRect();
    if (r.width < LIMITS.minVideoWidth || r.height < LIMITS.minVideoHeight) continue;
    let reachable = false;
    try {
      reachable = f.contentDocument !== null;
    } catch {
      /* cross-origin */
    }
    if (!reachable) return true;
  }
  return false;
}

/**
 * Top frame only: no frame found a video. One short sentence in the bar's stop
 * layout, then it goes away. Too small wins (the video is there); "Work on all
 * sites" is suggested only when a big enough frame from another site might hold
 * the video; otherwise no video. `tooSmall` is the worker's count over every frame.
 */
export async function showNoVideoNotice(doc: Document, deps: ControllerDeps, tooSmall = 0): Promise<void> {
  if (currentController()) return;
  dismissNotice?.();
  const turn = ++noticeTurn;
  let reason: StopReason = 'no-video';
  if (tooSmall > 0 || findVideos(doc).tooSmall > 0) reason = 'too-small';
  else if (hasUnreachableVideoFrame(doc)) {
    noticePending = true;
    const allSites = (await deps.status().catch(() => ({ allSites: false }))).allSites;
    if (turn === noticeTurn) noticePending = false;
    // An activation or another notice came while the worker answered: this notice is out of date.
    if (turn !== noticeTurn || currentController()) return releaseWhenIdle();
    if (!allSites) reason = 'needs-all-sites';
  }
  const win = doc.defaultView ?? window;

  const bar = createClipBar(
    {
      windowStart: 0,
      windowEnd: 0,
      range: { start: 0, end: 0 },
      playhead: 0,
      mode: 'fast',
      state: { kind: 'stop', reason, message: stopMessage(reason) },
      buffered: [],
      played: [],
      modeDetail: '',
      marks: {},
      heights: [],
      height: null,
      maxClip: 0,
    },
    {
      onRangeChange: () => undefined,
      onSave: () => undefined,
      onCancel: () => undefined,
      onClose: () => dismiss(),
      onAction: () => dismiss(),
      onPlaySelection: () => undefined,
      onHeight: () => undefined,
    },
  );
  // No video: an off-screen rect docks the bar to the bottom of the viewport (DESIGN §3, rule 3).
  bar.place(new DOMRectReadOnly(0, win.innerHeight + 1, 0, 0), { width: win.innerWidth, height: win.innerHeight });
  // A self-dismissing toast; the single timer clears itself or is cleared on close.
  const timer = win.setTimeout(() => dismiss(), NOTICE_MS);
  const dismiss = (): void => {
    if (dismissNotice !== dismiss) return;
    dismissNotice = null;
    win.clearTimeout(timer);
    bar.destroy();
    releaseWhenIdle();
  };
  dismissNotice = dismiss;
}

type Responder = (reply: ContentReplies[keyof ContentReplies]) => void;

function takeClicked(): HTMLVideoElement | undefined {
  const g = globalThis as Record<symbol, unknown>;
  const v = g[CLICKED];
  delete g[CLICKED];
  return v instanceof HTMLVideoElement ? v : undefined;
}

function onMessage(msg: unknown, sender: chrome.runtime.MessageSender, respond: Responder): boolean | undefined {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== 'object') return undefined;
  const m = msg as ToContent;
  switch (m.type) {
    case 'pc/count': {
      const counted = countVideos(document);
      respond(counted);
      // Nothing to show here: the worker sends this frame nothing more (a notice injects picker.js again).
      if (counted.videos === 0 && !counted.open) releaseWhenIdle();
      return undefined;
    }
    case 'pc/activate': {
      const srcUrl = typeof m.srcUrl === 'string' ? m.srcUrl : undefined;
      const mode = m.mode === 'open' || m.mode === 'pills' ? m.mode : undefined;
      const int = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);
      const numbering = int(m.first) && int(m.total) ? { first: m.first, total: m.total } : undefined;
      // Only an activation aimed at this frame (hover pill, right-click; no mode) takes the video boot.js
      // left; a tab-wide one leaves it.
      respond(activatePicker(document, frameDeps(), srcUrl, mode, numbering, mode ? undefined : takeClicked()));
      releaseWhenIdle();
      return undefined;
    }
    case 'pc/notice':
      if (window === window.top && m.reason === 'no-video') {
        const tooSmall = typeof m.tooSmall === 'number' && m.tooSmall > 0 ? m.tooSmall : 0;
        void showNoVideoNotice(document, frameDeps(), tooSmall);
      } else releaseWhenIdle();
      respond({ ok: true });
      return undefined;
    case 'pc/ping':
      respond({ ok: true });
      return undefined;
    case 'pc/cancel-picking':
      endPicking();
      respond({ ok: true });
      releaseWhenIdle();
      return undefined;
    default:
      return undefined;
  }
}

function install(): void {
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[GUARD]) return;
  g[GUARD] = true;
  listening = true;
  chrome.runtime.onMessage.addListener(onMessage);
}

// Only in an extension content script; the demo page imports the functions above.
if (typeof chrome !== 'undefined' && chrome.runtime?.id && chrome.runtime.onMessage) install();
