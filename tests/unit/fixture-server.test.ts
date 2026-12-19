import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';

interface LoggedRequest { method: string; path: string; range: string | null; dest: string; status: number; bytes: number }
interface FixtureServer {
  url: string;
  port: number;
  requests: LoggedRequest[];
  resetLog(): void;
  roll(n?: number): number;
  idle(): Promise<void>;
  close(): Promise<void>;
}
interface ServerModule {
  startFixtureServer(o?: { port?: number; cors?: boolean; exposeHeaders?: boolean; range?: boolean; refuseFetches?: number; root?: string }): Promise<FixtureServer>;
  parseRange(header: string | undefined, size: number): null | 'unsatisfiable' | { start: number; end: number };
}

// The server is plain .mjs (no declarations); a non-literal specifier keeps tsc from resolving it.
const serverPath = '../fixtures/server.mjs';
const mod = (await import(/* @vite-ignore */ serverPath)) as ServerModule;

const BODY = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
const BIG = 32 * 1024 * 1024;
let root = '';
let server: FixtureServer | null = null;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'pc-fixture-'));
  await mkdir(join(root, 'media', 'hls-fmp4'), { recursive: true });
  await mkdir(join(root, 'pages'), { recursive: true });
  await writeFile(join(root, 'media', 'clip.mp4'), BODY);
  await writeFile(join(root, 'media', 'big.mp4'), Buffer.alloc(BIG)); // more than the socket buffers hold
  await writeFile(join(root, 'media', 'hls-fmp4', 'init.mp4'), BODY.subarray(0, 10));
  // 30 tiny "segments" (one byte each, its own index) for the /roll/ and /big/ routes.
  for (let i = 0; i < 30; i++) await writeFile(join(root, 'media', 'hls-fmp4', `seg${String(i).padStart(3, '0')}.m4s`), Buffer.from([i]));
  await writeFile(join(root, 'media', 'hls-fmp4', 'index.m3u8'), '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\nseg000.m4s\n#EXT-X-ENDLIST\n');
  await writeFile(join(root, 'media', 'index.m3u8'), '#EXTM3U\n');
  await writeFile(join(root, 'pages', 'a.html'), '<h1>a</h1>');
  await writeFile(join(root, 'secret.txt'), 'nope');
});
afterAll(() => rm(root, { recursive: true, force: true }));
// Close our raw client before the fixture tears down its loopback sockets.
let agent: http.Agent;
afterEach(async () => {
  agent?.destroy();
  await server?.close();
  server = null;
});

async function start(o: { cors?: boolean; exposeHeaders?: boolean; range?: boolean; refuseFetches?: number } = {}): Promise<FixtureServer> {
  agent = new http.Agent({ keepAlive: true });
  server = await mod.startFixtureServer({ ...o, root, port: 0 });
  return server;
}

/** Use the same HTTP client for HEAD and raw paths. This avoids fetch closing the socket on HEAD. */
function raw(port: number, path: string, method = 'GET', headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', fail);
    req.end();
  });
}

