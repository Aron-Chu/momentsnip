// Extra probes: WebCodecs absence, live detection, streaming output (StreamTarget + fMP4), abort,
// fetchFn/requestInit propagation, byte progress, variant listing, no-Range server, DRM tag detection.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { Input, UrlSource, HLS_FORMATS, ALL_FORMATS, MP4, QTFF, ConversionCanceledError, InputDisposedError } from 'mediabunny';
import { startServer } from './server.mjs';
import { clipSection } from './clip.mjs';

const DIR = import.meta.dirname, BASE = 'http://127.0.0.1:8787', LOG = path.join(DIR, 'requests.log');
const OUT = path.join(DIR, 'out'); fs.mkdirSync(OUT, { recursive: true });
const readLog = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = await startServer(8787);
const report = {};

// 1. WebCodecs is absent in Node; everything above ran without it.
report.webcodecs = { VideoDecoder: typeof globalThis.VideoDecoder, VideoEncoder: typeof globalThis.VideoEncoder, AudioDecoder: typeof globalThis.AudioDecoder };

// 2. Variant listing on a master playlist (no media download needed beyond playlists + probing).
{
  fs.writeFileSync(LOG, '');
  const input = new Input({ source: new UrlSource(BASE + '/hls-master/master.m3u8'), formats: HLS_FORMATS });
  const vids = await input.getVideoTracks();
  report.variants = [];
  for (const t of vids) {
    report.variants.push({ id: t.id, h: await t.getDisplayHeight(), w: await t.getDisplayWidth(), bitrate: await t.getBitrate(), codec: await t.getCodecParameterString(), live: await t.isLive(), durMeta: await t.getDurationFromMetadata() });
  }
  report.variantDurationFromMetadata = await input.getDurationFromMetadata();
  input.dispose();
  await sleep(300);
  report.variantRequests = readLog().map((q) => `${q.path} ${q.bytes}`);
}

// 3. Live detection: playlist without #EXT-X-ENDLIST.
{
  fs.writeFileSync(LOG, '');
  const input = new Input({ source: new UrlSource(BASE + '/hls-live/index.m3u8'), formats: HLS_FORMATS });
  const v = await input.getPrimaryVideoTrack();
  report.live = { isLive: await v.isLive(), refresh: await v.getLiveRefreshInterval(), durNow: await input.getDurationFromMetadata(undefined, { skipLiveWait: true }) };
  input.dispose();
  // Clip from the "live" playlist with an explicit end (required for live).
  try {
    const t0 = performance.now();
    const res = await Promise.race([clipSection(BASE + '/hls-live/index.m3u8', 60, 75), sleep(20000).then(() => 'TIMEOUT')]);
    report.live.clip = res === 'TIMEOUT' ? 'TIMEOUT 20s' : { ms: Math.round(performance.now() - t0), bytes: res.buffer.byteLength, info: res.info };
    if (res !== 'TIMEOUT') fs.writeFileSync(path.join(OUT, 'live.mp4'), new Uint8Array(res.buffer));
  } catch (e) { report.live.clip = 'ERR ' + e.message; }
  await sleep(300);
  report.live.requests = readLog().length;
}

// 4. Streaming output: StreamTarget -> file chunks, fragmented MP4. Records chunk count and max chunk size.
{
  const file = path.join(OUT, 'stream-fmp4.mp4');
  const fd = fs.openSync(file, 'w');
  let chunks = 0, maxChunk = 0, monotonic = true, lastEnd = 0;
  const writable = new WritableStream({
    write(c) { chunks++; maxChunk = Math.max(maxChunk, c.data.byteLength); if (c.position !== lastEnd) monotonic = false; lastEnd = c.position + c.data.byteLength; fs.writeSync(fd, c.data, 0, c.data.byteLength, c.position); },
  });
  const res = await clipSection(BASE + '/hls-ts/index.m3u8', 61.3, 75.5, { writable });
  fs.closeSync(fd);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,start_time:stream=codec_type,start_time,duration', '-of', 'json', file]).toString());
  report.streamTarget = { chunks, maxChunk, monotonic, size: fs.statSync(file).size, probe, info: res.info };
}

