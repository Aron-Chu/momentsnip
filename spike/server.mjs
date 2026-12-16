// Tiny static server with HTTP Range support. Logs every request as JSON lines to LOG (default requests.log).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, 'media');
const PORT = Number(process.env.PORT || 8787);
export const LOG = path.resolve(import.meta.dirname, process.env.LOG || 'requests.log');
const TYPES = { '.mp4': 'video/mp4', '.m4s': 'video/iso.segment', '.ts': 'video/mp2t', '.m3u8': 'application/vnd.apple.mpegurl', '.bin': 'application/octet-stream' };

export function startServer(port = PORT) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const file = path.join(ROOT, decodeURIComponent(url.pathname));
    const entry = { t: Date.now(), method: req.method, path: url.pathname, range: req.headers.range ?? null };
    const done = (status, bytes) => { entry.status = status; entry.bytes = bytes; fs.appendFileSync(LOG, JSON.stringify(entry) + '\n'); };
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return done(404, 0); }
    const size = fs.statSync(file).size;
    if (size === 0 && !req.headers.range) { res.writeHead(200, { 'Content-Length': 0 }); res.end(); return done(200, 0); }
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    let start = 0, end = size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m) {
      if (m[1] === '') { start = Math.max(0, size - Number(m[2])); } else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
      if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return done(416, 0); }
      status = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
    if (req.method === 'HEAD') { res.end(); return done(status, 0); }
    // Count bytes actually written (client may abort a 200 stream early).
    let sent = 0;
    const rs = fs.createReadStream(file, { start, end });
    rs.on('data', (c) => { sent += c.length; });
    res.on('close', () => { rs.destroy(); done(status, sent); });
    rs.pipe(res);
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  startServer().then(() => console.log(`serving ${ROOT} on http://127.0.0.1:${PORT}, log ${LOG}`));
}
