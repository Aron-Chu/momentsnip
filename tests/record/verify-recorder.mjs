// Real-browser check of src/record/recorder.ts (not part of the unit run).
//   node tests/record/verify-recorder.mjs
// Bundles the recorder with esbuild, serves this folder twice (with and without
// CORS), records 20.0 -> 25.0 s of tests/fixtures/media/faststart.mp4 in Playwright
// Chromium, and checks the files with ffprobe/ffmpeg. Exits 1 on any failure.
// It also prints the recording's video bitrate next to the source's and pickBitrate's
// target, and PSNR and VMAF against the same section of the source.
// Set PC_FRAME_DIR to a folder to keep one frame of each (recording and source) as PNG.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { ensureFixtures } from '../fixtures/gen-media.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = path.join(import.meta.dirname, 'out');
// Generated (and kept current) by the fixture script, served from this folder.
await ensureFixtures();
const MEDIA = '/tests/fixtures/media/faststart.mp4';
const RANGE = { start: 20, end: 25 };
const TYPES = { '.mp4': 'video/mp4', '.html': 'text/html', '.js': 'text/javascript' };

/** Static server with HTTP Range support (same idea as spike/server.mjs). */
function serve(cors) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const file = path.join(ROOT, decodeURIComponent(url.pathname));
    if (cors) res.setHeader('Access-Control-Allow-Origin', '*');
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    const size = fs.statSync(file).size;
    let start = 0, end = size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m) {
      if (m[1] === '') start = Math.max(0, size - Number(m[2]));
      else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
      if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
      status = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.writeHead(status, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
    if (req.method === 'HEAD') { res.end(); return; }
    const rs = fs.createReadStream(file, { start, end });
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return (r.stdout || '') + (r.stderr || '');
}

function probe(file) {
  const streams = run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:format=format_name,duration', '-of', 'json', file]);
  const info = JSON.parse(streams);
  // WebM from MediaRecorder has no duration header: decode everything and read the clock.
  const decode = run('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
  const times = [...decode.matchAll(/time=(\d+):(\d+):([\d.]+)/g)];
  const last = times.at(-1);
  const decoded = last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : NaN;
  const frames = [...decode.matchAll(/frame=\s*(\d+)/g)].at(-1)?.[1];
  const mean = Number(/mean_volume: ([-\d.]+) dB/.exec(decode)?.[1] ?? NaN);
  const max = Number(/max_volume: ([-\d.]+) dB/.exec(decode)?.[1] ?? NaN);
  // MediaRecorder writes variable frame rate. Decode on the file's own time base:
  // ffmpeg's default ~30 fps output time base rounds close frames together and
  // prints "non monotonically increasing dts" for a file that is fine.
  const errors = run('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-enc_time_base:v', 'demux', '-f', 'null', '-']).trim();
  const dtsOk = ['v', 'a'].every((sel) => {
    const dts = run('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', 'packet=dts', '-of', 'csv=p=0', file])
      .split(String.fromCharCode(10)).map((l) => l.trim()).filter(Boolean).map(Number);
    return dts.length > 0 && dts.every((d, i) => i === 0 || d > dts[i - 1]);
  });
  return {
    format: info.format?.format_name,
    headerDuration: info.format?.duration ?? 'N/A',
    decodedDuration: decoded,
    streams: (info.streams || []).map((s) => `${s.codec_type}:${s.codec_name}`),
    frames: Number(frames),
    meanVolume: mean,
    maxVolume: max,
    decodeErrors: errors,
    dtsIncreasing: dtsOk,
  };
}

/** Video bitrate in bit/s from the packet sizes (fragmented MP4 has no bit_rate field). */
function videoBitrate(file, seconds) {
  const sizes = run('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=size', '-of', 'csv=p=0', file])
    .split(String.fromCharCode(10)).map((l) => Number(l.trim())).filter((n) => n > 0);
  return Math.round((sizes.reduce((a, b) => a + b, 0) * 8) / seconds);
}

/**
 * PSNR and VMAF of the recording against the source section, both resampled to 30 fps from their first frame.
 * The recording starts a frame or two off the source and headless Chromium drops frames, so the scores are
 * low in absolute terms: compare runs with each other, not with a fixed bar.
 */
