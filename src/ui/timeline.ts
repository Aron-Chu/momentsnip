/**
 * The timeline canvas: overview rail, bar field (an explicit time ruler drawn as
 * hairline ticks), selection wash and edges, real marks, playhead, hover needle. Owns the
 * bar's one requestAnimationFrame loop, which stops as soon as nothing moves.
 * Frames only write: sizes arrive through resize() (from a ResizeObserver).
 */
import type { ClipRange, TimeSpan } from '../shared/contracts';
import { formatTime } from '../shared/time';
import {
  barLayout,
  clampView,
  fullView,
  isZoomed,
  lerpView,
  majorTimes,
  span,
  ticksFor,
  xOf,
  type BarSlot,
  type FieldMap,
  type View,
} from './view';

/** Geometry, CSS px. */
export const G = {
  height: 86,
  pad: 16,
  railY: 5,
  railH: 4,
  /** Pointer y below this is the overview rail. */
  railHit: 16,
  fieldTop: 18,
  base: 62,
  restH: 22,
  engagedH: 42,
  labelY: 80,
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
  /** 'drive': edges follow 1:1; 'settle': 180 ms expo; 'open': from the playhead over 240 ms; 'jump': no motion. */
  setRange(r: ClipRange, how: 'drive' | 'settle' | 'open' | 'jump', moving?: 'start' | 'end' | 'both'): void;
  setOver(px: number): void;
  /** A new range is being drawn: handles hidden, no needle. */
  setLive(on: boolean): void;
  setHover(x: number | null): void;
  setEngaged(on: boolean): void;
  setLocked(on: boolean): void;
  zoomTo(v: View, animate: boolean): void;
  zoomed(): boolean;
  resize(width: number, dpr: number): void;
  setPalette(p: Palette): void;
  kick(): void;
  destroy(): void;
}

export interface Palette {
  forced: boolean;
  /** Ticks inside the selection. */
  lit: string;
  /** Ticks outside it: neutral grey, so the selection is the only lime on the field. */
  dim: string;
  hatch: string;
  wash: string;
  edge: string;
  mark: string;
  chapter: string;
  play: string;
  needle: string;
  label: string;
  track: string;
  loaded: string;
  played: string;
  sel: string;
  bracket: string;
  chipBg: string;
  chipText: string;
}

/**
 * Every meaningful mark is at least 3:1 on the bar's warm ink ground (rgb(36 28 33), and the glass of it over a
 * white page). Lime (the one accent, --sc-accent) means "selected"; everything else is a warm grey. Only the hatch
 * means "not loaded": tick colour never depends on what is buffered.
 */
export const DARK: Palette = {
  forced: false,
  lit: '#e8ff5a',
  dim: '#8a7a74',
  hatch: 'rgba(185,170,161,.22)',
  wash: 'rgba(232,255,90,.08)',
  edge: '#e8ff5a',
  mark: '#b9aaa1',
  chapter: '#e9e0da',
  play: '#faf9f4',
  needle: '#c4b5ac',
  label: '#b9aaa1',
  track: 'rgba(255,255,255,.12)',
  loaded: '#8c7c76',
  played: '#b9aaa1',
  sel: '#e8ff5a',
  bracket: '#faf9f4',
  chipBg: '#2f262b',
  chipText: '#faf9f4',
};

/** Forced colours: system colours read from probe elements (the canvas is not adjusted by the browser). */
export function forcedPalette(text: string, gray: string, hi: string, canvas: string): Palette {
  return {
    forced: true,
    lit: hi,
    dim: text,
    hatch: text,
    wash: 'transparent',
    edge: hi,
    mark: text,
    chapter: text,
    play: text,
    needle: text,
    label: text,
    track: gray,
    loaded: text,
    played: text,
    sel: hi,
    bracket: text,
    chipBg: canvas,
    chipText: text,
  };
}

const RULER = [0.5, 0.62, 0.78, 1] as const;

