import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The production build's own define, so a wrong value in the store build fails here too.
const { defineFor } = (await import(new URL('../../scripts/build-config.mjs', import.meta.url).href)) as {
  defineFor(target: string): Record<string, string>;
};

const root = fileURLToPath(new URL('../../', import.meta.url));

async function bundle(entry: string, e2e: boolean, format: 'esm' | 'iife'): Promise<string> {
  const r = await build({
    entryPoints: [root + entry],
    bundle: true,
    minify: true,
    write: false,
    format,
    target: 'chrome120',
    logLevel: 'silent',
    define: defineFor(e2e ? 'e2e' : 'store'),
  });
  return r.outputFiles[0]!.text;
}

// The Playwright hooks (worker __pc global, open shadow roots) must exist only in e2e builds.
describe('e2e escape hatch', () => {
  it('the worker exposes __pc only in e2e builds', async () => {
    expect(await bundle('src/background/sw.ts', false, 'esm')).not.toMatch(/__pc\s*=/);
    expect(await bundle('src/background/sw.ts', true, 'esm')).toMatch(/__pc\s*=/);
  }, 30_000);

  it('the picker and boot hosts are closed except in e2e builds', async () => {
    for (const entry of ['src/content/picker.ts', 'src/content/boot.ts']) {
      const store = await bundle(entry, false, 'iife');
      expect(store).toContain('attachShadow({mode:"closed"})');
      expect(store).not.toMatch(/attachShadow\(\{mode:(?!"closed")/);
      expect(await bundle(entry, true, 'iife')).toContain('attachShadow({mode:"open"})');
    }
  }, 30_000);
});
