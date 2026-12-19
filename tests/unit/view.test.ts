import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LADDER,
  MIN_SPAN,
  autoZoomTarget,
  barLayout,
  centreOn,
  clampView,
  fullView,
  hasMultiple,
  isZoomed,
  lerpView,
  majorTimes,
  panBy,
  tOf,
  ticksFor,
  wheelFactor,
  xOf,
  zoomAround,
  type FieldMap,
} from '../../src/ui/view';

const map = (start: number, end: number, width = 1000, x0 = 10): FieldMap => ({ x0, width, view: { start, end } });

describe('time <-> x mapping', () => {
  it('maps the view onto the field and back', () => {
    const m = map(20, 120);
    expect(xOf(m, 20)).toBe(10);
    expect(xOf(m, 120)).toBe(1010);
    expect(xOf(m, 70)).toBe(510);
    expect(tOf(m, 510)).toBeCloseTo(70);
    for (const t of [20, 33.3, 99.9]) expect(tOf(m, xOf(m, t))).toBeCloseTo(t, 9);
  });
});

describe('views', () => {
  it('fullView covers the window and survives an empty one', () => {
    expect(fullView(0, 120)).toEqual({ start: 0, end: 120 });
    expect(fullView(5, 5)).toEqual({ start: 5, end: 6 });
  });

  it('clampView keeps the view inside the window and at least MIN_SPAN wide', () => {
    expect(clampView({ start: -10, end: 20 }, 0, 100)).toEqual({ start: 0, end: 30 });
    expect(clampView({ start: 90, end: 120 }, 0, 100)).toEqual({ start: 70, end: 100 });
    expect(clampView({ start: 50, end: 50.5 }, 0, 100)).toEqual({ start: 50, end: 50 + MIN_SPAN });
    expect(clampView({ start: -5, end: 500 }, 0, 100)).toEqual({ start: 0, end: 100 });
    // A window shorter than MIN_SPAN: the whole window.
    expect(clampView({ start: 0, end: 0.2 }, 0, 1)).toEqual({ start: 0, end: 1 });
    expect(clampView({ start: NaN, end: NaN }, 0, 100)).toEqual({ start: 0, end: 100 });
  });

  it('isZoomed is false for the full view only', () => {
    expect(isZoomed({ start: 0, end: 100 }, 0, 100)).toBe(false);
    expect(isZoomed({ start: 0, end: 90 }, 0, 100)).toBe(true);
  });

  it('zoomAround keeps the anchor time under the same pixel', () => {
    const v = { start: 0, end: 100 };
    const z = zoomAround(v, 25, 2, 0, 100);
    expect(z.end - z.start).toBeCloseTo(50);
    expect((25 - z.start) / (z.end - z.start)).toBeCloseTo(0.25);
    // Zoom out past the window clamps to the window.
    expect(zoomAround(z, 25, 0.01, 0, 100)).toEqual({ start: 0, end: 100 });
    // Never narrower than MIN_SPAN.
    const tiny = zoomAround(v, 50, 1e6, 0, 100);
    expect(tiny.end - tiny.start).toBeCloseTo(MIN_SPAN);
    expect(zoomAround(v, 50, 0, 0, 100)).toBe(v);
  });

  it('panBy and centreOn keep the span and stay inside the window', () => {
    const v = { start: 10, end: 30 };
    expect(panBy(v, 5, 0, 100)).toEqual({ start: 15, end: 35 });
    expect(panBy(v, -50, 0, 100)).toEqual({ start: 0, end: 20 });
    expect(panBy(v, 500, 0, 100)).toEqual({ start: 80, end: 100 });
    expect(centreOn(v, 50, 0, 100)).toEqual({ start: 40, end: 60 });
    expect(centreOn(v, 99, 0, 100)).toEqual({ start: 80, end: 100 });
  });

  it('lerpView interpolates both ends', () => {
    expect(lerpView({ start: 0, end: 100 }, { start: 20, end: 40 }, 0.5)).toEqual({ start: 10, end: 70 });
  });
});

describe('autoZoomTarget', () => {
  it('zooms so a narrow selection spans about a third of the field', () => {
    const v = autoZoomTarget({ start: 3600, end: 3610 }, { start: 0, end: 7200 }, 0, 7200, 900);
    expect(v).not.toBeNull();
    expect(v!.end - v!.start).toBeCloseTo(30);
    expect((v!.start + v!.end) / 2).toBeCloseTo(3605);
  });

  it('leaves a wide-enough selection alone', () => {
    expect(autoZoomTarget({ start: 0, end: 30 }, { start: 0, end: 120 }, 0, 120, 900)).toBeNull();
  });

  it('does nothing for an unusable width or range', () => {
    expect(autoZoomTarget({ start: 0, end: 1 }, { start: 0, end: 7200 }, 0, 7200, 0)).toBeNull();
    expect(autoZoomTarget({ start: 5, end: 5 }, { start: 0, end: 7200 }, 0, 7200, 900)).toBeNull();
  });
});

