import { formatTime } from '../shared/time';
import { xOf, type FieldMap } from './view';
import type { Palette } from './timeline';

// Keep the same temporal cells when expanding the controls.
export function filmColumns(width: number): number {
  return Math.min(10, Math.max(3, Math.round(width / 88)));
}

/** Fills the strip through the user's own player, only when they ask for it: nothing else can read this source. */
export function previewFrames(video: HTMLVideoElement, button: HTMLButtonElement, signal: AbortSignal,
                              columns: () => number, allowed: () => boolean, stopLabel: string,
                              ownSeek?: (time: number) => void) {
  const label = button.textContent;
  let cancel: (() => void) | undefined;
  function start() {
    const duration = video.duration, src = video.currentSrc, poster = video.poster;
    const original = video.currentTime;
    const same = () => video.isConnected && video.currentSrc === src && video.poster === poster &&
      Math.abs(video.duration - duration) <= 0.1 && !video.mediaKeys && !video.srcObject;
    if (signal.aborted || document.hidden || video.error || !allowed() || !same() || !src || !Number.isFinite(duration) || duration <= 0 ||
        video.seeking || video.readyState < 2 || video.seekable.length !== 1 ||
        video.seekable.start(0) > 0.1 || video.seekable.end(0) < duration - 0.1) return;
    const run = new AbortController();
    const opts = {signal: run.signal};
    const count = Math.min(10, Math.max(1, columns()));
    for (const name of ['pointerdown','keydown']) window.addEventListener(name, event => {
      if (button.getRootNode() instanceof ShadowRoot &&
          (button.getRootNode() as ShadowRoot).activeElement === button && name === 'keydown' &&
          ['Enter',' '].includes((event as KeyboardEvent).key)) return;
      // A closed shadow root retargets pointer events. Check the button bounds.
      if (name === 'pointerdown') {
        const r = button.getBoundingClientRect();
        const { clientX, clientY } = event as PointerEvent;
        if (r.width && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) return;
      }
      cancel?.();
    }, {...opts, capture:true});
    // Reddit can stall a seek on its segmented player. Retry once at a
    // different point in the same cell, within the original time budget.
    const reddit = location.hostname === 'www.reddit.com';
    let retry = 0, retried = false;
    run.signal.addEventListener('abort', () => clearTimeout(retry), {once:true});
    const resume = !video.paused;
    let index = 0, target = original;
    const owns = () => same() && video.paused && Math.abs(video.currentTime - target) < 0.1;
    function finish(restore = true) {
      if (run.signal.aborted) return;
      run.abort();
      clearTimeout(timer);
      button.textContent = label;
      cancel = undefined;
      if (restore && owns() && !video.error) {
        ownSeek?.(original);
        try { video.currentTime = original; } catch { /* A site may have detached the source. */ }
        if (resume && !document.hidden) void video.play().catch(() => {});
      }
    }
    const timer = window.setTimeout(() => finish(), 10000);
    cancel = () => finish();
    button.textContent = stopLabel;
    ownSeek?.(original);
    video.pause();
    function advance() {
      if (video.seeking) return;
      if (!owns() || !allowed() || index >= count) return finish();
      clearTimeout(retry);
      const previous = target;
      target = duration * (index++ + 0.5) / count;
      ownSeek?.(target);
      try { video.currentTime = target; } catch { target = previous; return finish(); }
      if (reddit && !retried) retry = window.setTimeout(() => {
        if (!owns() || !allowed() || document.hidden) return finish();
        if (!video.seeking && video.readyState >= 2) return advance();
        retried = true;
        const stalled = target;
        target += Math.min(0.25, duration / count / 8);
        ownSeek?.(target);
        try { video.currentTime = target; } catch { target = stalled; finish(); }
      }, 1250);
    }
    video.addEventListener('seeked', advance, opts);
    video.addEventListener('seeking', () => { if (!owns()) finish(false); }, opts);
    window.addEventListener('pagehide', cancel, opts);
    window.addEventListener('wheel', cancel, {...opts, passive:true, capture:true});
    // Twitch can immediately resume after pause. Allow one correction only
    // during settling, before any seek. Pointer, wheel and key input win.
    let corrected = false;
    video.addEventListener('play', () => {
      if (resume && !corrected && index === 0 && same() && !document.hidden &&
          Math.abs(video.currentTime - original) < 0.1 && allowed()) {
        corrected = true;
        video.pause();
      } else finish(false);
    }, opts);
    for (const name of ['emptied','encrypted','error']) video.addEventListener(name, () => finish(false), opts);
    document.addEventListener('visibilitychange', cancel, opts);
    // Let the host process our pause before the first seek. Some players
    // immediately restart on a seek made in the same task as pause().
    if (resume) {
      const settle = window.setTimeout(advance, 140);
      run.signal.addEventListener('abort', () => clearTimeout(settle), { once: true });
    } else advance();
  }
  button.addEventListener('click', e => {
    if (!e.isTrusted) return;
    if (cancel) cancel();
    else start();
  }, {signal});
  function stop() { cancel?.(); }
  signal.addEventListener('abort', stop, {once:true});
  return stop;
}

