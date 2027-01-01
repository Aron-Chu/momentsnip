/**
 * The timeline canvas: the film (filmstrip.ts) with the clip's frame, the playhead and, once zoomed in, a line for the
 * whole video. Owns the bar's one requestAnimationFrame loop, which stops as soon as nothing moves.
 * Frames only write: sizes arrive through resize() (from a ResizeObserver).
 */
import type { ClipRange, TimeSpan } from '../shared/contracts';
import { clamp } from '../shared/contracts';
import type { filmstrip } from './filmstrip';
import {
  clampView,
  fullView,
  isZoomed,
  lerpView,
  xOf,
  type FieldMap,
  type View,
} from './view';

/** Geometry, CSS px. */
export const G = {
  height: 86,
  pad: 16,
} as const;

export interface Scene {
  ws: number;
  we: number;
  range: ClipRange;
  playhead: number;
  buffered: readonly TimeSpan[];
  played: readonly TimeSpan[];
  segments: readonly number[];
  chapters: readonly number[];
}

interface FrameInfo {
  /** Handle centres, px from the canvas' left edge. */
  xa: number;
  xb: number;
}

export interface Timeline {
  readonly scene: Scene;
  update(patch: Partial<Scene>): void;
  /** The mapping the user sees right now. */
  map(): FieldMap;
  /** The view being moved to (or shown). */
  target(): View;
  railMap(): FieldMap;
  /** 'drive': edges follow 1:1; 'settle': 180 ms expo; 'jump': no motion. */
  setRange(r: ClipRange, how: 'drive' | 'settle' | 'jump', moving?: 'start' | 'end' | 'both'): void;
  setOver(px: number): void;
  setHover(x: number | null): void;
  setLocked(on: boolean): void;
  /** How bright the selected pictures are: 1 is normal, 0 is dimmed as when a save begins, below 0 a gap in the film. */
  setLit(to: number, ms?: number): void;
  /** The selected piece of film as a picture of its own, without the playhead. */
  cut(): HTMLCanvasElement | undefined;
  zoomTo(v: View, animate: boolean): void;
  zoomed(): boolean;
  resize(width: number, dpr: number, height?: number): void;
  setPalette(p: Palette): void;
  kick(): void;
  destroy(): void;
}

export interface Palette {
  forced: boolean;
  /** The clip on a strip without a film. */
  lit: string;
  /** The frame around the clip. */
  edge: string;
  play: string;
  track: string;
  loaded: string;
  chipBg: string;
  chipText: string;
}

/**
 * Every meaningful mark is at least 3:1 on the bar's warm ink ground (rgb(36 28 33), and the glass of it over a
 * white page). Lime (the one accent, --sc-accent) means "selected"; everything else is a warm grey.
 */
export const DARK: Palette = {
  forced: false,
  lit: '#e8ff5a',
  edge: '#e8ff5a',
  play: '#faf9f4',
  track: '#ffffff1f',
  loaded: '#8c7c76',
  chipBg: '#2f262b',
  chipText: '#faf9f4',
};

/** Forced colours: system colours read from probe elements (the canvas is not adjusted by the browser). */
export function forcedPalette(text: string, gray: string, hi: string, canvas: string): Palette {
  return {
    forced: true,
    lit: hi,
    edge: hi,
    play: text,
    track: gray,
    loaded: text,
    chipBg: canvas,
    chipText: text,
  };
}

// cubic-bezier(.16,1,.3,1) is close to an exponential ease-out; this keeps the bundle free of a bezier solver.
const expo = (k: number): number => (k >= 1 ? 1 : (1 - Math.pow(2, -10 * k)) / (1 - 1 / 1024));
const easeOut = (k: number): number => 1 - Math.pow(1 - clamp(k, 0, 1), 3);

interface Tween {
  x: number;
  from: number;
  to: number;
  t0: number;
  ms: number;
}
const tw = (x: number): Tween => ({ x, from: x, to: x, t0: 0, ms: 0 });
function go(t: Tween, to: number, ms: number, now: number): void {
  if (ms <= 0) {
    t.x = t.from = t.to = to;
    t.ms = 0;
    return;
  }
  t.from = t.x;
  t.to = to;
  t.t0 = now;
  t.ms = ms;
}
function step(t: Tween, now: number, ease: (k: number) => number): boolean {
  if (!t.ms) return false;
  const k = Math.min(1, (now - t.t0) / t.ms);
  t.x = t.from + (t.to - t.from) * ease(k);
  if (k >= 1) t.ms = 0;
  return true;
}

