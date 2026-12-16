// Renders docs/BENCHMARKS.md from every bench/out/<label>.json, oldest first. With more than one label each
// cell reads "first -> ... -> last, change of the median". `table()` is also what run.mjs prints.
//   node bench/report.mjs
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OUT, ROOT } from './lib.mjs';

function human(v, unit) {
  if (v === null || v === undefined) return 'n/a';
  if (typeof v !== 'number') return String(v);
  if (unit === 'B') {
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)} MB`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)} kB`;
    return `${v} B`;
  }
  const n = Number.isInteger(v) ? String(v) : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(3).replace(/\.?0+$/, '');
  return unit && unit !== 'frames' ? `${n} ${unit}` : n;
}

/** "median (min–max)"; the spread is left out when every run gave the same value. */
function cell(m) {
  if (!m) return '';
  const mid = human(m.median, m.unit);
  if (m.min === m.max || typeof m.median !== 'number') return mid;
  const u = m.unit === 'B' ? 'B' : '';
  return `${mid} (${human(m.min, u)}–${human(m.max, u)})`;
}

function change(a, b) {
  if (typeof a?.median !== 'number' || typeof b?.median !== 'number' || a.median === 0) return '';
  const pct = ((b.median - a.median) / Math.abs(a.median)) * 100;
  return `, ${pct > 0 ? '+' : ''}${pct.toFixed(0)}%`;
}

/** One markdown table per group: rows by metric.row, columns by metric.col. */
export function table(results) {
  const groups = [...new Set(results.flatMap((r) => r.metrics.map((m) => m.group)))].sort();
  const out = [];
  for (const g of groups) {
    const ms = results.map((r) => r.metrics.filter((m) => m.group === g));
    const rows = [...new Set(ms.flat().map((m) => m.row))];
    const cols = [...new Set(ms.flat().map((m) => m.col))];
    out.push(`### ${g}`, '', `| | ${cols.join(' | ')} |`, `|---|${cols.map(() => '---').join('|')}|`);
    for (const row of rows) {
      const cells = cols.map((col) => {
        const found = ms.map((list) => list.find((m) => m.row === row && m.col === col));
        if (found.length === 1) return cell(found[0]);
        if (found.every((m) => !m)) return '';
        return found.map((m) => cell(m) || '–').join(' → ') + change(found[0], found.at(-1));
      });
      out.push(`| ${row} | ${cells.join(' | ')} |`);
    }
    const notes = new Map();
    for (const m of ms.flat()) if (m.note && !notes.has(m.note)) notes.set(m.note, `${m.row} · ${m.col}`);
    if (notes.size) out.push('', ...[...notes].map(([note, where]) => `- ${where}: ${note}`));
    out.push('');
  }
  return out.join('\n');
}

