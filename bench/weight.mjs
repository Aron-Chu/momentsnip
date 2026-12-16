// D: what ships (dist/store) raw, gzip -9 and brotli 11; the package as a deflate -9 zip; lines of source per folder.
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { brotliCompressSync, constants, deflateRawSync, gzipSync } from 'node:zlib';
import { ROOT, fact } from './lib.mjs';

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out.sort();
}

/** Size of a zip of `files` with every entry deflated at level 9 (local headers + data + central directory). */
function zipSize(files) {
  let size = 22; // end of central directory
  for (const { name, data } of files) {
    const n = Buffer.byteLength(name);
    const packed = deflateRawSync(data, { level: 9 }).length;
    size += 30 + n + Math.min(packed, data.length) + 46 + n;
  }
  return size;
}

export async function runWeight() {
  const G = 'D. Weight';
  const dist = join(ROOT, 'dist', 'store');
  const metrics = [];
  const files = [];
  for (const p of await walk(dist)) {
    const name = relative(dist, p).split(sep).join('/');
    const data = await readFile(p);
    files.push({ name, data });
    if (!/\.(js|html|css)$/.test(name)) continue;
    const row = name;
    const gz = gzipSync(data, { level: 9 }).length;
    const br = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    metrics.push({ ...fact(G, `${row} raw`, 'B', data.length), row, col: 'raw' });
    metrics.push({ ...fact(G, `${row} gzip -9`, 'B', gz), row, col: 'gzip -9' });
    metrics.push({ ...fact(G, `${row} brotli 11`, 'B', br), row, col: 'brotli 11' });
  }
  const raw = files.reduce((n, f) => n + f.data.length, 0);
  metrics.push({ ...fact(G, 'store package raw', 'B', raw, `${files.length} files`), row: 'whole store package', col: 'raw' });
  metrics.push({ ...fact(G, 'store package zip', 'B', zipSize(files), 'deflate -9, computed'), row: 'whole store package', col: 'zip deflate -9' });

  const L = 'D2. Lines of source (src/, non-blank)';
  const src = join(ROOT, 'src');
  const byFolder = new Map();
  for (const p of await walk(src)) {
    const folder = relative(src, p).split(sep)[0];
    const lines = (await readFile(p, 'utf8')).split('\n').filter((l) => l.trim()).length;
    byFolder.set(folder, (byFolder.get(folder) ?? 0) + lines);
  }
  for (const [folder, n] of byFolder) metrics.push({ ...fact(L, `src/${folder} lines`, 'lines', n), row: `src/${folder}`, col: 'lines' });
  const total = [...byFolder.values()].reduce((a, b) => a + b, 0);
  metrics.push({ ...fact(L, 'src total lines', 'lines', total), row: 'src total', col: 'lines' });
  return metrics;
}
