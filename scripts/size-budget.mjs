// Gzip size budgets (BUDGETS in build-config.mjs). Exits 1 on any miss or missing file.
//   node scripts/size-budget.mjs [--target=store|dev|e2e|e2e-power] [--dir=<path>]   (default store)
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { BUDGETS } from './build-config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const opt = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const target = opt('target') ?? 'store';
const dist = opt('dir') ?? join(root, 'dist', target);

const KB = 1024;

if (!existsSync(dist)) {
  console.error(`${dist} does not exist; build it first: node scripts/build.mjs --target=${target}`);
  process.exit(1);
}

const kb = (n) => (n / KB).toFixed(1).padStart(7) + ' KB';
let failed = 0;
console.log(`size budget for ${dist} (gzip -9)\n`);
console.log('budget'.padEnd(20) + 'raw'.padStart(10) + 'gzip'.padStart(10) + 'limit'.padStart(10) + '  result');
for (const [label, files, limit] of BUDGETS) {
  const missing = files.filter((f) => !existsSync(join(dist, f)));
  if (missing.length) {
    failed++;
    console.log(label.padEnd(20) + ' '.repeat(30) + `  MISSING ${missing.join(', ')}`);
    continue;
  }
  let raw = 0;
  let gz = 0;
  for (const f of files) {
    const buf = await readFile(join(dist, f));
    raw += buf.length;
    gz += gzipSync(buf, { level: 9 }).length;
  }
  const ok = gz <= limit;
  if (!ok) failed++;
  console.log(label.padEnd(20) + kb(raw) + kb(gz) + kb(limit) + `  ${ok ? 'ok' : `OVER by ${kb(gz - limit).trim()}`}`);
}
console.log(failed ? `\n${failed} budget(s) failed.` : '\nall budgets met.');
process.exit(failed ? 1 : 0);
