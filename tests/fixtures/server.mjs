// Fixture HTTP server: /pages/ -> tests/fixtures/pages, /media/ -> tests/fixtures/media,
// /opaque/<name> -> media files under extension-less names (blob-only.html), /plain/<name> -> media/<name>.mp4
// under its real type (video/mp4) at a path with no extension (noext-mp4.html), plus optional extra mounts.
// Range support, CORS toggle, request log with bytes actually sent. Binds 127.0.0.1 only.
// A request is logged the moment it arrives; status and bytes are filled in when it ends, and
// `idle()` resolves once no response is still open.
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = dirname(fileURLToPath(import.meta.url));

export const CONTENT_TYPES = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.bin': 'application/octet-stream',
};
const OCTET = 'application/octet-stream';

/** Extension-less aliases into the media folder (the fMP4 rendition, for the MSE-only page). */
function opaqueTarget(name) {
  if (name === 'clip-init') return 'hls-fmp4/init.mp4';
  if (name === 'clip-codecs') return 'hls-fmp4/codecs.json';
  if (name === 'clip') return 'faststart.mp4';
  const m = /^clip-(\d{1,3})$/.exec(name);
  return m ? `hls-fmp4/seg${m[1].padStart(3, '0')}.m4s` : null;
}

const HLS_DIR = 'hls-fmp4';
/** Segments in hls-fmp4 (4 s each, 120 s). */
const HLS_SEGMENTS = 30;
/** Segments per window of the rolling live playlist, and per joined /big/ segment. */
const ROLL_WINDOW = 5;
const BIG_JOIN = 5;
const segName = (i) => `seg${String(i).padStart(3, '0')}.m4s`;

/**
 * /roll/index.m3u8: a live fMP4 playlist (no ENDLIST) of ROLL_WINDOW segments starting at `first`,
 * served from hls-fmp4 with absolute media times kept (tfdt), so playlist time + 4 * first = source time.
 */
function rollingPlaylist(first) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${first}`];
  lines.push(`#EXT-X-MAP:URI="/media/${HLS_DIR}/init.mp4"`);
  for (let i = first; i < Math.min(first + ROLL_WINDOW, HLS_SEGMENTS); i++) lines.push('#EXTINF:4.000000,', `/media/${HLS_DIR}/${segName(i)}`);
  return lines.join('\n') + '\n';
}

/**
 * /roll/master.m3u8: a master of two variants that are both the rolling window (index.m3u8?v=hi and ?v=lo), so
 * the variant copied and Mediabunny's reference (the cheaper one) are read as two playlists.
 * /roll/master.m3u8?media=chunks lists chunks.m3u8?v=hi and ?v=lo instead: the same window under a name a source
 * finder does not take for a master, so a page that plays it is found by its master; both labels share media.
 */
function rollingMaster(media = 'index') {
  const codecs = 'avc1.64001e,mp4a.40.2';
  return [
    '#EXTM3U',
    `#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="${codecs}"`,
    `${media}.m3u8?v=hi`,
    `#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="${codecs}"`,
    `${media}.m3u8?v=lo`,
  ].join('\n') + '\n';
}

/**
 * /roll/rendition.m3u8: a master whose video is an EXT-X-MEDIA rendition (index.m3u8?v=video), so the variant's own
 * playlist (index.m3u8?v=main, the one a probe of the master reads) is not the one Mediabunny copies the video from.
 */
function rollingRenditionMaster() {
  return [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="v",NAME="main",DEFAULT=YES,AUTOSELECT=YES,URI="index.m3u8?v=video"',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.64001e",VIDEO="v"',
    'index.m3u8?v=main',
  ].join('\n') + '\n';
}

/** /big/index.m3u8: the same 120 s as hls-fmp4 in 20 s segments (5 fMP4 fragments joined), each well over 512 KB. */
function bigPlaylist() {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:20', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  lines.push(`#EXT-X-MAP:URI="/media/${HLS_DIR}/init.mp4"`);
  for (let k = 0; k < HLS_SEGMENTS / BIG_JOIN; k++) lines.push(`#EXTINF:${4 * BIG_JOIN}.000000,`, `big${k}.m4s`);
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

/**
 * /rewrite/<path-under-media>.m3u8?base=<url>: that playlist with every URI made absolute against `base`
 * (for example segments on another host than the playlist).
 */
function rewritePlaylist(text, base) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!line) return line;
      if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/, (_, u) => `URI="${new URL(u, base).href}"`);
      return new URL(line, base).href;
    })
    .join('\n');
}