describe('wheelFactor', () => {
  it('zooms in on wheel up, out on wheel down, and is symmetric', () => {
    expect(wheelFactor(-100)).toBeGreaterThan(1);
    expect(wheelFactor(100)).toBeLessThan(1);
    expect(wheelFactor(100) * wheelFactor(-100)).toBeCloseTo(1);
    expect(wheelFactor(0)).toBe(1);
  });

  it('scales line and page deltas and caps huge ones', () => {
    expect(wheelFactor(3, 1)).toBeCloseTo(wheelFactor(48));
    expect(wheelFactor(1, 2)).toBeCloseTo(wheelFactor(300));
    expect(wheelFactor(1e6)).toBeCloseTo(wheelFactor(300));
  });
});

describe('ruler', () => {
  it('picks the smallest ladder step whose labels are at least 72 px apart', () => {
    // 120 s over 900 px: 7.5 px/s -> 10 s labels (75 px).
    expect(ticksFor(120 / 900).major).toBe(10);
    // 2 h over 900 px: 0.125 px/s -> 600 s labels (75 px).
    expect(ticksFor(7200 / 900).major).toBe(600);
    // Deep zoom: 2 s over 900 px -> 0.2 s labels (90 px).
    expect(ticksFor(2 / 900).major).toBe(0.2);
    // Absurdly long: the top of the ladder.
    expect(ticksFor(1e9).major).toBe(LADDER[LADDER.length - 1]);
  });

  it('mid and minor steps divide the major step', () => {
    for (const spp of [0.001, 0.05, 0.13, 1, 8, 40]) {
      const t = ticksFor(spp);
      expect(t.mid).toBeLessThanOrEqual(t.major);
      expect(t.minor).toBeLessThanOrEqual(t.mid);
      expect(Math.abs(t.major / t.mid - Math.round(t.major / t.mid))).toBeLessThan(1e-6);
      expect(Math.abs(t.major / t.minor - Math.round(t.major / t.minor))).toBeLessThan(1e-6);
    }
  });

  it('the ladder is regular: minor divides mid, mid divides major, at every scale', () => {
    const whole = (a: number, b: number) => Math.abs(a / b - Math.round(a / b)) < 1e-6;
    // 120 s over ~900 px used to give major 10, mid 5, minor 2: ticks at 0,2,4,5,6,8,10.
    expect(whole(ticksFor(120 / 900).mid, ticksFor(120 / 900).minor)).toBe(true);
    for (let spp = 0.0005; spp < 100; spp *= 1.07) {
      const t = ticksFor(spp);
      expect(whole(t.mid, t.minor), `spp ${spp}: mid ${t.mid} / minor ${t.minor}`).toBe(true);
      expect(whole(t.major, t.mid), `spp ${spp}: major ${t.major} / mid ${t.mid}`).toBe(true);
    }
  });

  it('hasMultiple finds a step multiple inside a half-open span', () => {
    expect(hasMultiple(9.5, 10.5, 10)).toBe(true);
    expect(hasMultiple(10, 10.1, 10)).toBe(true);
    expect(hasMultiple(10.1, 19.9, 10)).toBe(false);
    expect(hasMultiple(19.9, 20, 10)).toBe(false);
  });

  it('majorTimes lists the labelled times inside the view, rounded', () => {
    expect(majorTimes({ start: 5, end: 41 }, 10)).toEqual([10, 20, 30, 40]);
    expect(majorTimes({ start: 0, end: 0.6 }, 0.2)).toEqual([0, 0.2, 0.4, 0.6]);
  });

  it('barLayout lays one bar per slot and marks the labelled ones', () => {
    const m = map(0, 120, 900, 0);
    const ticks = ticksFor(120 / 900);
    const bars = barLayout(m, ticks);
    expect(bars).toHaveLength(180);
    expect(bars[0]!.x).toBe(0);
    expect(bars[179]!.t1).toBeCloseTo(120);
    // Every 10 s label lands in exactly one level-3 bar.
    expect(bars.filter((b) => b.level === 3)).toHaveLength(12);
    expect(barLayout(map(0, 1, 2, 0), ticks)).toHaveLength(1);
  });
});

