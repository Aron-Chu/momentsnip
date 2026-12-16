// Momentsnip benchmark. Writes bench/out/<label>.json and prints a table; bench/report.mjs renders docs/BENCHMARKS.md.
//   node bench/run.mjs [--label=baseline] [--runs=5] [--only=A,C,D] [--no-throttle]
// Needs dist/store and dist/e2e (npm run build:store, npm run build:e2e) and dist/e2e-power for the idle check
// (node scripts/build.mjs --target=e2e-power); ffmpeg and ffprobe on PATH. Sections: A+B fetch, C+E browser, D weight.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { OUT, exec, killChildren } from './lib.mjs';
import { runFetch } from './fetch.mjs';
import { runBrowser } from './browser.mjs';
import { runWeight } from './weight.mjs';
import { table } from './report.mjs';

const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? dflt;
const label = arg('label', 'baseline');
const runs = Math.max(5, Number(arg('runs', 5)) || 5);
const only = arg('only', 'A,C,D').split(',');
const log = (s) => console.error(s);

process.on('SIGINT', () => {
  killChildren();
  process.exit(130);
});

const started = new Date();
const metrics = [];
try {
  if (only.includes('D')) metrics.push(...(await runWeight()));
  if (only.includes('A')) {
    log('A+B: section fetch');
    metrics.push(...(await runFetch({ runs, log, throttled: !process.argv.includes('--no-throttle') })));
  }
  if (only.includes('C')) {
    log('C+E: browser');
    metrics.push(...(await runBrowser({ runs, log })));
  }
} finally {
  killChildren();
}

// Only the fetch and browser parts need ffmpeg, so a missing one must not discard finished results.
const ffmpeg = await exec('ffmpeg', ['-version']).then((r) => r.out.split('\n')[0], () => 'ffmpeg not found');
const result = {
  label,
  date: started.toISOString(),
  minutes: Math.round((Date.now() - started) / 6000) / 10,
  runs,
  env: { node: process.version, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model, cores: cpus().length, ramGiB: Math.round(totalmem() / 2 ** 30), ffmpeg },
  metrics,
};
// A partial run (--only) keeps the other sections of an earlier run with the same label.
const PREFIX = { A: /^(A|A2|B)\./, C: /^(C|C2|E)\./, D: /^(D|D2)\./ };
const earlier = await readFile(join(OUT, `${label}.json`), 'utf8').then(JSON.parse, () => null);
if (earlier) {
  const fresh = (m) => only.some((s) => PREFIX[s]?.test(m.group));
  result.metrics = [...earlier.metrics.filter((m) => !fresh(m)), ...metrics];
}
await mkdir(OUT, { recursive: true });
await writeFile(join(OUT, `${label}.json`), JSON.stringify(result, null, 2) + '\n');
console.log(table([{ ...result, metrics }]));
log(`wrote bench/out/${label}.json`);