const METHOD = `## How each number is measured

Every measured number is the median of at least 5 runs; the spread in brackets is min–max over those runs.
A value with no brackets was the same in every run, or is a fixed fact (a size, a line count, the frames of a cut).

**A. Section fetch.** The same 30 s section from the middle of each source (45.5–75.5 s of the 120 s
640x360 fixtures, 285.5–315.5 s of the generated 10 min 720p file), served by \`tests/fixtures/server.mjs\`
on 127.0.0.1. Three ways to get it:
\`momentsnip\` is \`src/engine/clip.ts\` bundled for node with esbuild and run in a fresh node process
(\`bench/engine-child.mjs\`), the way \`tests/engine\` runs it; \`ffmpeg -ss before -i\` is
\`ffmpeg -ss 45.5 -i URL -t 30 -c copy\` (the standard tool's fast seek); \`ffmpeg -ss after -i\` is
\`ffmpeg -i URL -ss 45.5 -t 30 -c copy\`, which reads from the start (the naive baseline).
*wall* is process start to exit for all three (node start-up included for momentsnip); *engine job* is the
clipSection call until the file is written, inside the child. *fetched* and *requests* come from the
fixture server's log (bytes handed to the socket). *output* is the file size.
The cut is checked once per source and tool (it is deterministic): every frame of the output is hashed
(ffmpeg framemd5, which honours the MP4 edit list, so it is what a player shows) and looked up in the
source decoded around the range. *start err* / *end err* are the first and last shown frame against the
first and last wanted frame (at 30 fps, 900 frames wanted); *frames err* is decoded frames - 900;
*duration err* is ffprobe's container duration - 30 s, in frames; a *gap* is a place where the next shown
frame is not the next source frame. *frame-exact* means start and end are both on the wanted frame with no gaps.

**A2. The same at 8 Mbit/s.** The same runs through \`bench/lib.mjs\` throttleProxy, a proxy in front of
the fixture server that paces all connections together at 1,000,000 bytes/s. *fetched* and *requests*
here are what the proxy delivered to the client. The naive ffmpeg run on the 10 min file is not run
(it would read about 145 MB per run); its wall time is computed from its loopback bytes.

**B. Engine memory.** In the engine child, RSS is sampled every 50 ms from just before clipSection until
the file is written; the peak minus the RSS at the start is shown, and the same from the process's
maxRSS. Node's RSS is a proxy for the page's renderer: the engine runs in the page's isolated world
there, with the same Mediabunny code and the same Blob parts.

**C. In the browser.** The real extension (\`dist/e2e\`) in Playwright's headless Chromium, loaded through
\`tests/e2e/helpers/extension.ts\`, on the fixture pages mp4.html and hls.html. A fresh browser per run.
*cold*: from asking the worker to activate (the toolbar path's e2e hook) until the bar shows its ready
state, first time on the page (picker.js injected). *warm*: the same after closing the bar on that page.
*drag*: the end handle is grabbed and the pointer swept to the bar's left edge and back to its right edge
over 2 s (a mouse move every ~8 ms plus the CDP round trip); requestAnimationFrame deltas in the page give
p50, p95 and the count *over 16.7 ms*. Headless Chromium has no vsync, so rAF runs as fast as the page
produces frames (about 4 ms here): a delta over 16.7 ms is a frame that would have missed 60 Hz. *JS heap* is CDP Runtime.getHeapUsage
usedSize after two HeapProfiler.collectGarbage calls; it covers the page's isolate, which includes the
content scripts' isolated world. *DOM nodes* and *JS event listeners* are CDP Memory.getDOMCounters for the
renderer, after the same GC. *before bar*: page loaded, video ready; *bar open*: 0.5 s after ready, before
the drag; *after close*: 1 s after Close, after the drag.

**C2. Idle cost of boot.js.** \`dist/e2e-power\` (all-sites on, boot.js registered on install) against the same
Chromium with no extension, on mp4.html playing a looping muted video. CDP Performance.getMetrics
TaskDuration (main-thread task time) is read 2 s after play and again 10 s later; the delta is shown.
*boot.js isolated world seen* counts runs where CDP reported Momentsnip's isolated world in that page.

**D. Weight.** Every .js, .html and .css in \`dist/store\`, raw, gzip -9 and brotli quality 11 (node zlib).
The whole store package raw, and as a zip with every entry deflated at level 9 (computed: deflate-raw
size plus zip headers). Lines of source: non-blank lines of every file under \`src/\`, by folder.

**E. Recorded clip.** The recording path on blob-only.html (fMP4 640x360 through MediaSource, so there is
nothing to copy): 10 s set with the keyboard from 20 s, Save, the downloaded file probed with ffprobe.
The source bitrate is the bytes of every packet (video + audio) of faststart.mp4 (the same stream) with a
timestamp in the same range. One browser, a fresh page per run.
`;

async function main() {
  const files = (await readdir(OUT).catch(() => [])).filter((f) => f.endsWith('.json'));
  const results = (await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(OUT, f), 'utf8'))))).sort((a, b) => a.date.localeCompare(b.date));
  if (!results.length) throw new Error('no bench/out/*.json: run node bench/run.mjs first');
  const shown = results;
  const env = shown.map((r) => `- **${r.label}** (${r.date.slice(0, 16).replace('T', ' ')} UTC, ${r.minutes} min, ${r.runs} runs each): node ${r.env.node}, ${r.env.platform}, ${r.env.cpu?.trim()} (${r.env.cores} threads), ${r.env.ramGiB} GiB, ${r.env.ffmpeg.split(' Copyright')[0]}`);
  // bench/notes.json: hand-written notes per label (a harness fix between two labels, for example).
  const notes = JSON.parse(await readFile(join(OUT, '..', 'notes.json'), 'utf8').catch(() => '{}'));
  for (let i = shown.length - 1; i >= 0; i--) env.splice(i + 1, 0, ...(notes[shown[i].label] ?? []).map((n) => `  - ${n}`));
  const md = [
    '# Momentsnip benchmarks',
    '',
    `Generated by \`node bench/report.mjs\` from \`bench/out/\`. ${shown.length > 1 ? `Each cell reads **${shown.map((r) => r.label).join(' → ')}**, with the change of the median from first to last.` : `Label: **${shown[0].label}**.`}`,
    '',
    'Rerun:',
    '',
    '```sh',
    'npm run build:store && npm run build:e2e && node scripts/build.mjs --target=e2e-power',
    'npm run bench -- --label=after     # about 20 minutes; --only=A,C,D picks parts (for example --only=C); needs Node 22.18 or later',
    'node bench/report.mjs',
    '```',
    '',
    ...env,
    '',
    table(shown),
    METHOD,
  ].join('\n');
  await writeFile(join(ROOT, 'docs', 'BENCHMARKS.md'), md);
  console.log(`wrote docs/BENCHMARKS.md (${shown.map((r) => r.label).join(' -> ')})`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