describe('timeline palette', () => {
  const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  const sat = (hex: string) => {
    const c = rgb(hex);
    const mx = Math.max(...c);
    const mn = Math.min(...c);
    const l = (mx + mn) / 2;
    return mx === mn ? 0 : (mx - mn) / (l > 0.5 ? 2 - mx - mn : mx + mn);
  };
  const lum = (c: number[]) => {
    const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  /** Colourfulness (max − min channel, 0–1) and hue in degrees. */
  const chroma = (hex: string) => {
    const [r, g, b] = rgb(hex);
    const mx = Math.max(r, g, b);
    const d = mx - Math.min(r, g, b);
    const h = d === 0 ? 0 : mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return { c: d, h: h * 60 };
  };
  // The bar's ground (styles.ts SMOKE): warm ink rgb(36 28 33), solid and as its .91 glass over a white video frame.
  const ink = [36, 28, 33];
  const grounds = [ink, ink.map((v) => Math.round(v * 0.91 + 255 * 0.09))].map((g) => lum(g.map((v) => v / 255)));
  const contrast = (hex: string, ground: number) => (lum(rgb(hex)) + 0.05) / (ground + 0.05);
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(rgb(a)), lum(rgb(b))].sort((p, q) => q - p) as [number, number];
    return (x + 0.05) / (y + 0.05);
  };

  it('the selection is the lime accent and everything outside it is a warm grey', async () => {
    const { DARK } = await import('../../src/ui/timeline');
    const p = DARK as unknown as Record<string, string>;
    expect([p.lit, p.sel, p.edge]).toEqual(['#e8ff5a', '#e8ff5a', '#e8ff5a']);
    // Loaded or not must not change the colour: only the broken baseline says "not loaded".
    const inside = [p.lit, p.litOff].filter(Boolean) as string[];
    const outside = [p.dim, p.dimOff].filter(Boolean) as string[];
    for (const a of inside) {
      for (const b of outside) {
        expect(sat(a) - sat(b), `${a} vs ${b}`).toBeGreaterThan(0.5);
        // Lightness alone also separates them (forced colours and colour-blind readers).
        expect(ratio(a, b), `${a} vs ${b}`).toBeGreaterThanOrEqual(1.5);
      }
    }
    // Greys with a little warmth, the ink's: barely colourful (at most 10 % between channels), hue red to yellow.
    for (const c of [p.dim, p.mark, p.chapter, p.needle, p.loaded, p.played, p.play, p.bracket, p.label]) {
      const { c: k, h } = chroma(c!);
      expect(k, c).toBeLessThanOrEqual(0.1);
      expect(h, c).toBeGreaterThanOrEqual(0);
      expect(h, c).toBeLessThanOrEqual(60);
    }
  });

  it('forced colours: "not loaded" is a broken baseline in the text colour, never a second Highlight-like colour', async () => {
    const { forcedPalette } = await import('../../src/ui/timeline');
    const p = forcedPalette('CanvasText', 'GrayText', 'Highlight', 'Canvas');
    // In some contrast themes GrayText and Highlight are both bright (green and cyan): hue alone would tell them apart.
    expect(p.gap).toBe('CanvasText');
    expect([p.lit, p.sel, p.edge]).toEqual(['Highlight', 'Highlight', 'Highlight']);
    // A distinct pattern remains visible even when both text and selection are bright.
    const src = readFileSync(join(import.meta.dirname, '../../src/ui/timeline.ts'), 'utf8');
    expect(src).toContain('c.setLineDash([3, 4]);');
    expect(src).toContain('if (isZoomed(viewTo, scene.ws, scene.we) || viewK.ms) drawRail(c);');
  });

  it('every meaningful mark is 3:1 and the labels 4.5:1 on the ground, even over a white frame', async () => {
    const { DARK } = await import('../../src/ui/timeline');
    const p = DARK as unknown as Record<string, string>;
    for (const g of grounds) {
      for (const k of ['lit', 'dim', 'edge', 'mark', 'chapter', 'play', 'needle', 'loaded', 'played', 'sel', 'bracket']) {
        expect(contrast(p[k]!, g), k).toBeGreaterThanOrEqual(3);
      }
      expect(contrast(p.label!, g), 'label').toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio(p.chipText!, p.chipBg!)).toBeGreaterThanOrEqual(4.5);
    // Loaded, played and the selection stay in order of lightness on the rail.
    expect(lum(rgb(p.loaded!))).toBeLessThan(lum(rgb(p.played!)));
    expect(lum(rgb(p.played!))).toBeLessThan(lum(rgb(p.sel!)));
  });
});
