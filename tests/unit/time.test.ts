import { describe, expect, it } from 'vitest';
import { LIMITS } from '../../src/shared/contracts';
import { ariaTime, defaultRange, formatDuration, formatTime, normalizeRange, nudge } from '../../src/shared/time';

const fast = { min: LIMITS.minClip, max: LIMITS.maxFastClip };

describe('formatTime', () => {
  it('formats minutes and hours', () => {
    expect(formatTime(270)).toBe('4:30');
    expect(formatTime(3723)).toBe('1:02:03');
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(59.99)).toBe('0:59');
  });
  it('supports tenths and forced hours', () => {
    expect(formatTime(270.5, { tenths: true })).toBe('4:30.5');
    expect(formatTime(0.3, { tenths: true })).toBe('0:00.3');
    expect(formatTime(270.96, { tenths: true })).toBe('4:30.9');
    expect(formatTime(270, { forceHours: true })).toBe('0:04:30');
  });
  it('handles odd inputs', () => {
    expect(formatTime(NaN)).toBe('0:00');
    expect(formatTime(Infinity)).toBe('--:--');
    expect(formatTime(-5)).toBe('-0:05');
  });
});

describe('formatDuration', () => {
  it('uses short units', () => {
    expect(formatDuration(30)).toBe('30 s');
    expect(formatDuration(12.5)).toBe('12.5 s');
    expect(formatDuration(65)).toBe('1 min 5 s');
    expect(formatDuration(600)).toBe('10 min');
    expect(formatDuration(3720)).toBe('1 h 2 min');
    expect(formatDuration(59.96)).toBe('1 min');
    expect(formatDuration(0.1 + 0.2)).toBe('0.3 s');
  });
  it('handles odd inputs', () => {
    expect(formatDuration(NaN)).toBe('0 s');
    expect(formatDuration(-3)).toBe('0 s');
    expect(formatDuration(Infinity)).toBe('0 s');
  });
});

describe('ariaTime', () => {
  it('speaks the slider precision across minute boundaries', () => {
    expect(ariaTime(59.999)).toBe('59.999 seconds');
    expect(ariaTime(59.9999)).toBe('1 minute');
    expect(ariaTime(3601.005)).toBe('1 hour 1.005 seconds');
  });

  it('speaks the time', () => {
    expect(ariaTime(270)).toBe('4 minutes 30 seconds');
    expect(ariaTime(61)).toBe('1 minute 1 second');
    expect(ariaTime(3602)).toBe('1 hour 2 seconds');
    expect(ariaTime(7200)).toBe('2 hours');
    expect(ariaTime(12.5)).toBe('12.5 seconds');
    expect(ariaTime(0)).toBe('0 seconds');
    expect(ariaTime(NaN)).toBe('0 seconds');
  });
});