function quality(file, source, range) {
  const graph = (metric) =>
    `[0:v]fps=30,setpts=PTS-STARTPTS[a];[1:v]fps=30,setpts=PTS-STARTPTS[b];[a][b]${metric}`;
  const args = (metric) => ['-hide_banner', '-i', file, '-ss', String(range.start), '-t', String(range.end - range.start), '-i', source,
    '-lavfi', graph(metric), '-f', 'null', '-'];
  const psnr = Number(/PSNR .*average:([\d.]+|inf)/.exec(run('ffmpeg', args('psnr')))?.[1] ?? NaN);
  const vmaf = Number(/VMAF score: ([\d.]+)/.exec(run('ffmpeg', args('libvmaf')))?.[1] ?? NaN);
  return { psnr, vmaf };
}

const failures = [];
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`); if (!ok) failures.push(label); };

const bundle = path.join(os.tmpdir(), `pc-recorder-${process.pid}.js`);
await build({
  entryPoints: [path.join(ROOT, 'src/record/recorder.ts')],
  bundle: true,
  format: 'iife',
  globalName: '__pcRecorder',
  platform: 'browser',
  target: 'chrome120',
  outfile: bundle,
  logLevel: 'error',
  define: { __PC_TARGET__: '"dev"', __PC_BLOCKED_HOSTS__: '[]', __PC_E2E__: 'false' },
});

const corsServer = await serve(true);
const plainServer = await serve(false);
const page1 = `http://127.0.0.1:${corsServer.address().port}`;
const plain = `http://127.0.0.1:${plainServer.address().port}`;
let browser;
try {
  const args = ['--autoplay-policy=no-user-gesture-required'];
  try {
    browser = await chromium.launch({ channel: 'chromium', headless: true, args });
  } catch {
    browser = await chromium.launch({ headless: true, args });
  }
  console.log(`Chromium ${browser.version()}`);
  fs.mkdirSync(OUT, { recursive: true });

  async function openPage(src) {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.log('pageerror', e.message));
    await page.goto(`${page1}/tests/record/page.html?src=${encodeURIComponent(src)}`);
    await page.addScriptTag({ path: bundle });
    await page.waitForFunction(() => document.getElementById('v').readyState >= 1, null, { timeout: 15000 });
    return page;
  }

  /** Set a player state, record, and return the result plus the state afterwards. */
  async function recordIn(page, before, mimeTypes) {
    return page.evaluate(async ({ before, range, mimeTypes }) => {
      const v = document.getElementById('v');
      v.currentTime = before.time;
      await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
      Object.assign(v, { playbackRate: before.rate, volume: before.volume, muted: before.muted, loop: before.loop });
      if (!before.paused) await v.play();
      const state = () => ({ time: v.currentTime, paused: v.paused, rate: v.playbackRate, volume: v.volume, muted: v.muted, loop: v.loop });
      const progress = [];
      const t0 = performance.now();
      try {
        const rec = window.__pcRecorder.createRecorder(mimeTypes ? { mimeTypes } : {});
        const res = await rec.record(v, range, { onProgress: (f) => progress.push(f) });
        const after = state();
        const buf = new Uint8Array(await res.blob.arrayBuffer());
        let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        const target = window.__pcRecorder.pickBitrate(v.videoWidth, v.videoHeight).videoBitsPerSecond;
        return { ok: true, mime: res.mime, duration: res.duration, size: buf.length, b64: btoa(s), after, progress, wallMs: performance.now() - t0, target };
      } catch (e) {
        return { ok: false, name: e.name, code: e.code, message: e.message, after: state(), progress };
      }
    }, { before, range: RANGE, mimeTypes });
  }

  const supported = await (await openPage(MEDIA)).evaluate(() =>
    ['video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].map((m) => `${m}=${MediaRecorder.isTypeSupported(m)}`));
  console.log('isTypeSupported:', supported.join(' '));

  const runs = [
    // Paused, muted, odd rate/volume/loop: proves restore and that muted audio still records.
    { name: 'default', before: { time: 7, paused: true, rate: 1.5, volume: 0.3, muted: true, loop: true } },
    // Playing at volume 0: forced WebM so the fallback is proven too.
    { name: 'webm', before: { time: 40, paused: false, rate: 1, volume: 0, muted: false, loop: false }, mimeTypes: ['video/webm;codecs=vp9,opus'] },
  ];
  for (const r of runs) {
    const page = await openPage(MEDIA);
    const res = await recordIn(page, r.before, r.mimeTypes);
    console.log(`\n[${r.name}]`);
    if (!res.ok) { check(false, `${r.name}: recorded (${res.code}: ${res.message})`); await page.close(); continue; }
    const file = path.join(OUT, `${r.name}.${res.mime.startsWith('video/mp4') ? 'mp4' : 'webm'}`);
    fs.writeFileSync(file, Buffer.from(res.b64, 'base64'));
    const p = probe(file);
    console.log(`mime=${res.mime} bytes=${res.size} reported=${res.duration.toFixed(3)}s wall=${(res.wallMs / 1000).toFixed(2)}s progressCalls=${res.progress.length} lastProgress=${res.progress.at(-1)}`);
    console.log('probe', JSON.stringify(p));
    console.log('after', JSON.stringify(res.after));
    check(Math.abs(p.decodedDuration - 5) <= 0.5, `${r.name}: duration ${p.decodedDuration}s within 5 +/- 0.5`);
    check(p.streams.some((s) => s.startsWith('video:')) && p.streams.some((s) => s.startsWith('audio:')), `${r.name}: video and audio streams (${p.streams})`);
    check(p.meanVolume > -50, `${r.name}: audio not silent (mean ${p.meanVolume} dB, max ${p.maxVolume} dB)`);
    check(p.decodeErrors === '', `${r.name}: decodes without errors`);
    check(p.dtsIncreasing, `${r.name}: packet timestamps strictly increase in both streams`);
    const source = path.join(ROOT, MEDIA);
    const recBps = videoBitrate(file, p.decodedDuration);
    const srcBps = videoBitrate(source, Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', source]).trim()));
    const q = quality(file, source, RANGE);
    console.log(`bitrate video: recording ${(recBps / 1e6).toFixed(2)} Mbit/s, target ${(res.target / 1e6).toFixed(2)} Mbit/s (${res.size.toLocaleString('en')} B for 5 s), source ${(srcBps / 1e6).toFixed(2)} Mbit/s`);
    console.log(`quality vs source: PSNR ${q.psnr} dB, VMAF ${q.vmaf}`);
    // Encoders undershoot on simple footage (Chromium 151 H.264 wrote 0.37 Mbit/s for a 1 Mbit/s target, and
    // 0.90 for its own 2.5 Mbit/s default), so only the upper side is checked: the target is a ceiling.
    check(recBps < res.target * 1.5, `${r.name}: video bitrate stays under 1.5x the target`);
    if (process.env.PC_FRAME_DIR) {
      fs.mkdirSync(process.env.PC_FRAME_DIR, { recursive: true });
      run('ffmpeg', ['-y', '-v', 'error', '-ss', '2.5', '-i', file, '-frames:v', '1', path.join(process.env.PC_FRAME_DIR, `${r.name}-recording.png`)]);
      run('ffmpeg', ['-y', '-v', 'error', '-ss', String(RANGE.start + 2.5), '-i', source, '-frames:v', '1', path.join(process.env.PC_FRAME_DIR, `${r.name}-source.png`)]);
    }
    const a = res.after, b = r.before;
    const timeOk = b.paused ? Math.abs(a.time - b.time) < 0.01 : a.time >= b.time - 0.01 && a.time < b.time + 1;
    check(timeOk && a.paused === b.paused && a.rate === b.rate && a.volume === b.volume && a.muted === b.muted && a.loop === b.loop,
      `${r.name}: player state restored`);
    await page.close();
  }

  // Cross-origin media without CORS and without crossorigin on the <video>.
  console.log('\n[cross-origin, no CORS]');
  const xo = await openPage(`${plain}${MEDIA}`);
  const raw = await xo.evaluate(async () => {
    const v = document.getElementById('v');
    v.currentTime = 20;
    await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
    const playable = await v.play().then(() => true, (e) => e.name);
    v.pause();
    try { const s = v.captureStream(); return { playable, capture: `ok, ${s.getTracks().length} tracks` }; } catch (e) { return { playable, capture: `${e.name}: ${e.message}` }; }
  });
  console.log('raw', JSON.stringify(raw));
  const xres = await recordIn(xo, { time: 7, paused: true, rate: 1.25, volume: 0.5, muted: false, loop: false });
  console.log('recorder', JSON.stringify({ ok: xres.ok, code: xres.code, message: xres.message, after: xres.after }));
  check(!xres.ok && xres.code === 'cors', 'cross-origin: ClipError(cors)');
  check(xres.after.time === 7 && xres.after.paused && xres.after.rate === 1.25 && xres.after.volume === 0.5, 'cross-origin: player state restored');
} finally {
  await browser?.close();
  corsServer.close();
  plainServer.close();
  fs.rmSync(bundle, { force: true });
  fs.rmSync(OUT, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
