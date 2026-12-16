// Peak memory for a ~110 s clip: BufferTarget (in-memory fast start) vs StreamTarget (fragmented) to disk.
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './server.mjs';
import { clipSection } from './clip.mjs';
const mode = process.argv[2];
const s = await startServer(8790);
let peakAB = 0, peakRss = 0;
const iv = setInterval(() => { const m = process.memoryUsage(); peakAB = Math.max(peakAB, m.arrayBuffers); peakRss = Math.max(peakRss, m.rss); }, 5);
const base = process.memoryUsage();
let writable;
const streamFile = path.join(import.meta.dirname, 'out', 'mem-stream.mp4');
if (mode === 'stream') { fs.mkdirSync(path.dirname(streamFile), { recursive: true }); const fd = fs.openSync(streamFile, 'w'); writable = new WritableStream({ write(c) { fs.writeSync(fd, c.data, 0, c.data.byteLength, c.position); }, close() { fs.closeSync(fd); } }); }
const r = await clipSection('http://127.0.0.1:8790/hls-ts/index.m3u8', 4, 114, { writable, maxCacheSize: mode === 'stream' ? 8 * 2 ** 20 : undefined });
clearInterval(iv);
console.log(mode, 'outBytes', r.buffer?.byteLength ?? fs.statSync(streamFile).size, 'peak arrayBuffers MB', ((peakAB - base.arrayBuffers) / 1e6).toFixed(1), 'peak rss delta MB', ((peakRss - base.rss) / 1e6).toFixed(1));
s.close(); process.exit(0);
