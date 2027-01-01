/**
 * The optional hover control and right-click targeting. No page polling, media
 * fetching or idle layout checks. Only the optional all-sites grant injects it.
 */
import { isBlockedHost, isBlockedUrl, type ToWorker } from '../shared/contracts';
import { hoverButton } from '../ui/pill';
import { captureVideo, sameRect, watchShift } from './videos';

const REST_MS = 300;
export const MIN_VIDEO_WIDTH = 200;
export const MIN_VIDEO_HEIGHT = 112;
const CLICKED = Symbol.for('momentsnip.clicked');
const world = globalThis as typeof globalThis & { momentsnipBoot?: boolean };
const isolated = globalThis as Record<symbol, unknown>;
const picking = () => isolated[Symbol.for('momentsnip.picker')];
const passive = { capture: true, passive: true };
let active: HTMLVideoElement | undefined;
let stop: (() => void) | undefined;
let pending: PointerEvent | undefined;
function drop() {
  pending = undefined;
  document.removeEventListener('pointerdown', drop, true);
}
let enabled = false,
  loaded = false,
  right = false;

const isVideo = (n: unknown): n is HTMLVideoElement => n instanceof HTMLVideoElement;
function under(e: MouseEvent): HTMLVideoElement | undefined {
  if ((e.target as Element).localName?.startsWith('momentsnip-')) return;
  const path = e.composedPath();
  const root = ((path[0] ?? e.target) as Node | null)?.getRootNode() as Document | ShadowRoot | undefined;
  return path.find(isVideo) ?? root?.elementsFromPoint?.(e.clientX, e.clientY).find(isVideo);
}

function setHover(value?: { quiet?: boolean; hover?: boolean; right?: boolean; skip?: string[] }) {
  const initial = !loaded;
  loaded = true;
  if (!world.momentsnipBoot) return;
  const nextRight = value?.right === true;
  if (right !== nextRight) stop?.();
  right = nextRight;
  // The optional list comes from the user. Match the player and its embedding
  // origins in this frame, without sending an address to storage or the worker.
  const skip = value?.skip;
  enabled =
    value?.hover !== false &&
    value?.quiet !== true &&
    !(
      Array.isArray(skip) &&
      (isBlockedHost(location.hostname, skip) ||
        Array.from(location.ancestorOrigins ?? []).some((o) => isBlockedUrl(o, skip)))
    );
  if (!enabled) {
    document.removeEventListener('pointerover', onOver, true);
    document.removeEventListener('pause', paused, true);
    stop?.();
  } else if (!initial) {
    document.addEventListener('pointerover', onOver, passive);
    document.addEventListener('pause', paused, passive);
  }
  if (pending) {
    const e = pending;
    drop();
    if (enabled && (e.target as Element)?.matches?.(':hover')) onOver(e);
  }
}
function changed(changes: Record<string, chrome.storage.StorageChange>) {
  if (changes.barView) setHover(changes.barView.newValue);
}

function shutdown() {
  setHover({ hover: false });
  delete world.momentsnipBoot;
  document.removeEventListener('contextmenu', onMenu, true);
  try {
    chrome.runtime.onMessage.removeListener(onPower);
    chrome.storage.local.onChanged.removeListener(changed);
  } catch {
    /* The previous extension world was invalidated. */
  }
}

async function send(msg: ToWorker) {
  try {
    return chrome.runtime.sendMessage(msg).catch(() => undefined);
  } catch {
    shutdown();
  }
}

async function clip(video: HTMLVideoElement) {
  const src = video.currentSrc;
  const chosen = isolated[CLICKED] = captureVideo(video);
  await send({ type: 'pc/activate-frame', ...(/^https?:/.test(src) ? { srcUrl: src } : {}) });
  if (isolated[CLICKED] === chosen) delete isolated[CLICKED];
}

function onOver(e: PointerEvent) {
  // Do not start detection or a timer until local preferences are known.
  if (!loaded) {
    // A scroll keeps it: setHover() asks again what is under the pointer.
    // A delivered event loses its path, and with it a player in a shadow tree: keep what onOver() reads.
    const { target, clientX, clientY, pointerType } = e, path = e.composedPath().slice(0, 1);
    pending = { target, clientX, clientY, pointerType, composedPath: () => path } as unknown as PointerEvent;
    document.addEventListener('pointerdown', drop, passive);
    return;
  }
  if (!enabled || picking() || e.pointerType === 'touch') return;
  const video = under(e);
  if (!video || active === video) return;
  arm(video, e.target as Element);
}