// cubic-bezier(.16,1,.3,1) is close to an exponential ease-out; this keeps the bundle free of a bezier solver.
const expo = (k: number): number => (k >= 1 ? 1 : (1 - Math.pow(2, -10 * k)) / (1 - 1 / 1024));
const easeOut = (k: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, k)), 3);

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
  opts: { onFrame(f: FrameInfo): void; reducedMotion(): boolean },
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
  let dpr = 1;
  let raf = 0;
  let dead = false;

  const a = tw(0);
  const b = tw(1);
  const engage = tw(0);
  const needle = tw(0);
  const drawIn = tw(1);
  let viewFrom: View = fullView(0, 1);
  let viewTo: View = fullView(0, 1);
  const viewK = tw(1);
  let over = 0;
  let moving: 'start' | 'end' | 'both' = 'end';
  let live = false;
  let locked = false;
  let lastHoverX = 0;

  let slots: BarSlot[] = [];
  let slotKey = '';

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
    more = step(engage, now, easeOut) || more;
    more = step(needle, now, easeOut) || more;
    more = step(drawIn, now, (k) => k) || more;
    more = step(viewK, now, expo) || more;
    if (!viewK.ms) viewFrom = viewTo;
    draw();
    const m = map();
    opts.onFrame({ xa: edgeX(m, 'start'), xb: edgeX(m, 'end') });
    if (more) kick();
  }

  function edgeX(m: FieldMap, e: 'start' | 'end'): number {
    const x = xOf(m, e === 'start' ? a.x : b.x);
    const o = moving === e || moving === 'both' ? Math.max(-G.pad, Math.min(G.pad, over)) : 0;
    return x + o;
  }

  function layoutSlots(m: FieldMap): void {
    const key = `${W}|${m.view.start}|${m.view.end}`;
    if (key === slotKey) return;
    slots = barLayout(m, ticksFor(span(m.view) / m.width));
    slotKey = key;
  }

  function draw(): void {
    const c = ctx!;
    const m = map();
    layoutSlots(m);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, G.height);
    const xa = edgeX(m, 'start');
    const xb = edgeX(m, 'end');
    const fieldBottom = G.base;

    // Unloaded stretches: hatched, so "not loaded" never relies on faint colour alone.
    drawHatch(c, m);

    // Selection wash under the bars.
    if (pal.wash !== 'transparent') {
      c.fillStyle = pal.wash;
      c.beginPath();
      c.roundRect(xa, G.fieldTop - 2, Math.max(0, xb - xa), fieldBottom - G.fieldTop + 4, 8);
      c.fill();
    }

    // Bar field: an honest ruler, one 1 px tick per slot, its height set by the tick level only.
    // One path, filled grey, then filled lime again clipped to the selection: two fills a frame.
    const maxH = G.restH + (G.engagedH - G.restH) * engage.x;
    const n = slots.length;
    const p = drawIn.x;
    const half = m.width / n / 2;
    const ticks = new Path2D();
    for (let i = 0; i < n; i++) {
      const s = slots[i]!;
      // On open the ticks grow in from left to right (DESIGN §5).
      const h = maxH * RULER[s.level] * (p >= 1 ? 1 : easeOut((p - (i / n) * 0.55) / 0.45));
      if (h >= 0.5) ticks.rect(Math.round(s.x + half), fieldBottom - h, 1, h);
    }
    c.fillStyle = pal.dim;
    c.fill(ticks);
    if (xb > xa) {
      c.save();
      c.beginPath();
      c.rect(xa, G.fieldTop, xb - xa, fieldBottom - G.fieldTop);
      c.clip();
      c.fillStyle = pal.lit;
      c.fill(ticks);
      c.restore();
    }

    // Real marks on the baseline: segment boundaries (only when they are not a solid comb) and chapter starts.
    const segs = scene.segments;
    if (segs.length) {
      const visible = segs.filter((t) => t > m.view.start && t < m.view.end);
      if (visible.length && m.width / visible.length >= 4) {
        c.fillStyle = pal.mark;
        for (const t of visible) c.fillRect(Math.round(xOf(m, t)) - 0.75, fieldBottom + 1, 1.5, 4);
      }
    }
    c.fillStyle = pal.chapter;
    for (const t of scene.chapters) {
      if (t <= m.view.start || t >= m.view.end) continue;
      const x = Math.round(xOf(m, t));
      c.fillRect(x - 0.75, fieldBottom + 1, 1.5, 7);
    }

    // Selection edges, full field height.
    c.fillStyle = pal.edge;
    c.fillRect(xa - 0.75, G.fieldTop - 2, 1.5, fieldBottom - G.fieldTop + 4);
    c.fillRect(xb - 0.75, G.fieldTop - 2, 1.5, fieldBottom - G.fieldTop + 4);

    // Playhead: the video's real position.
    const ph = scene.playhead;
    if (ph >= m.view.start && ph <= m.view.end) {
      const x = xOf(m, ph);
      // A dark halo keeps the white needle apart from the lime ticks it crosses.
      c.fillStyle = pal.chipBg;
      c.fillRect(x - 1.75, G.fieldTop, 3.5, fieldBottom - G.fieldTop);
      c.fillStyle = pal.play;
      c.fillRect(x - 0.75, G.fieldTop, 1.5, fieldBottom - G.fieldTop);
      c.beginPath();
      c.moveTo(x - 4, G.fieldTop - 3);
      c.lineTo(x + 4, G.fieldTop - 3);
      c.lineTo(x, G.fieldTop + 2);
      c.fill();
    }

    drawRail(c);
    drawLabels(c, m);
  }

  function drawHatch(c: CanvasRenderingContext2D, m: FieldMap): void {
    const v = m.view;
    // Unloaded = the complement of buffered, inside the view.
    const spans: [number, number][] = [];
    let t = v.start;
    const sorted = [...scene.buffered].sort((p, q) => p[0] - q[0]);
    for (const [s, e] of sorted) {
      if (e <= t) continue;
      if (s > t) spans.push([t, Math.min(s, v.end)]);
      t = Math.max(t, e);
      if (t >= v.end) break;
    }
    if (t < v.end) spans.push([t, v.end]);
    c.save();
    c.strokeStyle = pal.hatch;
    // Forced colours: thin, sparse lines in the text colour, so "not loaded" differs from the Highlight
    // selection by pattern and lightness, not only by hue (in some themes GrayText and Highlight are both bright).
    const step = pal.forced ? 12 : 6;
    c.lineWidth = pal.forced ? 1 : 1.4;
    for (const [s, e] of spans) {
      const x0 = xOf(m, s);
      const x1 = xOf(m, e);
      if (x1 - x0 < 1) continue;
      c.save();
      c.beginPath();
      c.rect(x0, G.fieldTop, x1 - x0, G.base - G.fieldTop);
      c.clip();
      c.beginPath();
      const h = G.base - G.fieldTop;
      for (let x = Math.floor(x0 / step) * step - h; x < x1; x += step) {
        c.moveTo(x, G.base);
        c.lineTo(x + h, G.fieldTop);
      }
      c.stroke();
      c.restore();
    }
    c.restore();
  }

  function drawRail(c: CanvasRenderingContext2D): void {
    const r = railMap();
    const y = G.railY;
    const h = G.railH;
    c.fillStyle = pal.track;
    c.beginPath();
    c.roundRect(r.x0, y, r.width, h, 2);
    c.fill();
    const fill = (list: readonly TimeSpan[], color: string): void => {
      c.fillStyle = color;
      for (const [s, e] of list) {
        const x0 = xOf(r, Math.max(s, scene.ws));
        const x1 = xOf(r, Math.min(e, scene.we));
        if (x1 > x0) c.fillRect(x0, y, Math.max(1, x1 - x0), h);
      }
    };
    fill(scene.buffered, pal.loaded);
    fill(scene.played, pal.played);
    fill([[a.x, b.x]], pal.sel);
    if (isZoomed(viewTo, scene.ws, scene.we) || viewK.ms) {
      const v = view();
      const x0 = xOf(r, v.start);
      const x1 = xOf(r, v.end);
      c.strokeStyle = pal.bracket;
      c.lineWidth = 1.5;
      c.beginPath();
      c.roundRect(x0 - 1, y - 3, Math.max(4, x1 - x0 + 2), h + 6, 3);
      c.stroke();
    }
  }

  function drawLabels(c: CanvasRenderingContext2D, m: FieldMap): void {
    const ticks = ticksFor(span(m.view) / m.width);
    const tenths = ticks.major < 1;
    const hours = scene.we >= 3600;
    c.font = '500 12px system-ui,sans-serif';
    c.textBaseline = 'alphabetic';
    // Hover label first, so ruler labels under it can be skipped.
    let hx0 = Infinity;
    let hx1 = -Infinity;
    const na = live ? 0 : needle.x;
    if (na > 0.01) {
      const x = lastHoverX;
      const t = Math.min(m.view.end, Math.max(m.view.start, m.view.start + ((x - m.x0) / m.width) * span(m.view)));
      const text = formatTime(t, { tenths: true, forceHours: hours });
      const w = c.measureText(text).width + 12;
      hx0 = Math.min(W - w, Math.max(0, x - w / 2));
      hx1 = hx0 + w;
      c.globalAlpha = na;
      c.fillStyle = pal.needle;
      c.fillRect(x - 0.625, G.fieldTop - 2, 1.25, G.base - G.fieldTop + 4);
      c.fillStyle = pal.chipBg;
      c.beginPath();
      c.roundRect(hx0, G.labelY - 14, w, 19, 6);
      c.fill();
      if (pal.forced) {
        c.strokeStyle = pal.chipText;
        c.lineWidth = 1;
        c.stroke();
      }
      c.fillStyle = pal.chipText;
      c.fillText(text, hx0 + 6, G.labelY);
      c.globalAlpha = 1;
    }
    c.fillStyle = pal.label;
    let lastEnd = -Infinity;
    for (const t of majorTimes(m.view, ticks.major)) {
      const text = formatTime(t, { tenths, forceHours: hours });
      const w = c.measureText(text).width;
      const x = Math.min(W - w - 2, Math.max(2, xOf(m, t) - w / 2));
      if (x < lastEnd + 8) continue;
      if (na > 0.01 && x + w > hx0 - 4 && x < hx1 + 4) continue;
      c.fillText(text, x, G.labelY);
      lastEnd = x + w;
    }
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
        slotKey = '';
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
      if (how === 'open' && !rm()) {
        const ph = Math.min(r.end, Math.max(r.start, scene.playhead));
        a.x = b.x = ph;
        go(a, r.start, 240, now);
        go(b, r.end, 240, now);
        go(drawIn, 1, 240, now);
        drawIn.x = drawIn.from = 0;
      } else if (how === 'settle' && !rm()) {
        go(a, r.start, 180, now);
        go(b, r.end, 180, now);
      } else {
        go(a, r.start, 0, now);
        go(b, r.end, 0, now);
      }
      kick();
    },
    setOver(px) {
      over = px;
      kick();
    },
    setLive(on) {
      live = on;
      kick();
    },
    setHover(x) {
      if (x !== null) lastHoverX = x;
      const want = x === null || locked ? 0 : 1;
      if (needle.to !== want) go(needle, want, want ? 180 : 130, now0());
      kick();
    },
    setEngaged(on) {
      const want = on ? 1 : 0;
      if (engage.to !== want) go(engage, want, rm() ? 0 : 180, now0());
      kick();
    },
    setLocked(on) {
      locked = on;
      if (on) go(needle, 0, 0, now0());
      kick();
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
    resize(width, ratio) {
      const w = Math.max(0, Math.round(width));
      const d = Math.min(2, Math.max(1, ratio || 1));
      if (w === W && d === dpr) return;
      W = w;
      dpr = d;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(G.height * dpr);
      slotKey = '';
      kick();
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
