import type { ClipRange, RangeEdge, TimeSpan } from './contracts';
import { t } from './i18n';

/** Round to 0.001 s so float dust (0.1 + 0.2) never reaches the UI or ARIA. */
export function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

const pad2 = (n: number): string => (n < 10 ? '0' : '') + n;

/** "4:30", "1:02:03", "4:30.5" (tenths), "0:04:30" (forceHours). Truncates like a player clock. */
export function formatTime(seconds: number, opts: { tenths?: boolean; precise?: boolean; forceHours?: boolean } = {}): string {
  if (Number.isNaN(seconds)) seconds = 0;
  if (!Number.isFinite(seconds)) return '--:--';
  const sign = seconds < 0 ? '-' : '';
  // Show the same millisecond as aria-valuenow on handles, keeping ordinary tenths compact.
  const ms = Math.round(Math.abs(seconds) * 1000);
  const tenths = opts.precise ? Math.floor(ms / 100) : Math.floor(round3(Math.abs(seconds) * 10));
  const whole = Math.floor(tenths / 10);
  const tenth = opts.precise && ms % 100 ? String(ms % 1000).padStart(3, '0') : tenths % 10;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const frac = opts.tenths ? '.' + tenth : '';
  return h > 0 || opts.forceHours ? `${sign}${h}:${pad2(m)}:${pad2(s)}${frac}` : `${sign}${m}:${pad2(s)}${frac}`;
}

/** Short duration text: "30 s", "12.5 s", "1 min 5 s", "1 h 2 min". Under a minute keeps tenths. */
export function formatDuration(seconds: number): string {
  const v = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 10) / 10) : 0;
  if (v < 60) return t('timeShortSeconds', String(v));
  const whole = Math.round(v);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const parts: string[] = [];
  if (h) parts.push(t('timeShortHours', String(h)));
  if (m) parts.push(t('timeShortMinutes', String(m)));
  if (s) parts.push(t('timeShortSeconds', String(s)));
  return parts.join(' ');
}

/** Spoken time for aria-valuetext: "4 minutes 30 seconds", "1 hour 2 seconds", "0 seconds". */
export function ariaTime(seconds: number): string {
  const value = Number.isFinite(seconds) ? Math.max(0, round3(seconds)) : 0;
  const whole = Math.floor(value);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = round3(value % 60);
  const sText = String(s);
  const parts: string[] = [];
  if (h) parts.push(t(h === 1 ? 'timeHour' : 'timeHours', String(h)));
  if (m) parts.push(t(m === 1 ? 'timeMinute' : 'timeMinutes', String(m)));
  if (s || parts.length === 0) parts.push(t(s === 1 ? 'timeSecond' : 'timeSeconds', sText));
  return parts.join(' ');
}

export interface RangeLimits {
  /** Shortest range, seconds. */
  min: number;
  /** Longest range, seconds. */
  max: number;
}

const finiteOr = (v: number, fallback: number): number => (Number.isFinite(v) ? v : fallback);

/** round3, kept inside the window: its edges need not fall on a whole millisecond. */
const roundIn = (v: number, ws: number, we: number): number => Math.min(Math.max(round3(v), ws), we);

/** Removes float dust before a ceil or floor: 11000.000000000002 is 11000. */
const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** A usable window: finite, ordered. A live window with an infinite end collapses to its start. */
function cleanWindow(windowStart: number, windowEnd: number): [number, number] {
  const ws = finiteOr(windowStart, 0);
  const we = Number.isFinite(windowEnd) ? windowEnd : ws;
  return we >= ws ? [ws, we] : [ws, ws];
}

/**
 * Make `range` valid: inside the window, start before end, length within limits.
 * `moved` names the edge the user is moving; that edge gives way when a limit is hit,
 * the other edge stays put unless the window leaves no room. `'both'` (the default)
 * means the whole range moved: it slides back into the window and keeps its length.
 * A window shorter than `min` yields the whole window; an empty window yields start === end.
 */
export function normalizeRange(
  range: ClipRange,
  windowStart: number,
  windowEnd: number,
  limits: RangeLimits,
  moved: RangeEdge = 'both',
): ClipRange {
  const [ws, we] = cleanWindow(windowStart, windowEnd);
  const span = we - ws;
  const min = Math.min(Math.max(0, finiteOr(limits.min, 0)), span);
  const max = Math.max(min, Math.min(Number.isNaN(limits.max) ? span : limits.max, span));

  let s = Number.isNaN(range.start) ? ws : range.start;
  let e = Number.isNaN(range.end) ? we : range.end;
  if (s > e) {
    if (moved === 'start') s = e;
    else if (moved === 'end') e = s;
    else [s, e] = [e, s];
  }

  if (moved === 'both' && Number.isFinite(s) && Number.isFinite(e) && e - s <= span) {
    const shift = s < ws ? ws - s : e > we ? we - e : 0;
    s += shift;
    e += shift;
  }
  s = Math.min(Math.max(s, ws), we);
  e = Math.min(Math.max(e, ws), we);

  const len = e - s;
  const target = len < min ? min : len > max ? max : len;
  if (target !== len) {
    if (moved === 'start') s = e - target;
    else if (moved === 'end') e = s + target;
    else {
      const c = (s + e) / 2;
      s = c - target / 2;
      e = c + target / 2;
    }
    // Growing may push past a window edge; slide back in without changing length.
    if (s < ws) {
      e += ws - s;
      s = ws;
    }
    if (e > we) {
      s -= e - we;
      e = we;
    }
  }
  let a = roundIn(s, ws, we);
  let b = roundIn(e, ws, we);
  // An edge held at a window edge that is not a whole millisecond keeps its value, so rounding the other
  // edge can take up to 0.5 ms off the length: that edge then takes the next millisecond outward.
  if (b - a < min - 1e-9) {
    if (a === ws) b = Math.min(we, Math.ceil(round6((a + min) * 1000)) / 1000);
    else if (b === we) a = Math.max(ws, Math.floor(round6((b - min) * 1000)) / 1000);
  }
  return { start: a, end: b };
}

/** The opening selection: `length` seconds centred on the playhead, clamped to the window. */
export function defaultRange(currentTime: number, windowStart: number, windowEnd: number, length: number): ClipRange {
  const [ws, we] = cleanWindow(windowStart, windowEnd);
  const len = Math.min(Math.max(0, finiteOr(length, 0)), we - ws);
  const ct = Number.isNaN(currentTime) ? ws : Math.min(Math.max(currentTime, ws), we);
  const start = Math.min(Math.max(ct - len / 2, ws), we - len);
  return { start: roundIn(start, ws, we), end: roundIn(start + len, ws, we) };
}

/** Move one edge (or the whole range) by `delta` seconds, e.g. from a key press. */
export function nudge(range: ClipRange, edge: RangeEdge, delta: number, window: TimeSpan, limits: RangeLimits): ClipRange {
  const d = Number.isNaN(delta) ? 0 : delta;
  const next =
    edge === 'start'
      ? { start: range.start + d, end: range.end }
      : edge === 'end'
        ? { start: range.start, end: range.end + d }
        : { start: range.start + d, end: range.end + d };
  return normalizeRange(next, window[0], window[1], limits, edge);
}
