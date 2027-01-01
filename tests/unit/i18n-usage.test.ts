import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const catalog = JSON.parse(readFileSync(join(root, 'static/_locales/en/messages.json'), 'utf8')) as Record<string, unknown>;
const have = new Set(Object.keys(catalog).map((k) => k.toLowerCase()));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|html)$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}
const files = walk(join(root, 'src')).map((f) => ({ f: f.slice(root.length), text: readFileSync(f, 'utf8') }));
const manifest = ['manifest.base.json', 'scripts/build.mjs'].map((f) => readFileSync(join(root, f), 'utf8')).join('\n');

/**
 * First-wave keys no module reads yet. Listed so the gap is visible; the test
 * fails once one of them is used (move it out of this list then).
 */
const NOT_YET_USED = new Set<string>([]);

/** Literal keys passed to t(), chrome.i18n.getMessage() or boot.ts's label(); both arms of `t(a ? 'x' : 'y')`. */
function usedKeys(): { key: string; where: string }[] {
  const out: { key: string; where: string }[] = [];
  for (const { f, text } of files) {
    for (const m of text.matchAll(/\b(?:t|getMessage|label)\(\s*['"`](\w+)['"`](?!\s*\+)/g)) out.push({ key: m[1]!, where: f });
    for (const m of text.matchAll(/\bt\([^()'"`]*\?\s*['"`](\w+)['"`]\s*:\s*['"`](\w+)['"`]/g)) {
      out.push({ key: m[1]!, where: f }, { key: m[2]!, where: f });
    }
    for (const m of text.matchAll(/__MSG_(\w+)__/g)) out.push({ key: m[1]!, where: f });
  }
  for (const m of manifest.matchAll(/__MSG_(\w+)__/g)) out.push({ key: m[1]!, where: 'the manifest' });
  return out;
}

describe('i18n keys in use', () => {
  it('finds the call sites it scans for', () => {
    expect(usedKeys().length).toBeGreaterThan(40);
  });

  it('every literal key used in src/ and the manifest exists in messages.json', () => {
    const missing = usedKeys().filter((u) => !have.has(u.key.toLowerCase()));
    expect(missing).toEqual([]);
  });

  it('every catalog key is referenced somewhere (no junk), apart from the listed first-wave gaps', () => {
    const all = files.map((x) => x.text).join('\n') + manifest;
    const unused = Object.keys(catalog).filter(
      (k) => !NOT_YET_USED.has(k) && !new RegExp(`['"\`]${k}['"\`]|__MSG_${k}__`).test(all),
    );
    expect(unused).toEqual([]);
    for (const k of NOT_YET_USED) {
      expect(catalog[k], `${k} is listed but gone from the catalog`).toBeDefined();
      expect(new RegExp(`['"\`]${k}['"\`]`).test(all), `${k} is used now; drop it from NOT_YET_USED`).toBe(false);
    }
  });
});
