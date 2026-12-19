// Momentsnip build: esbuild bundles + manifest for one target into dist/<target>/.
//   node scripts/build.mjs --target=dev|store|e2e|e2e-power
// dev        default permissions, no blocked hosts, inline source maps, the editor hand-off
// store      default permissions, BLOCKED_HOSTS on, minified, no source maps, no hand-off
// e2e        like store output but localhost host access granted at install (Playwright
//            cannot click the toolbar button, so activeTab can never be granted in tests)
// e2e-power  "Work on all sites" pre-granted: <all_urls>, webRequest, downloads required
import { build, transform } from 'esbuild';
import { minify as minifyBundle } from 'terser';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENTRIES, HANDOFF_MESSAGES, STATIC, STATIC_SKIP, TARGETS, defineFor, dropHandoff, handoffFor } from './build-config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = process.argv.find((a) => a.startsWith('--target='));
const target = arg ? arg.split('=')[1] : 'dev';
if (!TARGETS.includes(target)) {
  console.error(`unknown target "${target}"; use one of ${TARGETS.join(', ')}`);
  process.exit(1);
}
const out = join(root, 'dist', target);

const handoff = handoffFor(target);

/**
 * The shipped catalog keeps what chrome.i18n reads: each message and its placeholder contents.
 * Translator descriptions and examples stay in the source file. A build without the hand-off
 * leaves its messages out.
 */
function leanCatalog(full) {
  const lean = {};
  for (const [key, { message, placeholders }] of Object.entries(full)) {
    if (!handoff && HANDOFF_MESSAGES.includes(key)) continue;
    lean[key] = placeholders
      ? { message, placeholders: Object.fromEntries(Object.entries(placeholders).map(([n, p]) => [n, { content: p.content }])) }
      : { message };
  }
  return lean;
}

const minify = target !== 'dev';
const common = {
  bundle: true,
  minify,
  sourcemap: target === 'dev' ? 'inline' : false,
  target: 'chrome120',
  legalComments: 'none',
  logLevel: 'warning',
  define: defineFor(target),
};

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const missing = ENTRIES.filter(([src]) => !existsSync(join(root, src)));
if (missing.length) {
  console.error('missing entry points:\n  ' + missing.map(([s]) => s).join('\n  '));
  process.exit(1);
}
await Promise.all(
  ENTRIES.map(([src, dest, format]) => build({ ...common, entryPoints: [join(root, src)], outfile: join(out, dest), format })),
);
// Keep the startup bundles small. Use the same pass for store and browser
// tests and preserve Chrome API names, message fields and storage keys.
if (minify) {
  for (const file of ['sw.js', 'content/boot.js', 'content/picker.js']) {
    const path = join(out, file);
    const { code } = await minifyBundle(await readFile(path, 'utf8'), {
      ecma: 2020,
      compress: { passes: 2 },
      mangle: { properties: false },
      format: { comments: false },
    });
    if (!code) throw new Error('Missing minified bundle: ' + file);
    await writeFile(path, code + '\n');
  }
}
for (const [src, dest] of STATIC) {
  const from = join(root, src);
  if (!existsSync(from)) {
    console.error('missing static input: ' + src);
    process.exit(1);
  }
  const skip = new Set(STATIC_SKIP.map((f) => join(root, f)));
  await cp(from, join(out, dest), { recursive: true, filter: (f) => !skip.has(f) });
}
// Drop the hand-off from the popup's page and styles where the build has none, minify the copied CSS
// like the bundles, and ship lean catalogs (for every target, so the e2e builds test the catalog that ships).
for (const f of await readdir(out, { recursive: true })) {
  const file = join(out, f);
  if (!handoff && /\.(css|html)$/.test(f)) await writeFile(file, dropHandoff(await readFile(file, 'utf8')));
  if (minify && f.endsWith('.css')) {
    const { code } = await transform(await readFile(file, 'utf8'), { loader: 'css', minify: true, target: 'chrome120', legalComments: 'none' });
    await writeFile(file, code);
  } else if (/(^|[\\/])_locales[\\/][^\\/]+[\\/]messages\.json$/.test(f)) {
    await writeFile(file, JSON.stringify(leanCatalog(JSON.parse(await readFile(file, 'utf8')))));
  }
}

const manifest = JSON.parse(await readFile(join(root, 'manifest.base.json'), 'utf8'));
if (target === 'e2e') {
  manifest.host_permissions = ['http://127.0.0.1/*', 'http://localhost/*', 'http://*.localhost/*'];
}
if (target === 'e2e-power') {
  manifest.permissions = [...manifest.permissions, ...manifest.optional_permissions];
  manifest.host_permissions = ['<all_urls>'];
  delete manifest.optional_permissions;
  delete manifest.optional_host_permissions;
}
if (target !== 'store') manifest.name = `Momentsnip (${target})`;
await writeFile(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`built dist/${target}`);