/**
 * Parses a single "bytes=" range against `size`.
 * Returns null to ignore the header (serve 200), 'unsatisfiable' for 416, or {start, end} inclusive.
 */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null; // malformed or multi-range: ignore (RFC 9110 allows)
  let start;
  let end = size - 1;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
  } else {
    start = Number(m[1]);
    if (m[2] !== '') {
      end = Number(m[2]);
      if (end < start) return null;
      end = Math.min(end, size - 1);
    }
  }
  if (start >= size) return 'unsatisfiable';
  return { start, end };
}

/** Resolves `rel` inside `base`; null if it escapes or is malformed. */
function within(base, rel) {
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const root = resolve(base);
  const full = resolve(root, '.' + sep + decoded);
  return full === root || full.startsWith(root + sep) ? full : null;
}

/**
 * @param {{ firstFetchRange?: import("node:stream").Transform, port?: number, cors?: boolean, exposeHeaders?: boolean, range?: boolean, refuseFetches?: number, root?: string, mounts?: Record<string, string> }} [options]
 *   refuseFetches: answer this status (e.g. 403) to script requests (Sec-Fetch-Dest: empty) for /media/ and
 *     /big/ paths, while the page's <video> element still gets the media.
 *   exposeHeaders: false sends Access-Control-Allow-Origin but no Access-Control-Expose-Headers, so a
 *     browser lets the page read only the safelisted headers (Content-Length, Content-Type), not Content-Range.
 *   root: folder holding pages/ and media/ (default tests/fixtures).
 *   mounts: extra URL prefix -> folder, e.g. { '/demo/': 'C:/.../demo' } (used by scripts/demo-server.mjs).
 */
