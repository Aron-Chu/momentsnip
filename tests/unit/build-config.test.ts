import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

type Config = {
  ENTRIES: [src: string, dest: string, format: string][];
  STATIC: [src: string, dest: string][];
  STATIC_SKIP: string[];
  BUDGETS: [label: string, files: string[], limit: number][];
};
const cfg = (await import(new URL('../../scripts/build-config.mjs', import.meta.url).href)) as Config;
const root = new URL('../../', import.meta.url);

/** Every .js and .html the build writes into dist/<target>, relative to it. */
function emitted(): string[] {
  const out = cfg.ENTRIES.map(([, dest]) => dest);
  for (const [src, dest] of cfg.STATIC) {
    const files = statSync(new URL(src, root)).isFile()
      ? [dest]
      : (readdirSync(fileURLToPath(new URL(src, root)), { recursive: true }) as string[]).map((f) =>
          [dest, f.replace(/\\/g, '/')].filter((p) => p !== '.').join('/'),
        );
    out.push(...files);
  }
  return out.filter((f) => /\.(m?js|html)$/.test(f));
}

it('includes the license and notice at the root of the extension', () => {
  expect(cfg.STATIC).toEqual(expect.arrayContaining([['LICENSE', 'LICENSE'], ['NOTICE', 'NOTICE']]));
});

describe('size budgets (#43)', () => {
  it('cover every bundle and page the build emits, the offscreen host included', () => {
    const covered = new Set(cfg.BUDGETS.flatMap(([, files]) => files));
    const files = emitted();
    expect(files).toEqual(expect.arrayContaining(['sw.js', 'content/engine.js', 'offscreen/offscreen.js', 'offscreen/offscreen.html']));
    expect(files.filter((f) => !covered.has(f))).toEqual([]);
  });

  it('name only files the build emits, each in one row', () => {
    const all = cfg.BUDGETS.flatMap(([, files]) => files);
    const made = new Set([...cfg.ENTRIES.map(([, d]) => d), ...cfg.STATIC.map(([, d]) => d)]);
    expect(all.filter((f) => !made.has(f))).toEqual([]);
    expect(new Set(all).size).toBe(all.length);
    expect(cfg.BUDGETS.every(([, , limit]) => limit > 0)).toBe(true);
  });
});

describe('one copy of the engine', () => {
  it('the offscreen document loads content/engine.js before its own host script, both classic', () => {
    const html = readFileSync(fileURLToPath(new URL('src/offscreen/offscreen.html', root)), 'utf8');
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]!);
    expect(scripts.map((a) => /src="([^"]+)"/.exec(a)?.[1])).toEqual(['../content/engine.js', 'offscreen.js']);
    expect(scripts.some((a) => /type=/.test(a))).toBe(false);
    const src = readFileSync(fileURLToPath(new URL('src/offscreen/offscreen.ts', root)), 'utf8');
    expect(src).not.toMatch(/from '\.\.\/engine\//);
  });

  it('budgets the offscreen host at 2 KB, not a second engine', () => {
    const row = cfg.BUDGETS.find(([, files]) => files.includes('offscreen/offscreen.js'));
    expect(row?.[2]).toBeLessThanOrEqual(2 * 1024);
  });
});

describe('static files', () => {
  it('skips only files that exist, and keeps the source of the PNG icons out of the package', () => {
    expect(cfg.STATIC_SKIP).toContain('static/icons/icon.svg');
    for (const f of cfg.STATIC_SKIP) expect(existsSync(fileURLToPath(new URL(f, root))), f).toBe(true);
  });
});

describe('the editor hand-off', () => {
  const h = cfg as unknown as {
    handoffFor(target: string): boolean;
    defineFor(target: string): Record<string, string>;
    HANDOFF_MESSAGES: string[];
    dropHandoff(text: string): string;
  };
  const read = (f: string) => readFileSync(fileURLToPath(new URL(f, root)), 'utf8');

  it('is only in the dev build', () => {
    expect(['dev', 'store', 'e2e', 'e2e-power'].filter((t) => h.handoffFor(t))).toEqual(['dev']);
    expect(h.defineFor('dev').__PC_HANDOFF__).toBe('true');
    expect(h.defineFor('store').__PC_HANDOFF__).toBe('false');
  });

  it('a build without it ships no hand-off markup, styles or messages, and no text naming Tiltup or a loopback address', () => {
    const html = h.dropHandoff(read('src/popup/popup.html'));
    expect(html).not.toMatch(/make-|id="url|handoff/);
    expect(html).toContain('id="all-msg"');
    expect(html).toContain('</section>');
    const css = h.dropHandoff(read('src/popup/popup.css'));
    expect(css).not.toMatch(/\.pp-input|\.pp-link|handoff|hand-off/i);
    expect(css).toContain('.pp-switch');
    const catalog = JSON.parse(read('static/_locales/en/messages.json')) as Record<string, { message: string }>;
    for (const key of h.HANDOFF_MESSAGES) expect(catalog[key], key).toBeDefined();
    const kept = Object.entries(catalog).filter(([key]) => !h.HANDOFF_MESSAGES.includes(key));
    expect(kept.filter(([, v]) => /tiltup|localhost|127\.0\.0\.1/i.test(v.message)).map(([key]) => key)).toEqual([]);
  });
});
