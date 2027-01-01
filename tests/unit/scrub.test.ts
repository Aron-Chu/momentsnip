import { describe, expect, it } from 'vitest';
import {
  DRAG_PX,
  HOLD_MS,
  cancel,
  edgeBounds,
  keyRange,
  move,
  movedEdge,
  press,
  release,
  rubber,
  sameRange,
  setEdgeAt,
  snapTime,
  type ScrubCtx,
} from '../../src/ui/scrub';

// 0..100 s over 1000 px starting at x = 0: 10 px per second.
const ctx = (marks: number[] = []): ScrubCtx => ({
  window: [0, 100],
  limits: { min: 1, max: 60 },
  map: { x0: 0, width: 1000, view: { start: 0, end: 100 } },
  marks,
});
const keyCtx = { window: [0, 100] as const, limits: { min: 1, max: 60 } };
const R = (start: number, end: number) => ({ start, end });

describe('rubber band', () => {
  it('is zero at rest, grows, and never passes the limit', () => {
    expect(rubber(0)).toBe(0);
    expect(rubber(-20)).toBe(0);
    expect(rubber(10)).toBeGreaterThan(0);
    expect(rubber(100)).toBeGreaterThan(rubber(10));
    expect(rubber(1e9)).toBeLessThan(80);
    expect(rubber(1e9, 16)).toBeLessThan(16);
  });
});

describe('draw gesture', () => {
  it('a click without movement is a seek, not a range change', () => {
    const c = ctx();
    const g = press(R(10, 40), 500, 'field', 'mouse', 0, c);
    expect(move(g, 500 + DRAG_PX, 10, c)).toBe(false);
    expect(release(g, 503, false, c)).toEqual({ kind: 'seek', time: 50.3 });
  });

  it('dragging past the threshold draws from the press point, snapped to 0.1 s', () => {
    const c = ctx();
    const g = press(R(10, 40), 503, 'field', 'mouse', 0, c);
    expect(move(g, 657, 10, c)).toBe(true);
    expect(g.kind).toBe('draw');
    expect(g.edge).toBe('end');
    const r = release(g, 657, false, c);
    expect(r).toEqual({ kind: 'commit', range: { start: 50.3, end: 65.7 }, edge: 'end' });
  });

  it('a quick release ends where the pointer let go, even when the last move never arrived', () => {
    const c = ctx();
    const g = press(R(10, 40), 500, 'field', 'mouse', 0, c);
    move(g, 640, 10, c);
    expect(release(g, 657, false, c)).toEqual({ kind: 'commit', range: { start: 50, end: 65.7 }, edge: 'end' });
  });

  it('dragging left moves the start edge', () => {
    const c = ctx();
    const g = press(R(10, 40), 500, 'field', 'mouse', 0, c);
    move(g, 300, 10, c);
    expect(g.edge).toBe('start');
    expect(g.range).toEqual({ start: 30, end: 50 });
  });

  it('Alt keeps the unsnapped time', () => {
    const c = ctx();
    const g = press(R(10, 40), 500, 'field', 'mouse', 0, c);
    move(g, 654.4, 10, c);
    const r = release(g, 654.4, true, c);
    expect(r.kind === 'commit' && r.range.end).toBeCloseTo(65.44, 3);
  });

  it('respects the maximum length', () => {
    const c = ctx();
    const g = press(R(10, 40), 0, 'field', 'mouse', 0, c);
    move(g, 900, 10, c);
    expect(g.range.end - g.range.start).toBeLessThanOrEqual(60 + 1e-9);
  });

  it('past the field edge the range stops at the window and the band stretches', () => {
    const c = ctx();
    const g = press(R(10, 40), 900, 'field', 'mouse', 0, c);
    move(g, 1200, 10, c);
    expect(g.range.end).toBe(100);
    expect(g.over).toBeGreaterThan(0);
    expect(g.over).toBeLessThan(80);
  });

  it('touch: a quick swipe belongs to the page, a hold then drag draws', () => {
    const c = ctx();
    const swipe = press(R(10, 40), 500, 'field', 'touch', 0, c);
    expect(move(swipe, 560, HOLD_MS - 1, c)).toBe(false);
    expect(swipe.kind).toBe('dead');
    expect(release(swipe, 560, false, c)).toEqual({ kind: 'none' });

    const hold = press(R(10, 40), 500, 'field', 'touch', 0, c);
    expect(move(hold, 560, HOLD_MS + 1, c)).toBe(true);
    expect(hold.kind).toBe('draw');
  });
});

