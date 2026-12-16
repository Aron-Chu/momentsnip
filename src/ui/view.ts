/**
 * Timeline view model (pure, no DOM): which part of the selectable window the
 * bar field shows, how time maps to pixels, zoom and pan, and the ruler ladder.
 */
import type { ClipRange } from '../shared/contracts';

export interface View {
  /** Visible part of the window, seconds. */
  start: number;
  end: number;
}

/** Narrowest view, seconds: about 50 px per 0.1 s step on a 1000 px field. */
export const MIN_SPAN = 2;
/** Auto-zoom when a released selection is narrower than this, px (DESIGN §5). */
const AUTO_ZOOM_PX = 48;
/** One bar per this many px (DESIGN §4). */
const SLOT = 5;

/** Ruler steps, seconds: 1-2-5 below a minute, then minute and hour steps that read as clock time. */
export const LADDER = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 18000, 36000] as const;

export interface FieldMap {
  /** Left edge of the field, px. */
  x0: number;
  /** Field width, px (> 0). */
  width: number;
  view: View;
}

export function xOf(m: FieldMap, t: number): number {
  return m.x0 + ((t - m.view.start) / span(m.view)) * m.width;
}

export function tOf(m: FieldMap, x: number): number {
  return m.view.start + ((x - m.x0) / m.width) * span(m.view);
}

export function span(v: View): number {
  return Math.max(1e-9, v.end - v.start);
}

/** The whole window. An empty window still yields a usable 1 s view. */
export function fullView(ws: number, we: number): View {
  return we > ws ? { start: ws, end: we } : { start: ws, end: ws + 1 };
}

/** Keep the view inside the window and at least `minSpan` wide (never wider than the window). */
export function clampView(v: View, ws: number, we: number, minSpan = MIN_SPAN): View {
  const full = Math.max(0, we - ws);
  if (full <= 0) return fullView(ws, we);
  let len = Math.min(full, Math.max(Math.min(minSpan, full), v.end - v.start));
  if (!Number.isFinite(len)) len = full;
  let s = Number.isFinite(v.start) ? v.start : ws;
  if (s < ws) s = ws;
  if (s + len > we) s = we - len;
  return { start: s, end: s + len };
}

export function isZoomed(v: View, ws: number, we: number): boolean {
  return v.end - v.start < (we - ws) * 0.999;
}

/** Zoom by `factor` (> 1 zooms in) keeping time `t` under the same pixel. */
export function zoomAround(v: View, t: number, factor: number, ws: number, we: number, minSpan = MIN_SPAN): View {
  if (!(factor > 0)) return v;
  const len = span(v);
  const k = (t - v.start) / len;
  const full = Math.max(0, we - ws);
  const next = Math.min(full, Math.max(Math.min(minSpan, full), len / factor));
  const start = t - k * next;
  return clampView({ start, end: start + next }, ws, we, minSpan);
}

/** Move the view by `dt` seconds, clamped to the window. */
export function panBy(v: View, dt: number, ws: number, we: number): View {
  return clampView({ start: v.start + dt, end: v.end + dt }, ws, we, 0);
}

/** Centre the view on `t` without changing its span. */
export function centreOn(v: View, t: number, ws: number, we: number): View {
  const len = span(v);
  return clampView({ start: t - len / 2, end: t + len / 2 }, ws, we, 0);
}

/**
 * When `range` drawn in `v` is narrower than `thresholdPx`, the view that makes it
 * span about a third of the field; otherwise null.
 */
export function autoZoomTarget(
  range: ClipRange,
  v: View,
  ws: number,
  we: number,
  widthPx: number,
  thresholdPx = AUTO_ZOOM_PX,
  minSpan = MIN_SPAN,
): View | null {
  const len = range.end - range.start;
  if (!(widthPx > 0) || !(len > 0)) return null;
  if ((len / span(v)) * widthPx >= thresholdPx) return null;
  const target = Math.max(minSpan, len * 3);
  const c = (range.start + range.end) / 2;
  const next = clampView({ start: c - target / 2, end: c + target / 2 }, ws, we, minSpan);
  return isZoomed(next, ws, we) || isZoomed(v, ws, we) ? next : null;
}

/** Wheel zoom factor for a wheel delta (pixels); trackpad pinch arrives as small ctrl+wheel deltas. */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-Math.max(-300, Math.min(300, px)) * 0.002);
}

interface Ticks {
  /** Labelled step, seconds. */
  major: number;
  mid: number;
  minor: number;
}

/** Ruler steps for a scale: labels at least `labelPx` apart, minor ticks at least one slot apart. */
export function ticksFor(secPerPx: number, labelPx = 72): Ticks {
  const pps = 1 / Math.max(1e-9, secPerPx);
  const major = LADDER.find((s) => s * pps >= labelPx) ?? LADDER[LADDER.length - 1]!;
  const subs = LADDER.filter((s) => s < major && isMultiple(major, s));
  const mid = [...subs].reverse().find((s) => s * pps >= labelPx / 3) ?? major;
  // A regular comb: minor divides mid, mid divides major (no 2-2-1-1-2 rhythm that reads as a waveform).
  const minor = subs.find((s) => s * pps >= SLOT * 2 && s <= mid && isMultiple(mid, s)) ?? mid;
  return { major, mid, minor };
}

function isMultiple(a: number, b: number): boolean {
  const q = a / b;
  return Math.abs(q - Math.round(q)) < 1e-6;
}

/** True when a multiple of `step` falls in [t0, t1). */
export function hasMultiple(t0: number, t1: number, step: number): boolean {
  return Math.ceil(t0 / step - 1e-9) * step < t1 - 1e-9;
}

export interface BarSlot {
  /** Left edge, px. */
  x: number;
  t0: number;
  t1: number;
  /** 3 major, 2 mid, 1 minor, 0 plain. */
  level: 0 | 1 | 2 | 3;
}

/** One bar per ~SLOT px across the field, each with its ruler level. */
export function barLayout(m: FieldMap, ticks: Ticks, slot = SLOT): BarSlot[] {
  const n = Math.max(1, Math.floor(m.width / slot));
  const w = m.width / n;
  const out: BarSlot[] = [];
  for (let i = 0; i < n; i++) {
    const x = m.x0 + i * w;
    const t0 = tOf(m, x);
    const t1 = tOf(m, x + w);
    const level = hasMultiple(t0, t1, ticks.major) ? 3 : hasMultiple(t0, t1, ticks.mid) ? 2 : hasMultiple(t0, t1, ticks.minor) ? 1 : 0;
    out.push({ x, t0, t1, level });
  }
  return out;
}

/** Labelled ruler times inside the view. */
export function majorTimes(v: View, major: number): number[] {
  const out: number[] = [];
  const first = Math.ceil(v.start / major - 1e-9) * major;
  for (let t = first; t <= v.end + 1e-9 && out.length < 400; t += major) out.push(Math.round(t * 1000) / 1000 + 0);
  return out;
}

/** Interpolate two views (for the zoom tween). */
export function lerpView(a: View, b: View, k: number): View {
  return { start: a.start + (b.start - a.start) * k, end: a.end + (b.end - a.end) * k };
}
