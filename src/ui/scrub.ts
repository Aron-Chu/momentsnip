/**
 * Range interaction state machine (pure, no DOM). Ported from the BrainChat
 * combined-graph engine: a press becomes a drag after 5 px,
 * edges follow the pointer 1:1, a rubber band past the ends, a settle onto
 * 0.1 s or a nearby real mark on release (Alt = free), click = seek.
 */
import type { ClipRange, RangeEdge, TimeSpan } from '../shared/contracts';
import { clamp, LIMITS } from '../shared/contracts';
import { nudge, normalizeRange, round3, type RangeLimits } from '../shared/time';
import { tOf, xOf, type FieldMap } from './view';

export const DRAG_PX = 5;
export const HOLD_MS = 320;
const SNAP_PX = 6;
const SNAP_STEP = 0.1;

export interface ScrubCtx {
  window: TimeSpan;
  limits: RangeLimits;
  map: FieldMap;
  /** Real snap targets, seconds: segment boundaries, chapter starts. */
  marks: readonly number[];
}

export type Hit = 'start' | 'end' | 'field';
export type PointerKind = 'mouse' | 'pen' | 'touch';

export interface Gesture {
  slide?: boolean;
  kind: 'pending' | 'draw' | 'handle' | 'dead';
  pointer: PointerKind;
  downX: number;
  downAt: number;
  /** The edge under the pointer. */
  edge: 'start' | 'end';
  /** Draw: the time the drag started from. */
  anchor: number;
  /** Handle: pointer offset from the edge, px, so grabbing off-centre does not jump. */
  grabDx: number;
  before: ClipRange;
  range: ClipRange;
  /** Rubber-band offset of the moving edge, px (signed). */
  over: number;
}

/** Rubber band: never more than D px however far the pointer goes. */
export function rubber(d: number, D = 80): number {
  return d <= 0 ? 0 : (1 - 1 / ((d * 0.55) / D + 1)) * D;
}

function clampT(t: number, ctx: ScrubCtx): number {
  return clamp(t, ctx.window[0], ctx.window[1]);
}

/** Pointer x -> time inside the field, plus the rubber-band overshoot. */
function shape(x: number, ctx: ScrubCtx): { t: number; over: number } {
  const lo = ctx.map.x0;
  const hi = ctx.map.x0 + ctx.map.width;
  const over = x < lo ? -rubber(lo - x) : x > hi ? rubber(x - hi) : 0;
  return { t: clampT(tOf(ctx.map, clamp(x, lo, hi)), ctx), over };
}

export function press(range: ClipRange, x: number, hit: Hit, pointer: PointerKind, now: number, ctx: ScrubCtx): Gesture {
  const handle = hit !== 'field';
  const edge = hit === 'start' ? 'start' : 'end';
  return {
    kind: handle ? 'handle' : 'pending',
    pointer,
    downX: x,
    downAt: now,
    edge,
    anchor: clampT(tOf(ctx.map, x), ctx),
    grabDx: handle ? x - clamp(xOf(ctx.map, range[edge]), ctx.map.x0, ctx.map.x0 + ctx.map.width) : 0,
    before: { ...range },
    range: { ...range },
    over: 0,
  };
}

/** Range for a draw from `anchor` to `t`; the edge on the pointer side moves. */
function drawRange(anchor: number, t: number, ctx: ScrubCtx): { range: ClipRange; edge: 'start' | 'end' } {
  const [ws, we] = ctx.window;
  return t >= anchor
    ? { range: normalizeRange({ start: anchor, end: t }, ws, we, ctx.limits, 'end'), edge: 'end' }
    : { range: normalizeRange({ start: t, end: anchor }, ws, we, ctx.limits, 'start'), edge: 'start' };
}

/** Feed a pointer move. Returns true when the range changed. */
export function move(g: Gesture, x: number, now: number, ctx: ScrubCtx): boolean {
  if (g.kind === 'dead') return false;
  if (g.kind === 'pending') {
    if (Math.abs(x - g.downX) <= DRAG_PX) return false;
    // Touch: a quick swipe belongs to the page; hold still first to draw.
    if (g.pointer === 'touch' && now - g.downAt < HOLD_MS) {
      g.kind = 'dead';
      return false;
    }
    g.kind = 'draw';
  }
  const [ws, we] = ctx.window;
  const p = shape(g.kind === 'handle' ? x - g.grabDx : x, ctx);
  if (g.slide) {
    const length = g.before.end - g.before.start;
    const start = clamp(g.before.start + p.t - g.anchor, ws, Math.max(ws, we - length));
    g.range = { start, end: Math.min(we, start + length) };
    g.edge = 'start';
  } else if (g.kind === 'draw') {
    const d = drawRange(g.anchor, p.t, ctx);
    g.range = d.range;
    g.edge = d.edge;
  } else {
    g.range = normalizeRange({ ...g.range, [g.edge]: p.t }, ws, we, ctx.limits, g.edge);
  }
  g.over = p.over;
  return true;
}

/** Settle time for an edge: a real mark within SNAP_PX, else the nearest 0.1 s; `free` (Alt) keeps it. */
export function snapTime(t: number, ctx: ScrubCtx, free = false): number {
  if (!free) {
    const pxPerSec = ctx.map.width / Math.max(1e-9, ctx.map.view.end - ctx.map.view.start);
    let best: number | null = null;
    let bestPx = SNAP_PX;
    for (const m of ctx.marks) {
      const d = Math.abs(m - t) * pxPerSec;
      if (d <= bestPx) {
        bestPx = d;
        best = m;
      }
    }
    t = best ?? Math.round(t / SNAP_STEP) * SNAP_STEP;
  }
  return round3(clampT(t, ctx));
}