describe('parseRange', () => {
  it('handles open, closed, suffix and clamped ranges', () => {
    expect(mod.parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(mod.parseRange('bytes=900-', 1000)).toEqual({ start: 900, end: 999 });
    expect(mod.parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(mod.parseRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
    expect(mod.parseRange('bytes=990-5000', 1000)).toEqual({ start: 990, end: 999 });
  });
  it('ignores malformed and multi-ranges, rejects unsatisfiable ones', () => {
    expect(mod.parseRange(undefined, 1000)).toBeNull();
    expect(mod.parseRange('bytes=0-1,5-9', 1000)).toBeNull();
    expect(mod.parseRange('items=0-1', 1000)).toBeNull();
    expect(mod.parseRange('bytes=50-10', 1000)).toBeNull();
    expect(mod.parseRange('bytes=1000-', 1000)).toBe('unsatisfiable');
    expect(mod.parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
  });
});

describe('startFixtureServer', () => {
  it('binds 127.0.0.1 on a free port and serves content types', async () => {
    const s = await start();
    expect(s.url).toBe(`http://127.0.0.1:${s.port}`);
    expect(s.port).toBeGreaterThan(0);
    const mp4 = await fetch(`${s.url}/media/clip.mp4`);
    expect(mp4.headers.get('content-type')).toBe('video/mp4');
    expect((await mp4.arrayBuffer()).byteLength).toBe(1000);
    expect((await fetch(`${s.url}/media/index.m3u8`)).headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    expect((await fetch(`${s.url}/pages/a.html`)).headers.get('content-type')).toContain('text/html');
  });

  it('answers ranges with 206 and exact bytes', async () => {
    const s = await start();
    const r = await fetch(`${s.url}/media/clip.mp4`, { headers: { Range: 'bytes=10-19' } });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 10-19/1000');
    expect(r.headers.get('content-length')).toBe('10');
    expect(r.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await r.arrayBuffer())).toEqual(BODY.subarray(10, 20));
    const tail = await fetch(`${s.url}/media/clip.mp4`, { headers: { Range: 'bytes=-4' } });
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(BODY.subarray(996));
    const bad = await fetch(`${s.url}/media/clip.mp4`, { headers: { Range: 'bytes=2000-' } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe('bytes */1000');
  });

  it('with range: false always sends 200 and the full body, no Accept-Ranges', async () => {
    const s = await start({ range: false });
    const r = await fetch(`${s.url}/media/clip.mp4`, { headers: { Range: 'bytes=10-19' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('accept-ranges')).toBeNull();
    expect((await r.arrayBuffer()).byteLength).toBe(1000);
  });

  it('toggles CORS headers', async () => {
    const on = await start();
    const a = await raw(on.port, '/media/clip.mp4', 'HEAD');
    expect(a.status).toBe(200);
    expect(a.headers['access-control-allow-origin']).toBe('*');
    expect(a.headers['access-control-expose-headers']).toContain('Content-Range');
    agent.destroy();
    await on.close();
    server = null;
    const off = await start({ cors: false });
    const b = await raw(off.port, '/media/clip.mp4', 'HEAD');
    expect(b.status).toBe(200);
    expect(b.headers['access-control-allow-origin']).toBeUndefined();
    expect(b.headers['access-control-expose-headers']).toBeUndefined();
  });

  it('exposeHeaders: false allows the origin but exposes only safelisted headers', async () => {
    const s = await start({ exposeHeaders: false });
    const r = await fetch(`${s.url}/media/clip.mp4`, { headers: { Range: 'bytes=10-19' } });
    expect(r.status).toBe(206);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect(r.headers.get('access-control-expose-headers')).toBeNull();
    // The server still sends Content-Range; a browser hides it from a cross-origin page.
    expect(r.headers.get('content-range')).toBe('bytes 10-19/1000');
  });

  it('logs a request as soon as it arrives, and idle() waits for open responses', async () => {
    const s = await start();
    const req = http.request({ host: '127.0.0.1', port: s.port, path: '/media/big.mp4', agent });
    const got = once(req, 'response');
    req.end();
    const [res] = (await got) as [http.IncomingMessage]; // headers are in; the body cannot finish until it is read
    expect(s.requests).toEqual([{ method: 'GET', path: '/media/big.mp4', search: '', range: null, dest: '', status: 0, bytes: 0 }]);
    let idle = false;
    const done = s.idle().then(() => (idle = true));
    // A server can finish writing before the client consumes the last buffered
    // bytes. Wait for both sides so teardown cannot reset an in-flight response.
    const drained = once(res, 'end');
    res.resume();
    await Promise.all([done, drained]);
    expect(res.complete).toBe(true);
    expect(idle).toBe(true);
    expect(s.requests[0]).toMatchObject({ status: 200, bytes: BIG });
    await s.idle(); // already idle: resolves at once
  });

  it('refuses path traversal', async () => {
    const s = await start();
    for (const p of ['/media/../secret.txt', '/media/..%2fsecret.txt', '/media/%2e%2e%2fsecret.txt', '/pages/..%5csecret.txt']) {
      const r = await raw(s.port, p);
      expect([403, 404], p).toContain(r.status);
      expect(r.body.toString()).not.toContain('nope');
    }
    expect((await raw(s.port, '/media/%E0%A4%A')).status).toBe(403);
    expect((await raw(s.port, '/elsewhere/clip.mp4')).status).toBe(404);
  });

  it('serves HEAD without a body and logs every request with bytes sent', async () => {
    const s = await start();
    const head = await raw(s.port, '/media/clip.mp4', 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe('1000');
    expect(head.body.length).toBe(0);
    await raw(s.port, '/media/clip.mp4', 'GET', { Range: 'bytes=0-99' });
    await raw(s.port, '/media/missing.mp4');
    expect(s.requests).toEqual([
      { method: 'HEAD', path: '/media/clip.mp4', search: '', range: null, dest: '', status: 200, bytes: 0 },
      { method: 'GET', path: '/media/clip.mp4', search: '', range: 'bytes=0-99', dest: '', status: 206, bytes: 100 },
      { method: 'GET', path: '/media/missing.mp4', search: '', range: null, dest: '', status: 404, bytes: 0 },
    ]);
    s.resetLog();
    expect(s.requests).toHaveLength(0);
  });

  it('serves extension-less /opaque/ aliases as octet-stream', async () => {
    const s = await start();
    const r = await fetch(`${s.url}/opaque/clip-init`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    expect((await r.arrayBuffer()).byteLength).toBe(10);
    expect((await fetch(`${s.url}/opaque/whatever`)).status).toBe(404);
  });

  it('serves /plain/<name> as media/<name>.mp4 typed video/mp4, with Range and HEAD, and nothing else', async () => {
    const s = await start();
    const head = await raw(s.port, '/plain/clip?sig=abc', 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-type']).toBe('video/mp4');
    const part = await fetch(`${s.url}/plain/clip`, { headers: { Range: 'bytes=0-0' } });
    expect(part.status).toBe(206);
    expect((await part.arrayBuffer()).byteLength).toBe(1);
    expect((await fetch(`${s.url}/plain/missing`)).status).toBe(404);
    expect((await fetch(`${s.url}/plain/..%2Fpages%2Fmp4`)).status).toBe(404);
  });

  it('/roll/index.m3u8 is a live 5-segment window that roll() moves forward', async () => {
    const s = await start();
    const read = async () => (await (await fetch(`${s.url}/roll/index.m3u8`)).text()).split('\n');
    let lines = await read();
    expect(lines).toContain('#EXT-X-MEDIA-SEQUENCE:10');
    expect(lines).not.toContain('#EXT-X-ENDLIST');
    expect(lines.filter((l) => l.endsWith('.m4s'))).toEqual([10, 11, 12, 13, 14].map((i) => `/media/hls-fmp4/seg0${i}.m4s`));
    expect(s.roll(2)).toBe(12);
    lines = await read();
    expect(lines).toContain('#EXT-X-MEDIA-SEQUENCE:12');
    expect(lines.filter((l) => l.endsWith('.m4s'))[0]).toBe('/media/hls-fmp4/seg012.m4s');
    expect(s.roll(100)).toBe(25); // never past the last full window
    // /roll/master.m3u8: two variants that are both that window.
    const master = await (await fetch(`${s.url}/roll/master.m3u8`)).text();
    expect(master.split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['index.m3u8?v=hi', 'index.m3u8?v=lo']);
  });

  it('/big/ joins five segments into one, with Range support', async () => {
    const s = await start();
    const list = await (await fetch(`${s.url}/big/index.m3u8`)).text();
    expect(list).toContain('#EXTINF:20.000000,\nbig0.m4s');
    expect(list).toContain('#EXT-X-ENDLIST');
    expect([...new Uint8Array(await (await fetch(`${s.url}/big/big1.m4s`)).arrayBuffer())]).toEqual([5, 6, 7, 8, 9]);
    const part = await fetch(`${s.url}/big/big1.m4s`, { headers: { Range: 'bytes=1-2' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 1-2/5');
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([6, 7]);
    expect((await fetch(`${s.url}/big/big6.m4s`)).status).toBe(404);
  });

  it('/rewrite/ makes every URI of a playlist absolute against ?base=', async () => {
    const s = await start();
    const base = encodeURIComponent('http://other.localhost:9/media/hls-fmp4/');
    const text = await (await fetch(`${s.url}/rewrite/hls-fmp4/index.m3u8?base=${base}`)).text();
    expect(text).toContain('#EXT-X-MAP:URI="http://other.localhost:9/media/hls-fmp4/init.mp4"');
    expect(text).toContain('\nhttp://other.localhost:9/media/hls-fmp4/seg000.m4s\n');
    expect((await fetch(`${s.url}/rewrite/hls-fmp4/index.m3u8?base=javascript:1`)).status).toBe(400);
    expect((await raw(s.port, '/rewrite/..%2f..%2fsecret.m3u8?base=http://x/')).status).not.toBe(200);
  });

  it('refuseFetches answers scripted requests for media with that status, but not the <video> element', async () => {
    const s = await start({ refuseFetches: 403 });
    expect((await raw(s.port, '/media/clip.mp4', 'GET', { 'Sec-Fetch-Dest': 'empty' })).status).toBe(403);
    expect((await raw(s.port, '/media/clip.mp4', 'GET', { 'Sec-Fetch-Dest': 'video' })).status).toBe(200);
    expect((await raw(s.port, '/pages/a.html', 'GET', { 'Sec-Fetch-Dest': 'empty' })).status).toBe(200);
    expect(s.requests.map((r) => [r.dest, r.status])).toEqual([
      ['empty', 403],
      ['video', 200],
      ['empty', 200],
    ]);
  });
});
