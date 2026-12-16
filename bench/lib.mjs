// Shared helpers: stats, child processes, the frame check, an 8 Mbit/s proxy.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SCRATCH = join(ROOT, 'bench', 'scratch');
export const OUT = join(ROOT, 'bench', 'out');

/** One measured number: median of the runs, spread as min..max. */
export function metric(group, name, unit, runs, note) {
  const xs = runs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  const mid = xs.length ? (xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2) : null;
  return { group, name, unit, runs, median: mid, min: xs[0] ?? null, max: xs.at(-1) ?? null, ...(note ? { note } : {}) };
}

/** A fixed fact (size, line count, deterministic cut, label): one value, no spread. */
export const fact = (group, name, unit, value, note) => ({ group, name, unit, runs: [value], median: value, min: value, max: value, ...(note ? { note } : {}) });

export const percentile = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))] : NaN;
};

/** Runs a command; resolves { code, out, err, ms }. Running children are tracked so run.mjs can stop them by PID. */
export const children = new Set();
export function exec(cmd, args, opts = {}) {
  return new Promise((ok, fail) => {
    const t0 = performance.now();
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    children.add(p);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', fail);
    p.on('close', (code) => {
      children.delete(p);
      ok({ code, out, err, ms: performance.now() - t0 });
    });
  });
}
export function killChildren() {
  for (const p of children) {
    try {
      if (p.pid) process.kill(p.pid);
    } catch {
      // already gone
    }
  }
}

/** Video frame hashes in display order. ffmpeg honours MP4 edit lists, so this is what a player shows. */
export async function frameHashes(file, args = []) {
  const r = await exec('ffmpeg', ['-hide_banner', '-v', 'error', ...args, '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-']);
  if (r.code !== 0) throw new Error(`framemd5 ${file}: ${r.err.trim()}`);
  return r.out.split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim());
}

export async function probeDuration(file) {
  const r = await exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return Number(r.out.trim());
}

/**
 * What the clip really shows, in frames, against the requested range [start, end): every frame of `file` is
 * looked up in the source decoded around the range (accurate seek; a stream copy decodes to identical frames).
 * startErr / endErr: first and last shown frame against the first and last wanted frame. frameErr: frames - wanted.
 * gaps: places where the next shown frame is not the next source frame (skipped, repeated or foreign frames).
 */
export async function frameCheck(file, source, start, end, fps) {
  const pad = 3;
  const ref = new Map((await frameHashes(source, ['-ss', String(start - pad), '-t', String(end - start + 2 * pad)])).map((h, i) => [h, i]));
  const idx = (await frameHashes(file)).map((h) => ref.get(h) ?? null);
  const want0 = Math.round(pad * fps);
  const wanted = Math.round((end - start) * fps);
  const startErr = idx[0] === null ? null : idx[0] - want0;
  const endErr = idx.at(-1) === null ? null : idx.at(-1) - (want0 + wanted - 1);
  const gaps = idx.filter((x, i) => i > 0 && (x === null || x !== idx[i - 1] + 1)).length;
  const duration = await probeDuration(file);
  const words = [];
  const signed = (n) => (n > 0 ? `+${n}` : String(n));
  if (startErr !== 0) words.push(`start ${signed(startErr)}`);
  if (endErr !== 0) words.push(`end ${signed(endErr)}`);
  if (gaps) words.push(`${gaps} gap${gaps > 1 ? 's' : ''}`);
  return {
    frames: idx.length,
    frameErr: idx.length - wanted,
    startErr,
    endErr,
    gaps,
    durErrFrames: Math.round((duration - (end - start)) * fps),
    cut: words.length ? words.join(', ') : 'frame-exact',
  };
}

/** A proxy to `target` limited to `bytesPerSec` for all connections together; logs requests and bytes delivered. */
export function throttleProxy(target, bytesPerSec) {
  const log = [];
  let next = performance.now();
  // Shared pacing: each 16 KiB piece is scheduled after the previous piece's transmit time. A timer that
  // fires late (about 16 ms steps on Windows) is made up by the next pieces, so one connection gets the
  // whole rate and not about half of it. After an idle gap of more than 100 ms the schedule restarts.
  const slot = (n) => {
    const now = performance.now();
    if (next < now - 100) next = now;
    next += (n / bytesPerSec) * 1000;
    return Math.max(0, next - now);
  };
  const server = http.createServer((req, res) => {
    const entry = { path: req.url, range: req.headers.range ?? null, bytes: 0 };
    log.push(entry);
    const headers = { ...req.headers, host: new URL(target).host };
    const up = http.request(target + req.url, { method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      let pending = Promise.resolve();
      r.on('data', (chunk) => {
        r.pause();
        pending = pending.then(async () => {
          for (let i = 0; i < chunk.length && !res.destroyed; i += 16384) {
            const part = chunk.subarray(i, i + 16384);
            await new Promise((t) => setTimeout(t, slot(part.length)));
            if (res.destroyed) break;
            res.write(part);
            entry.bytes += part.length;
          }
          r.resume();
        });
      });
      r.on('end', () => void pending.then(() => res.end()));
    });
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
    req.pipe(up);
  });
  return new Promise((ok) =>
    server.listen(0, '127.0.0.1', () =>
      ok({
        url: `http://127.0.0.1:${server.address().port}`,
        log,
        close() {
          server.closeAllConnections();
          return new Promise((r) => server.close(() => r()));
        },
      }),
    ),
  );
}