export function createTimeline(
  canvas: HTMLCanvasElement,
  opts: { film?: ReturnType<typeof filmstrip>; onFrame(f: FrameInfo): void; reducedMotion(): boolean },
): Timeline {
  const ctx = canvas.getContext('2d');
  const scene: Scene = {
    ws: 0,
    we: 1,
    range: { start: 0, end: 1 },
    playhead: 0,
    buffered: [],
    played: [],
    segments: [],
    chapters: [],
  };
  let pal = DARK;
  let W = 0;
  /** How tall the film strip is drawn, its ring included. */
  let H = 60;
  let dpr = 1;
  let raf = 0;
  let dead = false;

  const a = tw(0);
  const b = tw(1);
  const lit = tw(1);
  let viewFrom: View = fullView(0, 1);
  let viewTo: View = fullView(0, 1);
  const viewK = tw(1);
  let over = 0;
  let moving: 'start' | 'end' | 'both' = 'end';
  let locked = false;
  let hoverX: number | null = null;

  const now0 = (): number => performance.now();
  const rm = (): boolean => opts.reducedMotion();

  const view = (): View => (viewK.ms ? lerpView(viewFrom, viewTo, viewK.x) : viewTo);
  const map = (): FieldMap => ({ x0: G.pad, width: Math.max(1, W - 2 * G.pad), view: view() });
  const railMap = (): FieldMap => ({ x0: G.pad, width: Math.max(1, W - 2 * G.pad), view: fullView(scene.ws, scene.we) });

  function kick(): void {
    if (!raf && !dead) raf = requestAnimationFrame(frame);
  }

  function frame(now: number): void {
    raf = 0;
    if (dead || !ctx || W <= 0) return;
    let more = false;
    more = step(a, now, expo) || more;
    more = step(b, now, expo) || more;
    more = step(viewK, now, expo) || more;
    more = step(lit, now, easeOut) || more;
    if (!viewK.ms) viewFrom = viewTo;
    paint();
    if (more) kick();
  }

  function paint(): void {
    if (ctx) draw();
    const m = map();
    opts.onFrame({ xa: edgeX(m, 'start'), xb: edgeX(m, 'end') });
  }

  function edgeX(m: FieldMap, e: 'start' | 'end'): number {
    const x = xOf(m, e === 'start' ? a.x : b.x);
    const o = moving === e || moving === 'both' ? clamp(over, -G.pad, G.pad) : 0;
    // Only pin the UI. Never change the selected media times on zoom.
    return clamp(x + o, m.x0, m.x0 + m.width);
  }

  function draw(): void {
    const c = ctx!;
    const m = map();
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, Math.max(H, G.height));
    const xa = edgeX(m, 'start');
    const xb = edgeX(m, 'end');
    if (opts.film) {
      opts.film(c, m, pal, xa, xb, scene.playhead, hoverX, lit.x, H);
      if (isZoomed(viewTo, scene.ws, scene.we)) {
        const r = railMap(), v = view(), left = xOf(r, v.start);
        // The whole video as a thin line inside the strip's top edge, dark under light so any picture lets it be seen.
        c.fillStyle = pal.chipBg;
        c.fillRect(r.x0 + 12, 6, r.width - 24, 5);
        c.fillStyle = pal.play;
        c.fillRect(clamp(left, r.x0 + 13, r.x0 + r.width - 19), 7, Math.max(6, Math.min(xOf(r, v.end), r.x0 + r.width - 13) - Math.max(left, r.x0 + 13)), 3);
      }
      return;
    }
    // Without a player there is no film: a plain line.
    c.scale(1, G.height / 44);
    c.translate(0, -18);
    c.fillStyle = pal.loaded;
    c.fillRect(m.x0, 38, m.width, 4);
    c.fillStyle = pal.lit;
    c.fillRect(xa, 37, Math.max(0, xb - xa), 6);
    const x = xOf(m, scene.playhead);
    c.fillStyle = pal.chipBg;
    c.fillRect(x - 2, 30, 4, 20);
    c.fillStyle = pal.play;
    c.fillRect(x - 1, 30, 2, 20);
  }

  return {
    scene,
    update(patch) {
      const wasZoomed = isZoomed(viewTo, scene.ws, scene.we);
      const windowChanged = (patch.ws !== undefined && patch.ws !== scene.ws) || (patch.we !== undefined && patch.we !== scene.we);
      Object.assign(scene, patch);
      if (windowChanged) {
        // A live window slides: keep a zoomed view where it is, otherwise show the whole new window.
        viewTo = viewFrom = wasZoomed ? clampView(viewTo, scene.ws, scene.we) : fullView(scene.ws, scene.we);
        viewK.ms = 0;
      }
      kick();
    },
    map,
    target: () => viewTo,
    railMap,
    setRange(r, how, mv) {
      const now = now0();
      if (mv) moving = mv;
      scene.range = { ...r };
      const ms = how === 'settle' && !rm() ? 180 : 0;
      go(a, r.start, ms, now);
      go(b, r.end, ms, now);
      kick();
    },
    setOver(px) {
      over = px;
      kick();
    },
    setHover(x) {
      hoverX = locked ? null : x;
      kick();
    },
    setLocked(on) {
      locked = on;
      if (on) hoverX = null;
      kick();
    },
    setLit(to, ms = 180) {
      if (lit.to !== to) go(lit, to, rm() ? 0 : ms, now0());
      kick();
    },
    cut() {
      const m = map(), xa = edgeX(m, 'start'), w = edgeX(m, 'end') - xa;
      const piece = document.createElement('canvas');
      const c = piece.getContext('2d');
      if (!opts.film || !c || w < 4) return;
      piece.width = w * dpr;
      piece.height = (H - 6) * dpr;
      piece.style.width = w + 'px';
      c.setTransform(dpr, 0, 0, dpr, -xa * dpr, -3 * dpr);
      opts.film(c, m, pal, xa, xa + w, NaN, null, 1, H);
      return piece;
    },
    zoomTo(v, animate) {
      const next = clampView(v, scene.ws, scene.we);
      viewFrom = view();
      viewTo = next;
      if (animate && !rm()) {
        viewK.x = viewK.from = 0;
        go(viewK, 1, 240, now0());
      } else {
        viewK.ms = 0;
        viewK.x = 1;
        viewFrom = next;
      }
      kick();
    },
    zoomed: () => isZoomed(viewTo, scene.ws, scene.we),
    resize(width, ratio, height) {
      const w = Math.max(0, Math.round(width));
      const d = clamp(ratio || 1, 1, 2);
      const h = height || H;
      if (w === W && d === dpr && h === H) return;
      W = w;
      H = h;
      dpr = d;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round((opts.film ? H : G.height) * dpr);
      // Resizing clears the bitmap. Repaint before the observer returns so
      // the visible handles and the rail always use the same geometry.
      if (W && !dead) paint();
    },
    setPalette(p) {
      pal = p;
      kick();
    },
    kick,
    destroy() {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