export async function startFixtureServer(options = {}) {
  const { port = 0, cors = true, exposeHeaders = true, range = true, refuseFetches = 0 } = options;
  let rollFirst = 10;
  /** Answers queued per /roll/chunks.m3u8 variant (?v=): 'empty' or an HTTP status, one per request. */
  const chunkAnswers = new Map();
  const root = resolve(options.root ?? FIXTURES);
  const media = join(root, 'media');
  const mounts = { '/pages/': join(root, 'pages'), '/media/': media, ...(options.mounts ?? {}) };
  let firstFetchRange = options.firstFetchRange;
  const requests = [];
  let open = 0;
  let waiters = [];
  const settle = () => {
    if (open > 0) return;
    const ready = waiters;
    waiters = [];
    ready.forEach((fn) => fn());
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const entry = {
      method: req.method ?? 'GET',
      path: url.pathname,
      search: url.search,
      range: req.headers.range ?? null,
      // 'video' for the media element, 'empty' for fetch() (the page's player script or Momentsnip).
      dest: String(req.headers['sec-fetch-dest'] ?? ''),
      status: 0,
      bytes: 0,
    };
    let sent = 0;
    let logged = false;
    requests.push(entry);
    open++;
    const log = () => {
      if (logged) return;
      logged = true;
      entry.status = res.statusCode;
      entry.bytes = sent;
      open--;
      settle();
    };
    res.on('finish', log);
    res.on('close', log);

    res.setHeader('Cache-Control', 'no-store');
    if (cors) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (exposeHeaders) {
        res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
      }
    }
    const end = (status) => {
      res.writeHead(status);
      res.end();
    };

    if (req.method === 'OPTIONS') {
      if (cors) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ?? 'Range');
        res.setHeader('Access-Control-Max-Age', '600');
      }
      return end(204);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return end(405);
    if (refuseFetches && req.headers['sec-fetch-dest'] === 'empty' && /^\/(media|big)\//.test(url.pathname)) return end(refuseFetches);

    /** Sends generated bytes with the same Range handling as files. */
    const sendBytes = (body, type) => {
      const size = body.length;
      const headers = { 'Content-Type': type };
      let status = 200;
      let start = 0;
      let last = size - 1;
      if (range) {
        headers['Accept-Ranges'] = 'bytes';
        const r = parseRange(req.headers.range, size);
        if (r === 'unsatisfiable') {
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          return res.end();
        }
        if (r) {
          status = 206;
          start = r.start;
          last = r.end;
          headers['Content-Range'] = `bytes ${start}-${last}/${size}`;
        }
      }
      headers['Content-Length'] = String(size === 0 ? 0 : last - start + 1);
      res.writeHead(status, headers);
      if (req.method === 'HEAD') return res.end();
      const slice = body.subarray(start, last + 1);
      sent += slice.length;
      res.end(slice);
    };
    const M3U8 = CONTENT_TYPES['.m3u8'];
    try {
      if (url.pathname === '/roll/index.m3u8') return sendBytes(Buffer.from(rollingPlaylist(rollFirst)), M3U8);
      if (url.pathname === '/roll/master.m3u8') {
        const name = url.searchParams.get('media') === 'chunks' ? 'chunks' : 'index';
        return sendBytes(Buffer.from(rollingMaster(name)), M3U8);
      }
      if (url.pathname === '/roll/chunks.m3u8') {
        const answer = chunkAnswers.get(url.searchParams.get('v') ?? '')?.shift();
        if (typeof answer === 'number') return end(answer);
        // 'empty': a live playlist that lists no segment yet.
        if (answer === 'empty') return sendBytes(Buffer.from('#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n'), M3U8);
        return sendBytes(Buffer.from(rollingPlaylist(rollFirst)), M3U8);
      }
      if (url.pathname === '/roll/rendition.m3u8') return sendBytes(Buffer.from(rollingRenditionMaster()), M3U8);
      if (url.pathname === '/big/index.m3u8') return sendBytes(Buffer.from(bigPlaylist()), M3U8);
      const big = /^\/big\/big(\d+)\.m4s$/.exec(url.pathname);
      if (big) {
        const k = Number(big[1]);
        if (k >= HLS_SEGMENTS / BIG_JOIN) return end(404);
        const parts = [];
        for (let i = k * BIG_JOIN; i < (k + 1) * BIG_JOIN; i++) parts.push(await readFile(join(media, HLS_DIR, segName(i))));
        return sendBytes(Buffer.concat(parts), CONTENT_TYPES['.m4s']);
      }
      if (url.pathname.startsWith('/rewrite/') && url.pathname.endsWith('.m3u8')) {
        const file = within(media, url.pathname.slice('/rewrite/'.length));
        const base = url.searchParams.get('base') ?? '';
        if (!file || !/^https?:\/\//.test(base)) return end(400);
        return sendBytes(Buffer.from(rewritePlaylist(await readFile(file, 'utf8'), base)), M3U8);
      }
    } catch {
      return end(404);
    }

    let file = undefined; // undefined: no route; null: path escapes its folder
    let type = null;
    if (url.pathname.startsWith('/opaque/')) {
      const target = opaqueTarget(url.pathname.slice('/opaque/'.length));
      if (target) file = within(media, target);
      type = OCTET;
    } else if (url.pathname.startsWith('/plain/')) {
      // A progressive MP4 whose URL says nothing about it: only the Content-Type does.
      const name = url.pathname.slice('/plain/'.length);
      if (/^[\w-]+$/.test(name)) file = within(media, `${name}.mp4`);
      type = CONTENT_TYPES['.mp4'];
    } else {
      const prefix = Object.keys(mounts).find((p) => url.pathname.startsWith(p));
      if (prefix) file = within(mounts[prefix], url.pathname.slice(prefix.length));
    }
    if (file === null) return end(403);
    if (!file) return end(404);

    let info;
    try {
      info = await stat(file);
      if (info.isDirectory()) {
        file = join(file, 'index.html');
        info = await stat(file);
      }
    } catch {
      return end(404);
    }
    const size = info.size;
    const headers = { 'Content-Type': type ?? CONTENT_TYPES[extname(file).toLowerCase()] ?? OCTET };
    let status = 200;
    let start = 0;
    let last = size - 1;
    if (range) {
      headers['Accept-Ranges'] = 'bytes';
      const r = parseRange(req.headers.range, size);
      if (r === 'unsatisfiable') {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      if (r) {
        status = 206;
        start = r.start;
        last = r.end;
        headers['Content-Range'] = `bytes ${start}-${last}/${size}`;
      }
    }
    headers['Content-Length'] = String(size === 0 ? 0 : last - start + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    const stream = createReadStream(file, { start, end: last });
    // Throttle at the origin so an upstream proxy socket cannot reset mid-test.
    let body = stream;
    if (firstFetchRange && status === 206 && entry.dest === 'empty') {
      body = stream.pipe(firstFetchRange);
      firstFetchRange = undefined;
      body.on('error', () => res.destroy());
    }
    body.on('data', (chunk) => (sent += chunk.length));
    stream.on('error', () => res.destroy());
    res.on('close', () => {
      stream.destroy();
      if (body !== stream) body.destroy();
    });
    body.pipe(res);
  });

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok(undefined));
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    requests,
    /** Moves the /roll/ live window forward by `n` segments (the playlist "really rolls"). */
    roll(n = 1) {
      rollFirst = Math.min(rollFirst + n, HLS_SEGMENTS - ROLL_WINDOW);
      return rollFirst;
    },
    /** Queues the next answers to /roll/chunks.m3u8?v=<variant>: an HTTP status, or 'empty' for a playlist with no segment. */
    answerChunks(variant, ...answers) {
      chunkAnswers.set(variant, [...(chunkAnswers.get(variant) ?? []), ...answers]);
    },
    resetLog() {
      requests.length = 0;
    },
    /** Resolves once every response the server has started is finished or closed. */
    idle() {
      return new Promise((ok) => {
        waiters.push(ok);
        settle();
      });
    },
    close() {
      server.closeAllConnections();
      return new Promise((ok) => server.close(() => ok()));
    },
  };
}