describe('normalizeRange', () => {
  it('leaves a valid range alone', () => {
    expect(normalizeRange({ start: 10, end: 40 }, 0, 120, fast)).toEqual({ start: 10, end: 40 });
  });
  it('clamps into the window and swaps inverted edges', () => {
    expect(normalizeRange({ start: -5, end: 130 }, 0, 120, fast)).toEqual({ start: 0, end: 120 });
    expect(normalizeRange({ start: 40, end: 10 }, 0, 120, fast)).toEqual({ start: 10, end: 40 });
  });
  it('slides a moved range back in without changing its length', () => {
    expect(normalizeRange({ start: 110, end: 140 }, 0, 120, fast, 'both')).toEqual({ start: 90, end: 120 });
    expect(normalizeRange({ start: -10, end: 20 }, 0, 120, fast, 'both')).toEqual({ start: 0, end: 30 });
  });
  it('enforces the minimum by moving the named edge', () => {
    expect(normalizeRange({ start: 10, end: 10.5 }, 0, 120, fast, 'end')).toEqual({ start: 10, end: 11 });
    expect(normalizeRange({ start: 10, end: 10.5 }, 0, 120, fast, 'start')).toEqual({ start: 9.5, end: 10.5 });
    expect(normalizeRange({ start: 10, end: 10.5 }, 0, 120, fast, 'both')).toEqual({ start: 9.75, end: 10.75 });
    // The moved edge crossed the other one: it stops a minimum away.
    expect(normalizeRange({ start: 50, end: 40 }, 0, 120, fast, 'start')).toEqual({ start: 39, end: 40 });
  });
  it('pushes the other edge only when the window leaves no room', () => {
    expect(normalizeRange({ start: 0, end: 0.2 }, 0, 120, fast, 'start')).toEqual({ start: 0, end: 1 });
    expect(normalizeRange({ start: 119.8, end: 120 }, 0, 120, fast, 'end')).toEqual({ start: 119, end: 120 });
  });
  it('enforces the maximum by moving the named edge', () => {
    const rec = { min: LIMITS.minClip, max: LIMITS.maxRecordClip };
    expect(normalizeRange({ start: 0, end: 1000 }, 0, 3600, rec, 'end')).toEqual({ start: 0, end: 300 });
    expect(normalizeRange({ start: 0, end: 1000 }, 0, 3600, rec, 'start')).toEqual({ start: 700, end: 1000 });
    expect(normalizeRange({ start: 0, end: 1000 }, 0, 3600, rec, 'both')).toEqual({ start: 350, end: 650 });
  });
  it('gives the whole window when it is shorter than the minimum', () => {
    expect(normalizeRange({ start: 0, end: 0.1 }, 0, 0.6, fast, 'end')).toEqual({ start: 0, end: 0.6 });
    expect(normalizeRange({ start: 3, end: 9 }, 5, 5, fast)).toEqual({ start: 5, end: 5 });
  });
  it('works in a live window that does not start at zero', () => {
    expect(normalizeRange({ start: 7290, end: 7320 }, 3700, 7300, fast, 'both')).toEqual({ start: 7270, end: 7300 });
  });
  it('survives NaN and Infinity', () => {
    expect(normalizeRange({ start: NaN, end: NaN }, 0, 120, fast)).toEqual({ start: 0, end: 120 });
    expect(normalizeRange({ start: -Infinity, end: Infinity }, 0, 120, fast)).toEqual({ start: 0, end: 120 });
    expect(normalizeRange({ start: 10, end: 20 }, 0, Infinity, fast)).toEqual({ start: 0, end: 0 });
    expect(normalizeRange({ start: 10, end: 20 }, NaN, 60, { min: NaN, max: NaN })).toEqual({ start: 10, end: 20 });
  });
  it('rounds away float dust', () => {
    expect(normalizeRange({ start: 0.1 + 0.2, end: 1.7 + 0.1 * 3 }, 0, 120, fast)).toEqual({ start: 0.3, end: 2 });
  });
  it('never rounds past a window edge that is not a whole millisecond', () => {
    expect(normalizeRange({ start: 0, end: 100 }, 10.0004, 20.0006, fast)).toEqual({ start: 10.0004, end: 20.0006 });
    expect(normalizeRange({ start: 12.0004, end: 15.0006 }, 10.0004, 20.0006, fast)).toEqual({ start: 12, end: 15.001 });
  });
  it('keeps the minimum when an edge is held at a window edge that is not a whole millisecond', () => {
    // Rounding the free edge alone would give 0.9996 s, which the bar calls too short.
    expect(normalizeRange({ start: 10.0004, end: 10.5 }, 10.0004, 20.0006, fast, 'end')).toEqual({ start: 10.0004, end: 11.001 });
    expect(normalizeRange({ start: 5, end: 10.2 }, 10.0004, 20.0006, fast, 'start')).toEqual({ start: 10.0004, end: 11.001 });
    expect(normalizeRange({ start: 19.8, end: 20.0006 }, 10.0004, 20.0006, fast, 'start')).toEqual({ start: 19, end: 20.0006 });
    expect(normalizeRange({ start: 19.8, end: 30 }, 10.0004, 20.0006, fast, 'end')).toEqual({ start: 19, end: 20.0006 });
    for (const moved of ['start', 'end', 'both'] as const) {
      const windows: [number, number][] = [[10.0004, 20.0006], [10.0006, 20.0004], [0.0001, 1.0012]];
      for (const [ws, we] of windows) {
        const atStart = normalizeRange({ start: ws, end: ws + 0.3 }, ws, we, fast, moved);
        const atEnd = normalizeRange({ start: we - 0.3, end: we }, ws, we, fast, moved);
        for (const r of [atStart, atEnd]) {
          expect(r.end - r.start).toBeGreaterThanOrEqual(LIMITS.minClip - 1e-9);
          expect(r.start).toBeGreaterThanOrEqual(ws);
          expect(r.end).toBeLessThanOrEqual(we);
        }
      }
    }
  });
});

