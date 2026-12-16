// One Momentsnip engine run in its own process (so memory is not shared with the server or other runs).
//   node bench/engine-child.mjs <bundled clip.mjs> <url> <kind> <start> <end> <out file>
// Prints one JSON line: job time, bytes the engine counted, RSS peak over the start (sampled every 50 ms).
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const [bundle, url, kind, start, end, out] = process.argv.slice(2);
const { clipSection } = await import(pathToFileURL(bundle).href);
globalThis.gc?.();
const base = process.memoryUsage().rss;
let peak = base;
const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
const t0 = performance.now();
const result = await clipSection({ url, kind, start: Number(start), end: Number(end) });
await writeFile(out, new Uint8Array(await result.blob.arrayBuffer()));
const ms = performance.now() - t0;
peak = Math.max(peak, process.memoryUsage().rss);
clearInterval(timer);
process.stdout.write(JSON.stringify({ ms, bytesFetched: result.info.bytesFetched, rssPeakDelta: peak - base, maxRss: process.resourceUsage().maxRSS * 1024 - base }) + '\n');
