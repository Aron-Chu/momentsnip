// A + B: fetching a 30 s section. Momentsnip's engine against ffmpeg stream copy, same fixture server, same files.
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { startFixtureServer } from '../tests/fixtures/server.mjs';
import { ensureFixtures } from '../tests/fixtures/gen-media.mjs';
import { ROOT, SCRATCH, exec, fact, frameCheck, metric, throttleProxy } from './lib.mjs';

const MEDIA = join(ROOT, 'tests', 'fixtures', 'media');
const LARGE = join(SCRATCH, 'large.mp4');
const THROTTLE = 1_000_000; // bytes/s = 8 Mbit/s
const LENGTH = 30;
const FPS = 30;

/** Every 120 s fixture is a stream copy of source.mkv (30 fps, keyframe every 2 s); the large file is its own reference. */
const SOURCES = [
  { id: 'mp4 index first', path: '/media/faststart.mp4', kind: 'mp4', ref: join(MEDIA, 'source.mkv'), start: 45.5 },
  { id: 'mp4 index last', path: '/media/moov-end.mp4', kind: 'mp4', ref: join(MEDIA, 'source.mkv'), start: 45.5 },
  { id: 'hls ts', path: '/media/hls-ts/index.m3u8', kind: 'hls', ref: join(MEDIA, 'source.mkv'), start: 45.5 },
  { id: 'hls fmp4', path: '/media/hls-fmp4/index.m3u8', kind: 'hls', ref: join(MEDIA, 'source.mkv'), start: 45.5 },
  { id: 'mp4 10 min 720p', path: '/bench/large.mp4', kind: 'mp4', ref: LARGE, start: 285.5, large: true },
];

/** About 10 minutes of 720p30 at 3.5 Mbit/s with a burned-in clock, keyframe every 2 s like the fixtures. */
async function ensureLarge(log) {
  if (existsSync(LARGE)) return;
  log('generating bench/scratch/large.mp4 (once, a few minutes)');
  await mkdir(SCRATCH, { recursive: true });
  const font = ['C:/Windows/Fonts/consola.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf'].find((f) => existsSync(f));
  const text = `drawtext=fontfile='${font?.replace(/[\\:]/g, '\\$&')}':text='%{pts\\:hms} %{n}':x=24:y=24:fontsize=48:fontcolor=white:box=1:boxcolor=black`;
  const tmp = join(SCRATCH, 'large.part.mp4');
  const r = await exec('ffmpeg', [
    '-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '600',
    ...(font ? ['-vf', text] : []),
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-b:v', '3500k', '-maxrate', '3500k', '-bufsize', '7000k',
    '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp,
  ]);
  if (r.code !== 0) throw new Error(r.err);
  await rename(tmp, LARGE);
}

/** src/engine/clip.ts bundled for node, with the engine tests' defines. */
async function engineBundle() {
  const outfile = join(SCRATCH, 'clip.mjs');
  await build({
    entryPoints: [join(ROOT, 'src', 'engine', 'clip.ts')], bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'error',
    define: { __PC_TARGET__: '"dev"', __PC_BLOCKED_HOSTS__: '[]', __PC_E2E__: 'false' },
  });
  return outfile;
}