describe('defaultRange', () => {
  it('centres on the playhead', () => {
    expect(defaultRange(60, 0, 120, 30)).toEqual({ start: 45, end: 75 });
  });
  it('clamps at the edges', () => {
    expect(defaultRange(2, 0, 120, 30)).toEqual({ start: 0, end: 30 });
    expect(defaultRange(119, 0, 120, 30)).toEqual({ start: 90, end: 120 });
  });
  it('uses the whole window when it is short', () => {
    expect(defaultRange(5, 0, 12, 30)).toEqual({ start: 0, end: 12 });
  });
  it('works on a live window at the live edge', () => {
    expect(defaultRange(7300, 3700, 7300, 30)).toEqual({ start: 7270, end: 7300 });
  });
  it('never rounds past a window edge that is not a whole millisecond', () => {
    expect(defaultRange(15, 10.0004, 20.0006, 30)).toEqual({ start: 10.0004, end: 20.0006 });
  });
  it('survives NaN and Infinity', () => {
    expect(defaultRange(NaN, 0, 120, 30)).toEqual({ start: 0, end: 30 });
    expect(defaultRange(Infinity, 0, 120, 30)).toEqual({ start: 90, end: 120 });
    expect(defaultRange(10, 0, Infinity, 30)).toEqual({ start: 0, end: 0 });
  });
});

describe('nudge', () => {
  const win = [0, 120] as const;
  it('moves one edge by the step', () => {
    expect(nudge({ start: 10, end: 40 }, 'start', LIMITS.stepFine, win, fast)).toEqual({ start: 10.1, end: 40 });
    expect(nudge({ start: 10, end: 40 }, 'end', -LIMITS.stepPage, win, fast)).toEqual({ start: 10, end: 30 });
  });
  it('stops at the other edge minus the minimum', () => {
    expect(nudge({ start: 35, end: 40 }, 'start', 10, win, fast)).toEqual({ start: 39, end: 40 });
    expect(nudge({ start: 10, end: 12 }, 'end', -10, win, fast)).toEqual({ start: 10, end: 11 });
  });
  it('stops at the window', () => {
    expect(nudge({ start: 0.05, end: 40 }, 'start', -1, win, fast)).toEqual({ start: 0, end: 40 });
    expect(nudge({ start: 10, end: 40 }, 'end', Infinity, win, fast)).toEqual({ start: 10, end: 120 });
  });
  it('moves the whole range and keeps its length', () => {
    expect(nudge({ start: 10, end: 40 }, 'both', 5, win, fast)).toEqual({ start: 15, end: 45 });
    expect(nudge({ start: 100, end: 115 }, 'both', 10, win, fast)).toEqual({ start: 105, end: 120 });
  });
  it('stops the moved edge at the maximum', () => {
    expect(nudge({ start: 0, end: 600 }, 'end', 10, [0, 3600], fast)).toEqual({ start: 0, end: 600 });
  });
  it('ignores a NaN delta', () => {
    expect(nudge({ start: 10, end: 40 }, 'start', NaN, win, fast)).toEqual({ start: 10, end: 40 });
  });
  it('accumulates fine steps without float dust', () => {
    let r = { start: 0, end: 30 };
    for (let i = 0; i < 3; i++) r = nudge(r, 'start', 0.1, win, fast);
    expect(r).toEqual({ start: 0.3, end: 30 });
  });
});
