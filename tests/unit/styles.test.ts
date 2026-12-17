// Colour rules for the bar, the pill, the picker hint and the popup (DESIGN §2):
// one lime accent on the bar, the orange band in the popup, no violet, and the contrast the design promises.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');

type RGB = [number, number, number];
const hex = (h: string): RGB => {
  const v = h.length === 4 ? [...h.slice(1)].map((c) => c + c).join('') : h.slice(1, 7);
  return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16)) as RGB;
};
const lum = (c: RGB) => {
  const [r, g, b] = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as RGB;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: RGB, b: RGB) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};
const over = (top: RGB, alpha: number, under: RGB): RGB => top.map((v, i) => Math.round(v * alpha + under[i]! * (1 - alpha))) as RGB;

/** Custom properties declared in a block of CSS text. */
const tokens = (css: string, prefix: string): Record<string, string> =>
  Object.fromEntries([...css.matchAll(new RegExp(`--${prefix}-([\\w-]+):\\s*([^;]+);`, 'g'))].map((m) => [m[1]!, m[2]!.trim()]));

const styles = read('src/ui/styles.ts');
const sc = tokens(styles, 'sc');
const popup = read('src/popup/popup.css');
const lightAt = popup.indexOf('@media (prefers-color-scheme: light)');
const ppDark = tokens(popup.slice(0, lightAt), 'pp');
const ppLight = { ...ppDark, ...tokens(popup.slice(lightAt), 'pp') };
/** A token's colour, following var() references inside the same scheme. */
const pp = (t: Record<string, string>, k: string): RGB => {
  const v = t[k]!;
  const ref = /^var\(--pp-([\w-]+)\)$/.exec(v);
  return ref ? pp(t, ref[1]!) : hex(v);
};
/** The value a top-level popup rule gives a property: `rule(".pp-title", "color")`. */
const rule = (sel: string, prop: string): string => {
  const body = new RegExp(`\\n${sel.replace(/[.[\]"()*+?^$|\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(popup)?.[1] ?? '';
  return new RegExp(`\\n\\s*${prop}: ([^;]+);`).exec(body)?.[1]!.trim() ?? '';
};

// The pill's glass (rgb(14 14 16 / .92)).
const GLASS: RGB = [14, 14, 16];
// The bar's smoked glass (styles.ts SMOKE). Worst case: its lightest stop over a white video frame.
const smoke = /const SMOKE =\s*'([^']+)'/.exec(styles)![1]!;
const stops = [...smoke.matchAll(/rgb\((\d+) (\d+) (\d+)\/(\.\d+)\)/g)].map((m) => ({ rgb: [+m[1]!, +m[2]!, +m[3]!] as RGB, a: +m[4]! }));
const groundOverWhite = stops.map((s) => over(s.rgb, s.a, [255, 255, 255])).reduce((p, q) => (lum(p) >= lum(q) ? p : q));
const solid = hex(sc.solid!);

describe('bar tokens', () => {
  it('the glass is neutral, .92 opaque, without saturate()', () => {
    const pill = read('src/ui/pill.ts');
    expect(pill).toContain("'background:rgb(14 14 16/.92);-webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px)");
    for (const f of ['src/ui/styles.ts', 'src/ui/pill.ts', 'src/content/picker.ts']) expect(read(f), f).not.toMatch(/saturate\(/);
    // The Clip pill's #fafafa label on that glass over a white frame, and on its solid fallback.
    expect(pill).toContain("'color:#fafafa;");
    expect(ratio(hex('#fafafa'), over(GLASS, 0.92, [255, 255, 255]))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(hex('#fafafa'), GLASS)).toBeGreaterThanOrEqual(4.5);
  });

  it('the bar is smoked glass: two neutral stops, a blurred and mostly grey backdrop, solid where glass would not help', () => {
    expect(stops).toHaveLength(2);
    for (const s of stops) expect(Math.max(...s.rgb) - Math.min(...s.rgb), 'neutral').toBeLessThanOrEqual(2);
    expect(stops[1]!.a).toBeGreaterThan(stops[0]!.a);
    expect(smoke).toMatch(/backdrop-filter:blur\(18px\) grayscale\(\.75\)$/);
    expect(styles).toContain('.bar.below{${SOLID}}');
    expect(styles).toContain('@media (prefers-reduced-transparency:reduce){.bar{${SOLID}}}');
    expect(styles).toContain('@supports not (backdrop-filter:blur(1px)){.bar{${SOLID}}}');
    expect(styles).toMatch(/const SOLID = 'background:var\(--sc-solid\);-webkit-backdrop-filter:none;backdrop-filter:none'/);
  });

  it('text stays at 4.5:1 over the lightest stop on a white frame, and on the solid ground', () => {
    for (const k of ['text', 'text-2', 'text-3', 'warn', 'danger', 'ok']) {
      expect(ratio(hex(sc[k]!), groundOverWhite), k).toBeGreaterThanOrEqual(4.5);
      expect(ratio(hex(sc[k]!), solid), k).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('Save is lime with ink text; busy keeps its label off the lime', () => {
    expect(sc.accent).toBe('#e8ff5a');
    expect(sc['on-accent']).toBe('#0b0d00');
    expect(ratio(hex(sc.accent!), hex(sc['on-accent']!))).toBeGreaterThanOrEqual(4.5);
    const busy = /\.pri\[aria-busy=true\]\{[^}]*background:(#[0-9a-f]{6});color:(#[0-9a-f]{6})/.exec(styles)!;
    expect(ratio(hex(busy[2]!), hex(busy[1]!))).toBeGreaterThanOrEqual(4.5);
    // The progress bar under the label, against the busy button.
    expect(ratio(hex(sc.accent!), hex(busy[1]!))).toBeGreaterThanOrEqual(3);
    expect(styles).toMatch(/\.pri \.fill\{[^}]*inset:auto 0 0 0;height:3px/);
  });

  it('handles and the focus ring are at least 3:1 on the ground', () => {
    expect(ratio(hex(sc.accent!), groundOverWhite)).toBeGreaterThanOrEqual(3);
    expect(ratio(hex(sc.accent!), solid)).toBeGreaterThanOrEqual(3);
    expect(sc.focus).toBe('2px solid rgb(255 255 255/.9)');
    expect(ratio(over([255, 255, 255], 0.9, groundOverWhite), groundOverWhite)).toBeGreaterThanOrEqual(3);
  });

  it('forced colours: every hard-coded handle colour is replaced by a system colour', () => {
    const fc = styles.slice(styles.indexOf('@media (forced-colors:active)'));
    // Each selector that paints a handle grip outside the block is painted again inside it, with a system colour.
    const painted = [...styles.slice(0, styles.indexOf('@media (forced-colors:active)')).matchAll(/([^{}]*\.h i)\{background:#/g)];
    expect(painted.length).toBeGreaterThan(0);
    for (const m of painted) {
      const sel = m[1]!.trim();
      const inside = fc.split(`${sel}{background:`)[1] ?? '';
      expect(inside, sel).toMatch(/^(GrayText|Highlight|CanvasText|ButtonText)\}/);
    }
  });
});

describe('popup tokens', () => {
  it('carry no lime, and the focus ring is the same as the bar ring (dark scheme)', () => {
    // Lime means Save and the selection, on the bar only.
    expect(popup.toLowerCase()).not.toContain(sc.accent!);
    const norm = (v: string) => v.replace(/^2px solid /, '').replace(/\s+/g, '').replace(/\/0\./, '/.');
    expect(norm(ppDark.focus!)).toBe(norm(sc.focus!));
  });

  it('text and controls keep their contrast in both schemes', () => {
    for (const [name, t] of [
      ['dark', ppDark],
      ['light', ppLight],
    ] as const) {
      for (const bg of ['page', 'card']) {
        for (const k of ['text', 'text-2', 'text-3', 'bad']) {
          expect(ratio(hex(t[k]!), hex(t[bg]!)), `${name} ${k} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      // The focus ring on the page and on the card.
      for (const bg of ['page', 'card']) {
        const ring = name === 'dark' ? over([255, 255, 255], 0.9, hex(t[bg]!)) : pp(t, 'focus');
        expect(ratio(ring, hex(t[bg]!)), `${name} focus on ${bg}`).toBeGreaterThanOrEqual(3);
      }
      // The switch: off track, its white knob, the on track and its knob; the URL field's edge.
      expect(ratio(pp(t, 'track'), hex(t.card!)), `${name} track`).toBeGreaterThanOrEqual(3);
      expect(ratio(hex('#ffffff'), pp(t, 'track')), `${name} knob on track`).toBeGreaterThanOrEqual(3);
      expect(ratio(pp(t, 'on'), hex(t.card!)), `${name} on track`).toBeGreaterThanOrEqual(3);
      expect(ratio(pp(t, 'on-knob'), pp(t, 'on')), `${name} knob on the on track`).toBeGreaterThanOrEqual(3);
      expect(ratio(hex(t['field-edge']!), hex(t.card!)), `${name} field edge`).toBeGreaterThanOrEqual(3);
    }
    expect(popup).toMatch(/\.pp-input \{[^}]*border: 1px solid var\(--pp-field-edge\)/);
    // In light the on track and the focus ring are ink.
    expect(pp(ppLight, 'on')).toEqual(pp(ppLight, 'ink'));
    expect(pp(ppLight, 'focus')).toEqual(pp(ppLight, 'ink'));
  });

  it('the band: the name, the status and the Clip stub read on orange in both schemes', () => {
    // No light override: the band and its ink do not flip.
    expect(ppLight.band).toBe(ppDark.band);
    expect(ppLight.ink).toBe(ppDark.ink);
    const band = pp(ppDark, 'band');
    const ink = pp(ppDark, 'ink');
    expect(band).toEqual(hex('#ff895e'));
    expect(rule('.pp-head', 'background')).toBe('var(--pp-band)');
    expect(rule('.pp-title', 'color')).toBe('var(--pp-ink)');
    expect(rule('.pp-status', 'color')).toBe('var(--pp-ink)');
    expect(ratio(ink, band), 'ink on the band').toBeGreaterThanOrEqual(4.5);
    expect(ratio(hex(rule('.pp-status[data-tone="bad"]', 'color')), band), 'a refusal on the band').toBeGreaterThanOrEqual(4.5);
    // The stub: ink against the band (a control's edge), its label on it, and its focus ring drawn inside.
    expect(rule('.pp-primary', 'background')).toBe('var(--pp-ink)');
    const label = hex(rule('.pp-primary', 'color'));
    expect(ratio(ink, band), 'stub on the band').toBeGreaterThanOrEqual(3);
    expect(ratio(label, ink), 'Clip label').toBeGreaterThanOrEqual(4.5);
    expect(ratio(hex(rule('.pp-primary:focus-visible', 'outline-color')), ink), 'ring inside the stub').toBeGreaterThanOrEqual(3);
  });
});