/** A picture of the source near `time`, or null when there is none. */
export type FrameReader = (time: number) => Promise<CanvasImageSource | null>;

/** Seconds without a request before the hidden reader gives its connection and decoder back. */
const READER_IDLE_MS = 15_000;

/**
 * Reads pictures from the file the page plays through a second, hidden and muted element, so the user's
 * player never pauses or moves. A MediaSource blob belongs to one element: there it fails and returns null.
 */
export function videoReader(player: HTMLVideoElement, signal: AbortSignal): FrameReader {
  const src = player.currentSrc, duration = player.duration;
  let v: HTMLVideoElement | undefined;
  let dead = false, idle = 0;
  const release = () => {
    clearTimeout(idle);
    const old = v;
    v = undefined;
    old?.removeAttribute('src');
    old?.load();
  };
  signal.addEventListener('abort', release, { once: true });
  const wait = (el: HTMLVideoElement, event: string) => new Promise<boolean>(resolve => {
    const ac = new AbortController();
    const done = (ok: boolean) => {
      clearTimeout(timer);
      ac.abort();
      resolve(ok);
    };
    const timer = window.setTimeout(done, 6000, false);
    el.addEventListener(event, () => done(true), { signal: ac.signal });
    el.addEventListener('error', () => done(false), { signal: ac.signal });
    signal.addEventListener('abort', () => done(false), { signal: ac.signal });
  });
  return async time => {
    if (dead || signal.aborted) return null;
    clearTimeout(idle);
    if (!v) {
      const el = v = document.createElement('video');
      el.muted = true;
      el.preload = 'metadata';
      el.crossOrigin = player.crossOrigin;
      const loaded = wait(el, 'loadedmetadata');
      el.src = src;
      // Another length is another file (a one-time or rotating address): never show its pictures.
      if (!await loaded || Math.abs(el.duration - duration) > 0.5) {
        dead = true;
        release();
        return null;
      }
    }
    const el = v;
    const seeked = wait(el, 'seeked');
    el.currentTime = time;
    const ok = await seeked;
    idle = window.setTimeout(release, READER_IDLE_MS);
    return ok && el === v ? el : null;
  };
}

interface Tile { at: number; tile: HTMLCanvasElement }
const STRIP_TILES = 64, HOVER_TILES = 24;

/**
 * The strip's pictures. They come from what the player shows anyway and from a reader beside it, one request
 * at a time: the pointer's time first, then the empty cells. No pixel readback, nothing stored.
 */
