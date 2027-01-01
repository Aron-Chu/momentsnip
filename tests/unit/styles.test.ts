// Colour rules for the bar, the pill, the picker hint and the popup (DESIGN §2):
// one lime accent on the bar, legible settings in both themes, no violet, and the contrast the design promises.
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

const styles = read('src/ui/styles.js');
const forced = styles.indexOf('@media (forced-colors:active)');
const sc = tokens(styles.slice(0, forced), 'sc');
const popup = read('src/popup/popup.css');
const lightAt = popup.indexOf('@media (prefers-color-scheme: light)');
const ppDark = tokens(popup.slice(0, lightAt), 'pp');
const ppLight = { ...ppDark, ...tokens(popup.slice(lightAt, popup.indexOf('}', lightAt)), 'pp') };
/** A token's colour, following var() references inside the same scheme. */
const pp = (t: Record<string, string>, k: string): RGB => {
  const v = t[k]!;
  const ref = /^var\(--pp-([\w-]+)\)$/.exec(v);
  return ref ? pp(t, ref[1]!) : hex(v);
};
/** The value a top-level popup rule gives a property: `rule("body", "width")`. */
const rule = (sel: string, prop: string): string => {
  const body = new RegExp(`\\n${sel.replace(/[.[\]"()*+?^$|\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(popup)?.[1] ?? '';
  return new RegExp(`\\n\\s*${prop}: ([^;]+);`).exec(body)?.[1]!.trim() ?? '';
};

// Solid ink ground behind both the picker button and its hint.
const INK: RGB = [36, 28, 33];
const solid = hex(sc.solid!);

describe('bar tokens', () => {
  it('keeps the edges of the notes, a stop, the preview bubble and the width track visible against dark pages and the ground', () => {
    const edge = styles.match(/\.precision input::-webkit-slider-runnable-track\{background:(#\w+)/)?.[1];
    expect(edge).toBeDefined();
    for (const sel of ['.bar[data-kind=stop]{', ':is(.msgrow,.precision,.back){', '.peek{', '.dock .row .cancel{', '.bar[data-kind=notice]:has(.act.primary) .save{']) {
      expect(styles.split('\n').find((l) => l.startsWith(sel)), sel).toContain('inset 0 0 0 1px ' + edge);
    }
    for (const bg of [solid, hex('#212121'), hex('#0f0f0f')]) {
      expect(ratio(hex(edge!), bg)).toBeGreaterThanOrEqual(3);
    }
    expect(ratio(hex(edge!), hex(sc.text!))).toBeGreaterThanOrEqual(3);
  });

  it('the pill and hint use solid warm ink with no per-video filters or animation', () => {
    const pill = read('src/ui/pill.ts');
    expect(pill).toContain("'background:#241c21;border:1px solid #fff3'");
    expect(pill).not.toMatch(/backdrop-filter:blur|animation:/);
    expect(Math.max(...INK) - Math.min(...INK), 'barely coloured').toBeLessThanOrEqual(8);
    for (const f of ['src/ui/pill.ts', 'src/content/picker.ts']) expect(read(f), f).not.toMatch(/saturate\(/);
    // The Clip button and the hint share the same opaque surface.
    expect(pill).toContain("'color:#faf9f4;");
    expect(read('src/content/picker.ts')).toContain('`${GLASS_SOLID};color:#faf9f4;`');
    expect(ratio(hex('#faf9f4'), INK)).toBeGreaterThanOrEqual(4.5);
  });

  it('words always sit on solid warm ink; only the icon tiles are see-through, and their icons hold 3:1 over any video', () => {
    expect(solid).toEqual(INK);
    expect(Math.max(...solid) - Math.min(...solid), 'barely coloured').toBeLessThanOrEqual(8);
    const rules = styles.split('\n');
    // Everything that carries words has the solid ground: the line, the tools, the back, a stop, a name, Cancel.
    for (const sel of [':is(.msgrow,.precision,.back){', '.bar[data-kind=stop]{', '.dock .row .ico:after{', '.dock .row .cancel{']) {
      expect(rules.find((l) => l.startsWith(sel)), sel).toContain('background:var(--sc-solid)');
    }
    // The two times are the handles: ink on lime, and the bar's own ground while one is typed or a clip is saved.
    const tag = rules.find((l) => l.startsWith('.ro bdi{'))!;
    expect(tag).toContain('background:var(--sc-accent);color:var(--sc-on-accent)');
    expect(tag, 'an ink edge keeps them apart from a bright video').toContain('box-shadow:0 0 0 2px var(--sc-solid)');
    for (const sel of ['.ro span bdi:focus{', '.lock .ro bdi{']) {
      expect(rules.find((l) => l.startsWith(sel)), sel).toContain('background:var(--sc-solid);color:var(--sc-text)');
    }
    const lit = /\.ro \.hot\{background:(#[0-9a-f]{6})/.exec(styles)![1]!;
    expect(ratio(hex(lit), hex(sc['on-accent']!))).toBeGreaterThanOrEqual(4.5);
    // The blur is asked for once, by the icon tiles, and is off where it is not wanted.
    const blurred = rules.filter((l) => /backdrop-filter:blur/.test(l));
    expect(blurred).toHaveLength(1);
    expect(blurred[0]).toMatch(/^\.dock \.row \.ico\{/);
    expect(styles).toMatch(/prefers-reduced-transparency:reduce\)\{\.bar\.dock\{--tile:var\(--sc-solid\)\}\}/);
    expect(styles.slice(forced)).toContain('.dock .row .ico{background:Canvas;backdrop-filter:none}');
    // The tint alone, with no help from the blur, over a white frame.
    const [, r, g, b, a] = /--tile:rgb\((\d+) (\d+) (\d+)\/([\d.]+)\)/.exec(styles)!.map(Number);
    expect(ratio(hex(sc.text!), over([r!, g!, b!], a!, [255, 255, 255]))).toBeGreaterThanOrEqual(3);
  });

  it('text stays at 4.5:1 on the ground', () => {
    for (const k of ['text', 'text-2', 'text-3', 'warn', 'danger', 'ok']) {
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
    expect(ratio(hex(sc.accent!), solid)).toBeGreaterThanOrEqual(3);
    expect(sc.focus).toBe('2px solid rgb(255 255 255/.9)');
    expect(ratio(over([255, 255, 255], 0.9, solid), solid)).toBeGreaterThanOrEqual(3);
  });

  it('Save keeps the shared outer focus ring, including in forced colours', () => {
    expect(styles).toMatch(/\.pri\{[^}]*background:var\(--sc-accent\);color:var\(--sc-on-accent\)/);
    expect(styles).not.toMatch(/\.pri\{[^}]*mask:/);
    expect(styles).toMatch(/(^|\n)button:focus-visible[^{}]*\{outline:var\(--sc-focus\);outline-offset:2px\}/);
    const fc = styles.slice(styles.indexOf('@media (forced-colors:active)'));
    expect(fc).toMatch(/\.pri,\.act\.primary\{[^}]*background:Highlight;color:HighlightText/);
    // One token carries the ring for Save, the handles and every other control.
    // Chrome gives a ring its own colour there; Save keeps its colours to itself, so its ring is named.
    expect(fc).toContain('.pri:focus-visible{outline-color:CanvasText}');
  });

  it('the message row is tall enough for the saved notice and its perforation, so the bar keeps its height', () => {
    const px = (re: RegExp) => +re.exec(styles)![1]!;
    const row = px(/\.msgrow\{[^}]*min-height:(\d+)px/);
    const perf = px(/\.toast\{border-top:(\d+)px dotted/) + px(/\.toast\{[^}]*padding-top:(\d+)px/);
    // The tallest thing a saved notice holds on one line is an action, 24 px.
    const action = px(/\.act\{[^}]*min-height:(\d+)px/);
    expect(row).toBeGreaterThanOrEqual(perf + action);
  });

  it('forced colours: the back\'s switches are Chrome\'s own, and nothing repaints Save on hover', () => {
    const fc = styles.slice(styles.indexOf('@media (forced-colors:active)'));
    expect(fc).toContain('.back input{appearance:auto}.back input:after{content:none}');
    expect(styles).not.toMatch(/\.pri:hover[^{}]*\{[^}]*color:/);
    // The plain action's hover colour (light) must not reach a bright one, whose ground stays lime.
    expect(styles).toMatch(/\.act:hover:not\(\.primary,/);
  });

  it('forced colours: the times keep the look of a handle, in system colours', () => {
    const fc = styles.slice(styles.indexOf('@media (forced-colors:active)'));
    const tag = /\n\.ro bdi:not\(:focus,\.lock \*\)\{([^}]*)\}/.exec(fc)?.[1] ?? '';
    expect(tag).toContain('forced-color-adjust:none');
    expect(tag).toMatch(/background:Highlight(!important)?;color:HighlightText/);
    expect(tag).not.toMatch(/#[0-9a-f]{3}|var\(/);
  });
});

describe('popup tokens', () => {
  it('carry no lime, and match the bar for text, status and focus (dark scheme)', () => {
    // Lime means Save and the selection, on the bar only.
    expect(popup.toLowerCase()).not.toContain(sc.accent!);
    for (const k of ['text', 'text-2', 'ok']) expect(ppDark[k], k).toBe(sc[k]);
    expect(ppDark.bad).toBe(sc.danger);
    // White at nine tenths, written the short way on the page.
    expect(sc.focus).toBe('2px solid rgb(255 255 255/.9)');
    expect(ppDark.focus).toBe('#ffffff' + Math.round(0.9 * 255).toString(16));
  });

  it('text and controls keep their contrast in both schemes', () => {
    for (const [name, t] of [
      ['dark', ppDark],
      ['light', ppLight],
    ] as const) {
      for (const bg of ['page', 'card']) {
        for (const k of ['text', 'text-2', 'bad']) {
          expect(ratio(hex(t[k]!), hex(t[bg]!)), `${name} ${k} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      // The focus ring on the page and on the card.
      for (const bg of ['page', 'card']) {
        const ring = name === 'dark' ? over([255, 255, 255], 0.9, hex(t[bg]!)) : pp(t, 'focus');
        expect(ratio(ring, hex(t[bg]!)), `${name} focus on ${bg}`).toBeGreaterThanOrEqual(3);
      }
      // The switch: off track, its white knob, the on track and its knob; the URL field's edge.
      expect(ratio(pp(t, 'field-edge'), hex(t.card!)), `${name} track`).toBeGreaterThanOrEqual(3);
      expect(ratio(hex('#ffffff'), pp(t, 'field-edge')), `${name} knob on track`).toBeGreaterThanOrEqual(3);
      expect(ratio(pp(t, 'text'), hex(t.card!)), `${name} on track`).toBeGreaterThanOrEqual(3);
      expect(ratio(pp(t, 'page'), pp(t, 'text')), `${name} knob on the on track`).toBeGreaterThanOrEqual(3);
      expect(ratio(hex(t['field-edge']!), hex(t.card!)), `${name} field edge`).toBeGreaterThanOrEqual(3);
    }
    expect(popup).toMatch(/\.pp-input \{[^}]*border: 1px solid var\(--pp-field-edge\)/);
    // In light the on track and the focus ring are ink.
    expect(popup).toContain('.pp-switch[aria-checked=true] {background:var(--pp-text)}');
    expect(pp(ppLight, 'focus')).toEqual(pp(ppLight, 'text'));
  });

  it('the header, instructions, excluded sites and desktop status remain legible', () => {
    expect(popup).toMatch(/header \{[^}]*background:#ff895e;color:#241c21/);
    expect(ratio(INK, hex('#ff895e'))).toBeGreaterThanOrEqual(4.5);
    expect(popup).toContain('#except::placeholder {color:var(--pp-text-2)}');
    expect(popup).toMatch(/\np \{[^}]*color:var\(--pp-text-2\)/);
    for (const theme of [ppDark, ppLight]) {
      for (const token of ['text', 'text-2', 'ok', 'bad']) {
        expect(ratio(pp(theme, token), pp(theme, 'card')), token).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps the settings switch reachable on a narrow page and both settings actions at least 44px tall', () => {
    expect(rule('body', 'width')).toBe('min(100%, 992px)');
    expect(popup).toMatch(/\n\.row \{min-height:44px/);
    expect(rule('.pp-switch::before', 'inset')).toBe('-9px -3px');
  });
});

describe('the mark', () => {
  it('is the toolbar icon orange on the Clip pill, 3:1 or more on its ground', () => {
    expect(read('static/icons/icon.svg')).toContain('fill="#FF895E"');
    // On the pill the mark is torn off from the word along a dotted perforation.
    expect(read('src/ui/pill.ts')).toContain('.mk{display:block;color:#ff895e;padding-right:6px;border-right:2px dotted #fff6}');
    const orange = hex('#ff895e');
    expect(ratio(orange, INK)).toBeGreaterThanOrEqual(3);
    // Lime stays the selection and Save colour; the mascot is the only orange on the bar.
    expect(sc.accent).toBe('#e8ff5a');
    const painted = styles.split('\n').filter((l) => l.includes('#ff895e'));
    expect(painted).toHaveLength(1);
    expect(painted[0]).toMatch(/^\.pet\{/);
    expect(styles.slice(forced)).toContain('.pet{fill:CanvasText}');
  });
});

describe('no violet', () => {
  const FILES = [
    'src/ui/styles.js',
    'src/ui/pill.ts',
    'src/ui/icons.ts',
    'src/ui/timeline.ts',
    'src/content/picker.ts',
    'src/popup/popup.css',
    'src/popup/bar.css',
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