// 4b. Streaming output with fastStart:false (moov at end) -> non-monotonic writes?
{
  const file = path.join(OUT, 'stream-moovend.mp4');
  const fd = fs.openSync(file, 'w');
  let chunks = 0, monotonic = true, lastEnd = 0;
  const writable = new WritableStream({ write(c) { chunks++; if (c.position !== lastEnd) monotonic = false; lastEnd = Math.max(lastEnd, c.position + c.data.byteLength); fs.writeSync(fd, c.data, 0, c.data.byteLength, c.position); } });
  await clipSection(BASE + '/hls-ts/index.m3u8', 61.3, 75.5, { writable, fastStart: false });
  fs.closeSync(fd);
  const d = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file]).toString());
  report.streamTargetMoovEnd = { chunks, monotonic, duration: d.format.duration };
}

// 5. Abort mid-way.
{
  fs.writeFileSync(LOG, '');
  const ac = new AbortController();
  const t0 = performance.now();
  const p = clipSection(BASE + '/moov-end.mp4', 0, 110, { signal: ac.signal, onProgress: (x) => { if (x > 0.2 && !ac.signal.aborted) ac.abort(); } });
  try { await p; report.abort = { status: 'completed (not aborted)' }; } catch (e) {
    report.abort = { error: e.constructor.name, isCanceled: e instanceof ConversionCanceledError, isDisposed: e instanceof InputDisposedError, ms: Math.round(performance.now() - t0) };
  }
  await sleep(1000);
  const reqs = readLog();
  report.abort.bytesFetched = reqs.reduce((a, q) => a + q.bytes, 0);
}

// 6. fetchFn + requestInit propagate to child requests (segments, key).
{
  const seen = [];
  const fetchFn = (req, init) => { seen.push({ url: String(req.url ?? req).replace(BASE, ''), hdr: new Headers(init?.headers).get('x-probe'), cred: init?.credentials ?? null, range: new Headers(init?.headers).get('range') }); return fetch(req, init); };
  await clipSection(BASE + '/hls-aes/index.m3u8', 61.3, 64, { fetchFn, requestInit: { headers: { 'x-probe': 'yes' }, credentials: 'include' } });
  report.fetchFn = { calls: seen.length, allHaveHeader: seen.every((s) => s.hdr === 'yes'), allCred: seen.every((s) => s.cred === 'include'), sample: seen.slice(0, 4) };
}

// 7. Byte-level progress via Source 'read' events and Input 'source' events.
{
  const input = new Input({ source: new UrlSource(BASE + '/hls-ts/index.m3u8'), formats: HLS_FORMATS });
  const loaded = [];
  input.on('source', ({ source, request, isRoot }) => { loaded.push(isRoot ? 'ROOT' : request?.path?.split('/').pop()); });
  const v = await input.getPrimaryVideoTrack();
  await v.getFirstTimestamp();
  input.dispose();
  report.sourceEvents = loaded;
}

// 8. No-Range server: UrlSource falls back to sequential streaming.
{
  const nr = http.createServer((req, res) => {
    const f = path.join(DIR, 'media', 'moov-end.mp4'); const size = fs.statSync(f).size;
    let sent = 0; res.writeHead(200, { 'Content-Length': size, 'Content-Type': 'video/mp4' });
    const rs = fs.createReadStream(f); rs.on('data', (c) => { sent += c.length; }); res.on('close', () => { rs.destroy(); nrLog.push({ range: req.headers.range ?? null, sent }); }); rs.pipe(res);
  });
  const nrLog = [];
  await new Promise((r) => nr.listen(8788, '127.0.0.1', r));
  const fsNoRange = path.join(DIR, 'media', 'faststart.mp4');
  try {
    const t0 = performance.now();
    const res = await clipSection('http://127.0.0.1:8788/moov-end.mp4', 61.3, 75.5);
    await sleep(500);
    report.noRange = { ok: true, ms: Math.round(performance.now() - t0), outBytes: res.buffer.byteLength, requests: nrLog };
  } catch (e) { await sleep(300); report.noRange = { ok: false, error: e.message, requests: nrLog }; }
  nr.close();
}

console.log(JSON.stringify(report, null, 1));
fs.writeFileSync(path.join(OUT, 'extra-results.json'), JSON.stringify(report, null, 1));
server.close();
process.exit(0);