describe('handle gesture', () => {
  it('grabbing off-centre does not jump the edge', () => {
    const c = ctx();
    const g = press(R(10, 40), 404, 'end', 'mouse', 0, c);
    expect(g.kind).toBe('handle');
    expect(g.grabDx).toBe(4);
    move(g, 504, 10, c);
    expect(g.range).toEqual({ start: 10, end: 50 });
  });

  it('a press and release that does not move the handle keeps an edge off the 0.1 s grid', () => {
    const c = ctx();
    const g = press(R(10.04, 40), 100.4, 'start', 'mouse', 0, c);
    expect(release(g, 100.4, false, c)).toEqual({ kind: 'commit', range: { start: 10.04, end: 40 }, edge: 'start' });
    // A pointermove that does not change the time is not a drag either.
    const still = press(R(10.04, 40), 100.4, 'start', 'mouse', 0, c);
    move(still, 100.4, 10, c);
    expect(release(still, 100.4, false, c)).toEqual({ kind: 'commit', range: { start: 10.04, end: 40 }, edge: 'start' });
  });

  it('a handle released unmoved after the live window moved on gets the new window bounds', () => {
    const g = press(R(10.04, 40), 400, 'end', 'mouse', 0, ctx());
    // The window slid to 20..120 during the press: the start it left behind moves up to the window.
    const slid: ScrubCtx = { ...ctx(), window: [20, 120] };
    expect(release(g, 400, false, slid)).toEqual({ kind: 'commit', range: { start: 20, end: 40 }, edge: 'end' });
    // Still inside the window: the edges stay exact.
    const same = press(R(10.04, 40), 400, 'end', 'mouse', 0, ctx());
    expect(release(same, 400, false, { ...ctx(), window: [10, 110] })).toEqual({
      kind: 'commit',
      range: { start: 10.04, end: 40 },
      edge: 'end',
    });
  });

  it('a handle that was dragged still snaps on release, and Alt keeps it free', () => {
    const c = ctx();
    const g = press(R(10.04, 40), 100.4, 'start', 'mouse', 0, c);
    move(g, 150.4, 10, c);
    expect(release(g, 150.4, false, c)).toEqual({ kind: 'commit', range: { start: 15, end: 40 }, edge: 'start' });
    const free = press(R(10.04, 40), 100.4, 'start', 'mouse', 0, c);
    move(free, 150.4, 10, c);
    const r = release(free, 150.4, true, c);
    expect(r.kind === 'commit' && r.range.start).toBeCloseTo(15.04, 6);
  });

  it('cancel restores the range from before the gesture', () => {
    const c = ctx();
    const g = press(R(10, 40), 100, 'start', 'mouse', 0, c);
    move(g, 200, 10, c);
    expect(g.range.start).toBe(20);
    expect(cancel(g)).toEqual({ start: 10, end: 40 });
    expect(g.kind).toBe('dead');
    expect(move(g, 300, 20, c)).toBe(false);
  });
});

describe('snapTime', () => {
  it('snaps to a real mark within 6 px, else to 0.1 s', () => {
    const c = ctx([30]);
    expect(snapTime(29.6, c)).toBe(30); // 4 px away
    expect(snapTime(29.3, c)).toBe(29.3); // 7 px away
    expect(snapTime(12.345, c)).toBe(12.3);
    expect(snapTime(12.345, c, true)).toBe(12.345);
  });

  it('picks the nearest of two marks and clamps to the window', () => {
    const c = ctx([20, 20.4]);
    expect(snapTime(20.3, c)).toBe(20.4);
    expect(snapTime(-3, c)).toBe(0);
    expect(snapTime(140, c)).toBe(100);
  });
});

describe('keyboard', () => {
  it('arrows move 0.1 s, Shift 1 s, PageUp/PageDown 10 s', () => {
    expect(keyRange(R(10, 40), 'end', 'ArrowRight', false, keyCtx)).toEqual(R(10, 40.1));
    expect(keyRange(R(10, 40), 'end', 'ArrowLeft', true, keyCtx)).toEqual(R(10, 39));
    expect(keyRange(R(10, 40), 'start', 'PageUp', false, keyCtx)).toEqual(R(20, 40));
    expect(keyRange(R(10, 40), 'start', 'PageDown', false, keyCtx)).toEqual(R(0, 40));
    expect(keyRange(R(10, 40), 'start', 'x', false, keyCtx)).toBeNull();
  });

  it('Home and End go to the limits the other edge allows', () => {
    expect(edgeBounds(R(50, 80), 'start', keyCtx)).toEqual([20, 79]);
    expect(edgeBounds(R(50, 80), 'end', keyCtx)).toEqual([51, 100]);
    expect(keyRange(R(50, 80), 'start', 'Home', false, keyCtx)).toEqual(R(20, 80));
    expect(keyRange(R(50, 80), 'end', 'End', false, keyCtx)).toEqual(R(50, 100));
  });

  it('I/O put an edge at the playhead, or move the range when the length rules forbid it', () => {
    expect(setEdgeAt(R(10, 40), 'start', 20, keyCtx)).toEqual(R(20, 40));
    expect(setEdgeAt(R(10, 40), 'end', 70, keyCtx)).toEqual(R(10, 70));
    // Start past the end: the 30 s range moves to start there.
    expect(setEdgeAt(R(10, 40), 'start', 50, keyCtx)).toEqual(R(50, 80));
    // End before the start: the range moves to end there.
    expect(setEdgeAt(R(10, 40), 'end', 5, keyCtx)).toEqual(R(0, 30));
  });
});

describe('helpers', () => {
  it('sameRange and movedEdge', () => {
    expect(sameRange(R(1, 2), R(1, 2 + 1e-9))).toBe(true);
    expect(sameRange(R(1, 2), R(1, 2.1))).toBe(false);
    expect(movedEdge(R(1, 2), R(1.5, 2))).toBe('start');
    expect(movedEdge(R(1, 2), R(1, 3))).toBe('end');
    expect(movedEdge(R(1, 2), R(2, 3))).toBe('both');
  });
});