function arm(video: HTMLVideoElement, hit: Element) {
  stop?.();
  const r = video.getBoundingClientRect();
  if (r.width < MIN_VIDEO_WIDTH || r.height < MIN_VIDEO_HEIGHT) return;

  let current = video.currentSrc ? captureVideo(video) : undefined;
  active = video;
  const ac = new AbortController();
  const opts = { ...passive, signal: ac.signal };
  let visible: DOMRectReadOnly | null = null;
  let button: HTMLElement | undefined, watch: IntersectionObserver | undefined, size: ResizeObserver | undefined;
  function clear() {
    if (stop !== clear) return;
    stop = active = undefined;
    ac.abort();
    clearTimeout(timer);
    watch?.disconnect();
    size?.disconnect();
    button?.remove();
  }
  stop = clear;
  // A feed can discard its click layer, keep the video and move the underlying
  // post without dispatching a pointerout. Never identify it by that layer alone.
  function valid() {
    if (
      stop !== clear ||
      !hit.isConnected ||
      !video.isConnected ||
      picking() ||
      (current && !current())
    )
      return false;
    return sameRect(r, video.getBoundingClientRect());
  }
  const moved = () => {
    if (!valid()) clear();
  };
  const leave = (e: Event) => {
    const to = (e as PointerEvent).relatedTarget as Node | null;
    if (!(to instanceof Node) || !(video.contains(to) || hit.contains(to) || button?.contains(to))) clear();
  };
  // A queued scroll event can arrive after the pointer has reached a player.
  // Invalidate only if the player actually moved since pointerover.
  const scroll = () => {
    if (valid()) return;
    clear();
    // Re-arm the rest delay only for this still-hovered target. Scrolling
    // again cancels that delay. Never wake a discarded layer or old source.
    if (current?.() && hit.matches(':hover')) arm(video, hit);
  };
  document.addEventListener('keydown', e => { if (e.key === 'Escape') clear(); }, opts);
  const show = async () => {
    if (!valid() || !(video.duration > 0)) return clear();
    current = captureVideo(video);
    const yes = (await send({ type: 'pc/status' }))?.allSites;
    if (yes === false) return shutdown();
    if (!yes || !valid()) return clear();
    // Use the portion visible through all scroll containers. A fixed button
    // placed at the raw video corner can cover an unrelated post or header.
    watch = watchShift(video, r, clear, (box) => {
      if (!valid() || box.width < 110 || box.height < 54) return clear();
      if (button) {
        if (!sameRect(visible, box)) clear();
        return;
      }
      visible = box;
      const x = right ? box.right - 10 : box.left + 10, y = box.top + 10;
      // IntersectionObserver clips scroll containers but cannot see a sticky header.
      const top = document.elementFromPoint(x, y);
      if (top !== video && top !== hit && !video.parentElement?.contains(top)) return clear();
      button = hoverButton(x, y, right, () => {
        const ok = valid();
        clear();
        if (ok) void clip(video);
      }, video);
      if (!button) return clear();
      button.addEventListener('pointerout', leave, opts);
    });
    moved();
  };
  const timer = setTimeout(() => {
    if (!valid()) return clear();
    size = new ResizeObserver(moved);
    size.observe(video);
    // A feed can attach the source after the pointer has already stopped.
    // Wait for that player only, and cancel on leave, scroll or replacement.
    if (video.readyState || video.error) void show();
    else {
      video.addEventListener('loadedmetadata', show, { ...opts, once: true });
      video.addEventListener('error', clear, opts);
    }
  }, REST_MS);
  for (const el of [hit, video]) el.addEventListener('pointerout', leave, opts);
  addEventListener('scroll', scroll, opts);
  if (video.getRootNode() !== document) video.getRootNode().addEventListener('scroll', scroll, opts);
  // Video metadata also fires a non-bubbling resize. Let ResizeObserver
  // handle actual player size changes, and listen here only to the viewport.
  addEventListener('resize', clear, { signal: ac.signal });
  addEventListener('pagehide', clear, opts);
  document.addEventListener('fullscreenchange', clear, opts);
  document.addEventListener('visibilitychange', clear, opts);
  video.addEventListener('emptied', clear, opts);
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!button || !event.composedPath().includes(button)) clear();
    },
    opts,
  );
}

// Pause can replace a feed's click layer without a fresh pointerover.
function paused(e: Event) {
  const video = e.target;
  if (!enabled || picking() || !isVideo(video) || video.ended) return;
  const r = video.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  if (hit && hit.matches(':hover') && video.parentElement?.contains(hit)) arm(video, hit);
}

function onMenu(e: MouseEvent) {
  stop?.();
  const target = under(e);
  isolated[CLICKED] = target && captureVideo(target);
}
function onPower(m: { type?: string } | undefined) {
  if (m?.type === 'pc/off') shutdown();
  else if (m?.type === 'pc/count' || m?.type === 'pc/activate') stop?.();
}

if (!isBlockedHost(location.hostname) && !world.momentsnipBoot) {
  world.momentsnipBoot = true;
  chrome.runtime.onMessage.addListener(onPower);
  document.addEventListener('contextmenu', onMenu, passive);
  document.addEventListener('pause', paused, passive);
  document.addEventListener('pointerover', onOver, passive);
  chrome.storage.local.onChanged.addListener(changed);
  // A concurrent write wins over the startup snapshot. Failed reads stay quiet.
  void chrome.storage.local
    .get('barView')
    .then((v) => {
      if (!loaded) setHover(v.barView);
    })
    .catch(() => {
      if (!loaded) setHover({ hover: false });
    });
}
