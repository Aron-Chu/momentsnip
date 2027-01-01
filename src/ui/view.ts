/**
 * Timeline view model (pure, no DOM): which part of the selectable window the
 * bar field shows, how time maps to pixels, zoom and pan, and the ruler ladder.
 */
import { clamp } from '../shared/contracts';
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
  let len = clamp(v.end - v.start, Math.min(minSpan, full), full);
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
  const next = clamp(len / factor, Math.min(minSpan, full), full);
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
  return Math.exp(-clamp(px, -300, 300) * 0.002);
}

/** Interpolate two views (for the zoom tween). */
export function lerpView(a: View, b: View, k: number): View {
  return { start: a.start + (b.start - a.start) * k, end: a.end + (b.end - a.end) * k };
}
