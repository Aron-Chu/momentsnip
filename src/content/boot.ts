/**
 * Entry of content/boot.js: registered for every frame only while "Work on all
 * sites" is granted. Budget 3 KB gzip, so it imports only the pill and two tiny
 * helpers, and reads its two labels from chrome.i18n directly.
 *
 * Cost on a page: passive capture 'pointerover' and 'contextmenu' listeners. While
 * the pointer rests on a big enough <video>, or on a player's layer over one, one
 * short timer and one question to the worker (is "Work on all sites" still on?)
 * show the Clip pill; leaving the video and the pill, or scrolling it, hides it.
 * A right-click leaves the video under the pointer for the menu's activation.
 * No polling, no observers.
 */
import { isBlockedHost, type ToWorker, type WorkerReplies } from '../shared/contracts';
import { createPill } from '../ui/pill';

/** Pointer rest before the pill shows. */
const REST_MS = 300;
/**
 * LIMITS.minVideoWidth and minVideoHeight (src/shared/contracts.ts), as literals: importing LIMITS would put
 * the whole object in this bundle. tests/unit/boot.test.ts keeps them equal.
 */
export const MIN_VIDEO_WIDTH = 200;
export const MIN_VIDEO_HEIGHT = 112;
/**
 * The video whose pill was clicked, or that was under the pointer at the last right-click, for the
 * picker to open. Both scripts run in this frame's one isolated world, so the element itself passes:
 * two players of one file, or of blob: sources, which no URL tells apart, open the one clicked.
 */
const CLICKED = Symbol.for('momentsnip.clicked');

interface Shown {
  video: HTMLVideoElement;
  pill: ReturnType<typeof createPill>;
  off: () => void;
}

/** Cancels the pending hover: its timer and its pointerout listener go together. */
let pending: (() => void) | null = null;
let shown: Shown | null = null;

const label = (key: string, fallback: string): string => {
  try {
    return chrome.i18n.getMessage(key) || fallback;
  } catch {
    return fallback;
  }
};

function big(video: HTMLVideoElement): boolean {
  const r = video.getBoundingClientRect();
  return r.width >= MIN_VIDEO_WIDTH && r.height >= MIN_VIDEO_HEIGHT && video.duration > 0;
}

function hide(): void {
  pending?.();
  if (!shown) return;
  shown.off();
  shown.pill.destroy();
  shown = null;
}

// Keep one listener set per isolated world, even after a repeated injection.
const world = globalThis as typeof globalThis & { momentsnipBoot?: boolean };

function stopListening(): void {
  delete world.momentsnipBoot;
  hide();
  document.removeEventListener('pointerover', onOver, true);
  document.removeEventListener('contextmenu', onMenu, true);
  chrome.runtime.onMessage.removeListener(onPower);
}

// A synchronous throw means this injection was orphaned by an extension reload.
// A rejected reply alone can be a transient worker failure.
async function send<M extends Extract<ToWorker, { type: 'pc/status' | 'pc/activate-frame' }>>(msg: M): Promise<WorkerReplies[M['type']] | undefined> {
  try {
    return chrome.runtime.sendMessage(msg).catch(() => undefined);
  } catch {
    stopListening();
    return undefined;
  }
}

async function clip(video: HTMLVideoElement): Promise<void> {
  hide();
  const src = video.currentSrc;
  const msg: Extract<ToWorker, { type: 'pc/activate-frame' }> = { type: 'pc/activate-frame' };
  if (/^https?:/.test(src)) msg.srcUrl = src;
  const g = globalThis as Record<symbol, unknown>;
  g[CLICKED] = video;
  await send(msg);
  if (g[CLICKED] === video) delete g[CLICKED];
}

/** `hit` is what the pointer rests on: the video, or a player's layer over it. */
function show(video: HTMLVideoElement, hit: Element): void {
  hide();
  if (!video.isConnected || !big(video)) return;
  const pill = createPill({
    label: label('pillClip', 'Clip'),
    ariaLabel: label('pillClipAria', 'Clip this video'),
    onClick: () => clip(video),
  });
  // Placed once: scrolling the page, or whatever scrolls the player, hides it (a chat scrolling beside it does not).
  pill.place(video.getBoundingClientRect());
  const els = [video, hit, pill.el];
  // Hide once the pointer is on none of them.
  const onOut = (e: Event): void => {
    const to = (e as PointerEvent).relatedTarget as Node | null;
    if (to && els.some((el) => el.contains(to))) return;
    hide();
  };
  const onScroll = (e: Event): void => {
    if ((e.target as Node).contains?.(hit)) hide();
  };
  const ac = new AbortController();
  const options = { passive: true, signal: ac.signal };
  for (const el of els) el.addEventListener('pointerout', onOut, options);
  addEventListener('scroll', onScroll, { ...options, capture: true });
  shown = { video, pill, off: () => ac.abort() };
}

const isVideo = (n: unknown): n is HTMLVideoElement => n instanceof HTMLVideoElement;

/**
 * The video under the pointer: on the event's path, else beneath what covers it there (a player's
 * click layer over the picture), looked up in the document or shadow root the pointer is in. Never
 * beneath Momentsnip's own bar, pills or hint (the page sees their hosts): a bar opening under the
 * pointer would show the pill again on the video below it.
 */
function under(e: MouseEvent): HTMLVideoElement | undefined {
  if ((e.target as Element).localName?.startsWith('momentsnip-')) return;
  const path = e.composedPath();
  const root = (path[0] as Node | undefined)?.getRootNode() as Document | ShadowRoot | undefined;
  return path.find(isVideo) ?? root?.elementsFromPoint?.(e.clientX, e.clientY).find(isVideo);
}

function onOver(e: PointerEvent): void {
  // Removing a picker pill exposes the video underneath, even without mouse movement.
  if ((globalThis as Record<symbol, unknown>)[Symbol.for('momentsnip.picker')]) return;
  const target = under(e);
  if (!target || shown?.video === target) return;
  // Shadow DOM shows this listener the host: its pointerout comes when the pointer leaves the host.
  const hit = e.target as Element;
  pending?.();
  if (!big(target)) return;
  let timer = 0;
  const cancel = (): void => {
    clearTimeout(timer);
    hit.removeEventListener('pointerout', cancel);
    if (pending === cancel) pending = null;
  };
  hit.addEventListener('pointerout', cancel, { passive: true });
  pending = cancel;
  timer = window.setTimeout(async () => {
    const yes = (await send({ type: 'pc/status' }))?.allSites;
    if (yes === false) stopListening();
    else if (yes && pending === cancel) show(target, hit);
  }, REST_MS);
}

/**
 * A right-click leaves the video under the pointer (or none) for the menu's activation, also when a
 * player's layer covers it and Chrome offers only the page's menu. Each right-click replaces it, and
 * the menu takes over from the pill: it hides, so none stays over a player whose bar then opens.
 */
function onMenu(e: MouseEvent): void {
  hide();
  (globalThis as Record<symbol, unknown>)[CLICKED] = under(e);
}

function onPower(m: { type?: string } | undefined): void {
  if (m?.type === 'pc/off') stopListening();
}

if (!isBlockedHost(location.hostname) && !world.momentsnipBoot) {
  world.momentsnipBoot = true;
  document.addEventListener('pointerover', onOver, { capture: true, passive: true });
  document.addEventListener('contextmenu', onMenu, { capture: true, passive: true });
  // "Work on all sites" was turned off (src/background/power.ts): the Clip button goes now.
  chrome.runtime.onMessage.addListener(onPower);
}