async function ffmpeg(args) {
  const r = await exec('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args]);
  if (r.code !== 0) throw new Error(r.err);
  return { wall: r.ms };
}

/** Each tool: (url, source, output file, engine bundle) -> { wall ms, engine-only fields }. */
const TOOLS = {
  momentsnip: async (url, s, out, bundle) => {
    const child = join(ROOT, 'bench', 'engine-child.mjs');
    const r = await exec(process.execPath, ['--expose-gc', child, bundle, url, s.kind, String(s.start), String(s.start + LENGTH), out]);
    if (r.code !== 0) throw new Error(r.err);
    return { ...JSON.parse(r.out.trim().split('\n').at(-1)), wall: r.ms };
  },
  'ffmpeg -ss before -i': (url, s, out) => ffmpeg(['-ss', String(s.start), '-i', url, '-t', String(LENGTH), '-c', 'copy', out]),
  'ffmpeg -ss after -i': (url, s, out) => ffmpeg(['-i', url, '-ss', String(s.start), '-t', String(LENGTH), '-c', 'copy', out]),
};

export async function runFetch({ runs, log, throttled = true }) {
  await ensureFixtures();
  await ensureLarge(log);
  const bundle = await engineBundle();
  const server = await startFixtureServer({ mounts: { '/bench/': SCRATCH } });
  const proxy = throttled ? await throttleProxy(server.url, THROTTLE) : null;
  const outDir = join(SCRATCH, 'clips');
  await mkdir(outDir, { recursive: true });
  const metrics = [];
  const add = (m, row, col) => metrics.push({ ...m, row, col });
  try {
    for (const net of throttled ? ['loopback', '8 Mbit/s'] : ['loopback']) {
      const group = net === 'loopback' ? 'A. Section fetch, loopback' : 'A2. Section fetch, 8 Mbit/s proxy';
      for (const s of SOURCES) {
        for (const [tool, fn] of Object.entries(TOOLS)) {
          const row = `${s.id} · ${tool}`;
          if (net !== 'loopback' && s.large && tool === 'ffmpeg -ss after -i') {
            // Five minutes of a 270 MB file at 1 MB/s is minutes per run: computed from the loopback bytes instead.
            const bytes = metrics.find((m) => m.row === row && m.col === 'fetched')?.median;
            add(fact(group, `${row} wall`, 's', bytes ? bytes / THROTTLE : null, 'computed: loopback bytes / 1 MB/s, not run'), row, 'wall');
            continue;
          }
          const acc = { wall: [], job: [], fetched: [], requests: [], out: [], rss: [], maxRss: [] };
          let cut = null;
          for (let i = 0; i < runs; i++) {
            server.resetLog();
            if (proxy) proxy.log.length = 0;
            const file = join(outDir, `${s.id}-${tool}-${i}.mp4`.replace(/[^\w.-]+/g, '_'));
            await rm(file, { force: true });
            const r = await fn((net === 'loopback' ? server.url : proxy.url) + s.path, s, file, bundle);
            await server.idle();
            // Loopback: bytes the server handed to the socket. Throttled: bytes the proxy delivered to the client.
            const reqs = net === 'loopback' ? server.requests : proxy.log;
            acc.wall.push(r.wall / 1000);
            acc.fetched.push(reqs.reduce((n, q) => n + q.bytes, 0));
            acc.requests.push(reqs.length);
            acc.out.push((await stat(file)).size);
            if (r.ms !== undefined) acc.job.push(r.ms / 1000);
            if (r.rssPeakDelta !== undefined) {
              acc.rss.push(r.rssPeakDelta / 2 ** 20);
              acc.maxRss.push(r.maxRss / 2 ** 20);
            }
            // The cut itself is deterministic: checked once per tool and source.
            if (i === 0 && net === 'loopback') cut = await frameCheck(file, s.ref, s.start, s.start + LENGTH, FPS);
            log(`  ${net} ${row} #${i + 1}: ${(r.wall / 1000).toFixed(2)} s, ${(acc.fetched.at(-1) / 1e6).toFixed(2)} MB, ${acc.requests.at(-1)} requests`);
          }
          add(metric(group, `${row} wall`, 's', acc.wall), row, 'wall');
          if (acc.job.length) add(metric(group, `${row} engine job`, 's', acc.job, 'clipSection call to file written, inside the child'), row, 'engine job');
          add(metric(group, `${row} fetched`, 'B', acc.fetched), row, 'fetched');
          add(metric(group, `${row} requests`, '', acc.requests), row, 'requests');
          add(metric(group, `${row} output`, 'B', acc.out), row, 'output');
          if (cut) {
            add(fact(group, `${row} start err`, 'frames', cut.startErr), row, 'start err');
            add(fact(group, `${row} end err`, 'frames', cut.endErr), row, 'end err');
            add(fact(group, `${row} frame count err`, 'frames', cut.frameErr, 'decoded frames - 900'), row, 'frames err');
            add(fact(group, `${row} duration err`, 'frames', cut.durErrFrames, 'ffprobe format duration - 30 s'), row, 'duration err');
            add(fact(group, `${row} cut`, '', cut.cut), row, 'cut');
          }
          if (net === 'loopback' && s.large && acc.rss.length) {
            const g = 'B. Engine memory, 10 min file (node RSS, proxy for the renderer)';
            add(metric(g, `${row} RSS peak sampled`, 'MiB', acc.rss), row, 'RSS peak over start (50 ms samples)');
            add(metric(g, `${row} maxRSS`, 'MiB', acc.maxRss), row, 'maxRSS over start');
          }
        }
      }
    }
  } finally {
    await proxy?.close();
    await server.close();
  }
  return metrics;
}