type Release =
  | { kind: 'none' }
  | { kind: 'seek'; time: number }
  | { kind: 'commit'; range: ClipRange; edge: 'start' | 'end' };

export function release(g: Gesture, x: number, alt: boolean, ctx: ScrubCtx): Release {
  if (g.kind === 'dead') return { kind: 'none' };
  if (g.kind === 'pending') return { kind: 'seek', time: round3(shape(x, ctx).t) };
  // Chrome may drop the last move before a quick release, so the range ends where the pointer let go.
  if (g.kind === 'draw' || !sameRange(g.range, g.before)) move(g, x, 0, ctx);
  const [ws, we] = ctx.window;
  // A press on a handle that did not move it (a click to focus it, say) keeps the edge where it was, off the 0.1 s grid
  // too. A live window can move on during the press: a range it left behind gets the window's bounds, like a drag.
  if (g.kind === 'handle' && sameRange(g.range, g.before)) {
    g.kind = 'dead';
    g.over = 0;
    const inside = g.before.start >= ws && g.before.end <= we;
    return { kind: 'commit', range: inside ? { ...g.before } : normalizeRange(g.before, ws, we, ctx.limits, g.edge), edge: g.edge };
  }
  if (g.slide) {
    const length = g.before.end - g.before.start;
    const start = clamp(snapTime(g.range.start, ctx, alt), ws, Math.max(ws, we - length));
    g.kind = 'dead';
    return {kind:'commit', range:normalizeRange({start, end:start + length}, ws, we, ctx.limits, 'end'), edge:'start'};
  }
  const r =
    g.kind === 'draw'
      ? { start: snapTime(g.range.start, ctx, alt), end: snapTime(g.range.end, ctx, alt) }
      : { ...g.range, [g.edge]: snapTime(g.range[g.edge], ctx, alt) };
  // Snapping must not break the length rules; the moving edge gives way.
  g.range = normalizeRange(r, ws, we, ctx.limits, g.edge);
  g.over = 0;
  g.kind = 'dead';
  return { kind: 'commit', range: g.range, edge: g.edge };
}

/** Esc or pointercancel: the range before the gesture. */
export function cancel(g: Gesture): ClipRange {
  g.kind = 'dead';
  g.over = 0;
  g.range = { ...g.before };
  return g.range;
}

export interface KeyCtx {
  window: TimeSpan;
  limits: RangeLimits;
}

/** Lowest and highest value an edge may take with the other edge where it is. */
export function edgeBounds(range: ClipRange, edge: 'start' | 'end', ctx: KeyCtx): [number, number] {
  const [ws, we] = ctx.window;
  const { min, max } = ctx.limits;
  return edge === 'start'
    ? [round3(Math.max(ws, range.end - max)), round3(Math.max(ws, range.end - min))]
    : [round3(Math.min(we, range.start + min)), round3(Math.min(we, range.start + max))];
}

/** Slider keys (REQUIREMENTS §5). Returns the new range, or null when it is not a slider key. */
export function keyRange(range: ClipRange, edge: 'start' | 'end', key: string, shift: boolean, ctx: KeyCtx): ClipRange | null {
  if (key === 'Home' || key === 'End') {
    const [lo, hi] = edgeBounds(range, edge, ctx);
    return { ...range, [edge]: key === 'Home' ? lo : hi };
  }
  const fine = shift ? LIMITS.stepCoarse : LIMITS.stepFine;
  const d =
    key === 'ArrowLeft' || key === 'ArrowDown'
      ? -fine
      : key === 'ArrowRight' || key === 'ArrowUp'
        ? fine
        : key === 'PageUp'
          ? LIMITS.stepPage
          : key === 'PageDown'
            ? -LIMITS.stepPage
            : 0;
  return d ? nudge(range, edge, d, ctx.window, ctx.limits) : null;
}

/** `I` / `O`: put an edge at the playhead. If the length rules forbid it, the range keeps its length and moves. */
export function setEdgeAt(range: ClipRange, edge: 'start' | 'end', time: number, ctx: KeyCtx): ClipRange {
  const [ws, we] = ctx.window;
  const len = range.end - range.start;
  const next = { ...range, [edge]: time };
  const l = next.end - next.start;
  if (l >= ctx.limits.min && l <= ctx.limits.max) return normalizeRange(next, ws, we, ctx.limits, edge);
  const moved: ClipRange = edge === 'start' ? { start: time, end: time + len } : { start: time - len, end: time };
  return normalizeRange(moved, ws, we, ctx.limits, 'both');
}

export function sameRange(a: ClipRange, b: ClipRange): boolean {
  return Math.abs(a.start - b.start) < 1e-6 && Math.abs(a.end - b.end) < 1e-6;
}

/** Which edge a range change moved, for the live preview. */
export function movedEdge(before: ClipRange, after: ClipRange): RangeEdge {
  const s = Math.abs(after.start - before.start) > 1e-6;
  const e = Math.abs(after.end - before.end) > 1e-6;
  return s && e ? 'both' : s ? 'start' : 'end';
}