describe('popup cascade', () => {
  it('the notched Clip stub draws its focus ring inside, where the mask keeps it', () => {
    expect(rule('.pp-primary', 'mask')).toMatch(/^radial-gradient\(7px at 0, #0000 98%, #000\) 0 \/ 51% no-repeat, radial-gradient\(7px at 100%/);
    expect(rule('.pp-primary:focus-visible', 'outline-offset')).toBe('-5px');
  });
});

describe('the mark', () => {
  it('is the toolbar icon orange in the bar and on the Clip pill, 3:1 or more on their glass over a white frame', () => {
    expect(read('static/icons/icon.svg')).toContain('fill="#FF895E"');
    expect(styles).toMatch(/\.brand\{[^}]*color:#ff895e\}/);
    expect(read('src/ui/pill.ts')).toContain('.mk{display:block;color:#ff895e}');
    const orange = hex('#ff895e');
    expect(ratio(orange, groundOverWhite)).toBeGreaterThanOrEqual(3);
    expect(ratio(orange, solid)).toBeGreaterThanOrEqual(3);
    expect(ratio(orange, over(GLASS, 0.92, [255, 255, 255]))).toBeGreaterThanOrEqual(3);
    // Lime stays the selection and Save colour; orange is only the mark.
    expect(sc.accent).toBe('#e8ff5a');
    expect(styles.match(/#ff895e/g)).toHaveLength(1);
  });
});

describe('no violet', () => {
  const FILES = [
    'src/ui/styles.ts',
    'src/ui/pill.ts',
    'src/ui/icons.ts',
    'src/ui/timeline.ts',
    'src/content/picker.ts',
    'src/popup/popup.css',
    'src/popup/popup.html',
    'static/icons/icon.svg',
  ];
  const hsl = ([r, g, b]: RGB) => {
    const [x, y, z] = [r / 255, g / 255, b / 255];
    const mx = Math.max(x, y, z);
    const mn = Math.min(x, y, z);
    const l = (mx + mn) / 2;
    if (mx === mn) return { h: 0, s: 0 };
    const d = mx - mn;
    const s = d / (l > 0.5 ? 2 - mx - mn : mx + mn);
    const h = mx === x ? ((y - z) / d + 6) % 6 : mx === y ? (z - x) / d + 2 : (x - y) / d + 4;
    return { h: h * 60, s };
  };

  it('no colour in the UI sources has a violet or lavender hue', () => {
    for (const f of FILES) {
      const text = read(f);
      const colours: [string, RGB][] = [
        ...[...text.matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)].map((m) => [m[0], hex(m[0].toLowerCase())] as [string, RGB]),
        ...[...text.matchAll(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/g)].map((m) => [m[0], [+m[1]!, +m[2]!, +m[3]!]] as [string, RGB]),
      ];
      for (const [src, c] of colours) {
        const { h, s } = hsl(c);
        // A tinted grey (a few % saturation) is invisible; anything stronger in 230°–310° reads as violet.
        expect(s > 0.12 && h >= 230 && h <= 310, `${f}: ${src}`).toBe(false);
      }
    }
  });
});