export function filmstrip(video: HTMLVideoElement, signal: AbortSignal, repaint: () => void, columns: () => number,
                          allowed: () => boolean = () => true) {
  const strip = new Map<number, Tile>(), hovered = new Map<number, Tile>();
  let source = '', poster = '', duration = 0;
  let life = new AbortController();
  let viewed = '', moved = 0, settle = 0;
  /** No further read before this: each one decodes the film a second time, beside the one that plays. A time under the pointer waits only for the one before it. */
  let paced = 0, pointed = 0;
  let readers: FrameReader[] = [], extra: FrameReader | undefined;
  let busy = false, misses = 0;
  let want: { time: number; within: number } | undefined;
  let need: number[] = [];
  const tried = new Set<number>();
  function reset() {
    strip.clear();
    hovered.clear();
    tried.clear();
    need = [];
    want = undefined;
    misses = 0;
    source = video.currentSrc;
    poster = video.poster;
    duration = video.duration;
    life.abort();
    life = new AbortController();
    readers = [];
    if (source && Number.isFinite(duration) && duration > 0 && !video.srcObject) readers.push(videoReader(video, life.signal));
    if (extra) readers.push(extra);
    repaint();
  }
  const current = () => source === video.currentSrc && poster === video.poster && !video.mediaKeys &&
    Number.isFinite(duration) && Number.isFinite(video.duration) && Math.abs(duration - video.duration) <= 0.1;
  function sample(e?: Event) {
    if (!current()) reset();
    // Before the first change a player can still draw an empty frame.
    if (!e || e.type === 'loadeddata') return;
    if (!Number.isFinite(duration) || duration <= 0 || video.seeking || video.readyState < 2 || document.hidden) return;
    const at = video.currentTime;
    const bucket = Math.floor(at / Math.min(2, duration / 48));
    if (bucket >= 0 && !strip.has(bucket)) keep(strip, STRIP_TILES, bucket, at, video);
  }
  function keep(into: Map<number, Tile>, max: number, key: number, at: number, from: CanvasImageSource): void {
    const size = from as { videoWidth?: number; videoHeight?: number; width: number; height: number };
    const w = size.videoWidth ?? size.width, h = size.videoHeight ?? size.height;
    if (video.mediaKeys || !w || !h) return;
    const tile = document.createElement('canvas');
    const scale = 192 / Math.max(w, h);
    tile.width = Math.max(1, Math.round(w * scale));
    tile.height = Math.max(1, Math.round(h * scale));
    try {
      const ctx = tile.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(from, 0, 0, tile.width, tile.height);
    } catch { return; /* An unavailable frame leaves a time mark. */ }
    if (into.size >= max) into.delete(into.keys().next().value!);
    into.set(key, { at, tile });
    repaint();
  }
  function nearest(lo: number, hi: number, time: number): Tile | undefined {
    let best: Tile | undefined;
    for (const map of [strip, hovered]) for (const f of map.values()) {
      if (f.at >= lo && f.at < hi && (!best || Math.abs(f.at - time) < Math.abs(best.at - time))) best = f;
    }
    return best;
  }
  const saver = () => !!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
  async function pump(): Promise<void> {
    const read = readers[0];
    if (busy || !read || signal.aborted || document.hidden || saver() || !allowed() || !current()) return;
    const hover = want && !nearest(want.time - want.within, want.time + want.within, want.time) ? want.time : undefined;
    // Cells still sliding under a zoom are not worth a request yet.
    const rest = (hover === undefined ? Math.max(paced, moved + 160) : pointed) - performance.now();
    if (rest > 0) {
      clearTimeout(settle);
      settle = window.setTimeout(() => void pump(), rest + 10);
      return;
    }
    const time = hover ?? need.find(t => !tried.has(t));
    if (time === undefined || (hover !== undefined && tried.has(hover))) return;
    busy = true;
    tried.add(time);
    let frame: CanvasImageSource | null = null;
    const began = performance.now();
    try { frame = await read(time); } catch { /* Treated as a miss below. */ }
    if (frame) {
      const now = performance.now(), spent = now - began;
      paced = Math.max(paced, now + Math.min(500, spent));
      if (hover !== undefined) pointed = now + Math.min(250, spent / 2);
    }
    busy = false;
    if (signal.aborted) return;
    if (read === readers[0]) {
      if (frame) {
        misses = 0;
        if (hover === undefined) keep(strip, STRIP_TILES, -1 - time, time, frame);
        else keep(hovered, HOVER_TILES, time, time, frame);
      } else if (++misses > 1 || !strip.size) {
        // This reader cannot read the source. The next one starts over.
        readers.shift();
        tried.clear();
        misses = 0;
        // None left: the button that asks for pictures comes back.
        if (!readers.length) repaint();
      }
    }
    void pump();
  }
  for (const event of ['loadeddata', 'timeupdate', 'seeked']) video.addEventListener(event, sample, { signal });
  video.addEventListener('emptied', reset, { signal });
  document.addEventListener('visibilitychange', repaint, { signal });
  signal.addEventListener('abort', () => {
    clearTimeout(settle);
    life.abort();
    readers = [];
    strip.clear();
    hovered.clear();
  });
  queueMicrotask(() => { if (!signal.aborted) sample(); });

  const paint = (c: CanvasRenderingContext2D, m: FieldMap, pal: Palette, a: number, b: number,
          time: number, hover: number | null, lit = 1, tall = 60) => {
    // The ring round the selection stands 3 px outside the pictures, above and below.
    const y = 3, h = tall - 6;
    const n = columns(), w = m.width / n;
    c.save();
    c.beginPath();
    c.roundRect(m.x0, y, m.width, h, 13);
    c.clip();
    c.fillStyle = pal.chipBg;
    c.fillRect(m.x0, y, m.width, h);
    const span = m.view.end - m.view.start;
    const valid = current() && !pal.forced;
    const missing: number[] = [];
    for (let i = 0; i < n; i++) {
      const x = m.x0 + i * w;
      const lo = m.view.start + i * span / n, hi = lo + span / n;
      const mid = (lo + hi) / 2;
      const image = valid ? nearest(lo, hi, mid)?.tile : undefined;
      if (image) {
        // Fill the cell and crop, so nobody looks squashed.
        const k = Math.max((w - 1) / image.width, h / image.height);
        const sw = (w - 1) / k, sh = h / k;
        c.drawImage(image, (image.width - sw) / 2, (image.height - sh) / 2, sw, sh, x, y, w - 1, h);
        c.fillStyle = pal.chipBg;
        c.globalAlpha = .66;
        c.fillRect(x, y, Math.min(w, Math.max(0,a - x)), h);
        c.fillRect(Math.max(x,b), y, Math.max(0,x + w - Math.max(x,b)), h);
        c.globalAlpha = 1;
      }
      else {
        missing.push(mid);
        c.fillStyle = pal.forced ? pal.chipBg : pal.track;
        c.fillRect(x, y, w - 1, h);
        c.fillStyle = pal.chipText;
        c.font = '500 11px system-ui';
        c.textAlign = 'center';
        c.fillText(formatTime(lo), x + w / 2, y + h / 2 + 4, w - 4);
      }
    }
    // A save dims the piece it copies and brings it back as it goes.
    if (lit < 1) {
      c.globalAlpha = .55 * (1 - lit);
      c.fillStyle = pal.chipBg;
      c.fillRect(a, y, b - a, h);
    }
    c.restore();
    need = missing;
    const key = m.view.start + '|' + m.view.end;
    if (viewed && viewed !== key) moved = performance.now();
    viewed = key;
    void pump();
    if (b > a) {
      // Around the clip, never over its first or last picture. The bar's two times stand on its upper corners: over a
      // very short clip they keep 16 px between them, and it goes with them.
      const more = Math.max(0, 16 - (b - a)) / 2;
      c.strokeStyle = pal.edge;
      c.lineWidth = 3;
      c.beginPath();
      c.roundRect(a - more - 1.5, 1.5, b - a + 2 * more + 3, h + 3, [0, 0, 8, 8]);
      c.stroke();
    }
    const x = xOf(m, time);
    if (x >= m.x0 && x <= m.x0 + m.width) {
      c.fillStyle = pal.chipBg;
      c.fillRect(x - 2, 0, 4, tall);
      c.fillStyle = pal.play;
      c.fillRect(x - 1, 0, 2, tall);
    }
    if (hover !== null) {
      c.fillStyle = pal.play;
      c.fillRect(hover, y, 1, h);
    }
  };
  return Object.assign(paint, {
    /** Ask for the picture at `time` before anything else; null when the pointer left. */
    look(time: number | null, within = 0): void {
      want = time === null ? undefined : { time, within };
      void pump();
    },
    /** The picture nearest to `time`, no further than `within` seconds away. */
    at(time: number, within: number): HTMLCanvasElement | undefined {
      return current() ? nearest(time - within, time + within, time)?.tile : undefined;
    },
    /** A second way to read this source, for players whose file a hidden element cannot open. */
    use(reader: FrameReader | undefined): void {
      if (reader === extra) return;
      readers = readers.filter(r => r !== extra);
      extra = reader;
      if (reader) readers.push(reader);
      tried.clear();
      repaint();
    },
    /** Whether pictures arrive without touching the user's player. */
    reads: () => readers.length > 0,
  });
}
