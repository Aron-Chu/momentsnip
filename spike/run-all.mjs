// Runs every input type against the logging server and verifies outputs with ffprobe.
// Usage: node run-all.mjs [caseName ...]   env: START=60 END=75 POLICY=expand|shrink
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer, LOG } from './server.mjs';
import { clipSection } from './clip.mjs';

const PORT = 8787, BASE = `http://127.0.0.1:${PORT}`;
const DIR = import.meta.dirname;
const OUT = path.join(DIR, 'out'); fs.mkdirSync(OUT, { recursive: true });
const START = Number(process.env.START ?? 60), END = Number(process.env.END ?? 75);
const POLICY = process.env.POLICY ?? 'expand';
const only = process.argv.slice(2);

const cases = [
  { name: 'mp4-moov-end', url: '/moov-end.mp4', total: ['moov-end.mp4'] },
  { name: 'mp4-faststart', url: '/faststart.mp4', total: ['faststart.mp4'] },
  { name: 'hls-ts', url: '/hls-ts/index.m3u8', total: ['hls-ts'] },
  { name: 'hls-fmp4', url: '/hls-fmp4/index.m3u8', total: ['hls-fmp4'] },
  { name: 'hls-master-highest', url: '/hls-master/master.m3u8', total: ['hls-master/v360'] },
  { name: 'hls-master-240p', url: '/hls-master/master.m3u8', opts: { maxHeight: 240 }, total: ['hls-master/v240'] },
  { name: 'hls-aes128', url: '/hls-aes/index.m3u8', total: ['hls-aes'] },
  { name: 'hls-altaudio', url: '/hls-altaudio/master.m3u8', total: ['hls-altaudio'] },
];

const sizeOf = (p) => {
  const f = path.join(DIR, 'media', p); const s = fs.statSync(f);
  return s.isDirectory() ? fs.readdirSync(f).reduce((a, n) => a + sizeOf(path.join(p, n)), 0) : s.size;
};
const ff = (args) => execFileSync('ffprobe', ['-v', 'error', ...args]).toString();
const probe = (file) => JSON.parse(ff(['-show_entries', 'format=duration,start_time:stream=index,codec_type,codec_name,start_time,duration,nb_frames,width,height', '-of', 'json', file]));
const packets = (file, sel) => ff(['-select_streams', sel, '-show_entries', 'packet=pts_time,dts_time,flags', '-of', 'csv=p=0', file]).trim().split(/\r?\n/);
const editList = (file) => {
  // Print elst entries (presentation offset) using a tiny box walker.
  const d = fs.readFileSync(file); const res = [];
  const walk = (s, e, depth) => {
    for (let i = s; i + 8 <= e;) {
      const size = d.readUInt32BE(i); const type = d.toString('latin1', i + 4, i + 8);
      if (size < 8) break;
      if (['moov', 'trak', 'edts', 'mdia', 'minf', 'stbl'].includes(type)) walk(i + 8, i + size, depth + 1);
      if (type === 'elst') {
        const v = d[i + 8]; const n = d.readUInt32BE(i + 12); const ents = [];
        for (let k = 0, p = i + 16; k < n; k++) {
          if (v === 1) { ents.push({ segDur: Number(d.readBigUInt64BE(p)), mediaTime: Number(d.readBigInt64BE(p + 8)) }); p += 20; }
          else { ents.push({ segDur: d.readUInt32BE(p), mediaTime: d.readInt32BE(p + 4) }); p += 12; }
        }
        res.push(ents);
      }
      if (type === 'mdhd') { const v = d[i + 8]; res.push({ mdhdTimescale: d.readUInt32BE(i + (v === 1 ? 28 : 20)) }); }
      i += size;
    }
  };
  walk(0, d.length, 0); return res;
};

const unknown = only.filter((n) => !cases.some((c) => c.name === n));
if (unknown.length) { console.error(`unknown case: ${unknown.join(', ')} (known: ${cases.map((c) => c.name).join(', ')})`); process.exit(2); }
const server = await startServer(PORT);
const results = [];
for (const c of cases) {
  if (only.length && !only.includes(c.name)) continue;
  fs.writeFileSync(LOG, '');
  const t0 = performance.now();
  const r = { case: c.name, policy: POLICY, range: [START, END] };
  try {
    let lastP = 0, progressCalls = 0;
    const { buffer, info } = await clipSection(BASE + c.url, START, END, {
      ...c.opts, boundaryPolicy: POLICY, onProgress: (p) => { lastP = p; progressCalls++; },
    });
    r.ms = Math.round(performance.now() - t0);
    r.info = info; r.progressCalls = progressCalls; r.lastProgress = lastP;
    const outFile = path.join(OUT, `${c.name}-${POLICY}.mp4`);
    fs.writeFileSync(outFile, new Uint8Array(buffer));
    r.outFile = path.relative(DIR, outFile); r.outBytes = buffer.byteLength;
    const p = probe(outFile);
    r.format = p.format; r.streams = p.streams;
    const vp = packets(outFile, 'v:0'); const ap = packets(outFile, 'a:0');
    r.video = { packets: vp.length, first: vp.slice(0, 2), last: vp.slice(-1), keyframes: vp.filter((l) => l.includes('K')).map((l) => l.split(',')[0]) };
    r.audio = { packets: ap.length, first: ap.slice(0, 1), last: ap.slice(-1) };
    r.edts = editList(outFile);
    r.ok = true;
  } catch (e) { r.ok = false; r.error = String(e?.stack || e).split('\n').slice(0, 5).join(' | '); }
  await new Promise((r) => setTimeout(r, 1500)); // let aborted responses close and log
  const reqs = fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  r.requests = reqs.map((q) => `${q.method} ${q.path} ${q.range ?? '-'} -> ${q.status} ${q.bytes}`);
  r.requestCount = reqs.length;
  r.bytesFetched = reqs.reduce((a, q) => a + q.bytes, 0);
  try {
    r.totalBytes = c.total.reduce((a, p) => a + sizeOf(p), 0);
    r.pct = +(100 * r.bytesFetched / r.totalBytes).toFixed(1);
  } catch (e) { r.ok = false; r.error ??= `fixture size: ${e.message}`; }
  results.push(r);
  console.log(JSON.stringify(r, null, 1));
}
fs.writeFileSync(path.join(OUT, `results-${POLICY}-${START}-${END}.json`), JSON.stringify(results, null, 1));
if (results.some((r) => !r.ok)) process.exitCode = 1;
server.close();
