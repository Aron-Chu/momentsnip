import { startServer } from '../server.mjs';
import { clipSection } from './dist/entry-hls-mp4.min.js';
const s = await startServer(8789);
const r = await clipSection('http://127.0.0.1:8789/hls-fmp4/index.m3u8', 61.3, 75.5);
console.log('bundled clip bytes', r.buffer.byteLength, JSON.stringify(r.info));
s.close(); process.exit(0);
