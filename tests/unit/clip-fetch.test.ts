// The engine's fetch rules, with a fake fetch: blocked hosts (R8), refused HTTP answers,
// local targets in the extension context, and when a failed fetch counts as CORS.
// The unit config blocks 'blocked.localhost'.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  anchorTime,
  OUTSIDE,
  BlobSink,
  capRange,
  clipSection,
  compareBytes,
  hasProtectedKey,
  MAX_RANGE_BYTES,
  noteSegments,
  onDemandRange,
  readOnDemand,
  type ClipSectionOptions,
} from '../../src/engine/clip';
import { UrlSource } from 'mediabunny';
import { ClipError, ENGINE_MSG, isLocalHost, type ClipErrorCode, type EngineRequest, type FileMarks } from '../../src/shared/contracts';

const PLAYLIST = (segment: string): string =>
  ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXTINF:4,', segment, '#EXT-X-ENDLIST', ''].join('\n');

function playlistResponse(text: string, url: string): Response {
  const res = new Response(text, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

/** A fake fetch that records URLs and answers with `answer`. */
function fakeFetch(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    return answer(url, init);
  };
  return { urls, fetchFn };
}

async function errorOf(req: EngineRequest, opts: ClipSectionOptions): Promise<ClipError> {
  const err = await clipSection(req, opts).then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ClipError);
  return err as ClipError;
}

async function codeOf(req: EngineRequest, opts: ClipSectionOptions): Promise<ClipErrorCode> {
  return (await errorOf(req, opts)).code;
}

const mp4 = (url: string): EngineRequest => ({ url, kind: 'mp4', start: 1, end: 2 });
const hls = (url: string): EngineRequest => ({ url, kind: 'hls', start: 0, end: 2 });

afterEach(() => {
  delete (globalThis as { location?: unknown }).location;
});

describe('blocked hosts (R8)', () => {
  it('refuses a media URL on a blocked host without fetching it', async () => {
    const { urls, fetchFn } = fakeFetch(() => new Response('x'));
    expect(await codeOf(mp4('https://r1.media.blocked.localhost./v.mp4'), { fetchFn })).toBe('blocked');
    expect(urls).toEqual([]);
  });

  it('refuses a redirect that lands on a blocked host', async () => {
    const { fetchFn } = fakeFetch(() => {
      const res = new Response(new Uint8Array(16), { status: 206, headers: { 'content-range': 'bytes 0-15/16' } });
      Object.defineProperty(res, 'url', { value: 'https://cdn.blocked.localhost/v.mp4' });
      Object.defineProperty(res, 'redirected', { value: true });
      return res;
    });
    expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn })).toBe('blocked');
  });

  it('refuses an HLS segment on a blocked host before fetching it', async () => {
    const segment = 'https://seg.blocked.localhost/0.ts';
    const { urls, fetchFn } = fakeFetch((url) => playlistResponse(PLAYLIST(segment), url));
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn })).toBe('blocked');
    expect(urls).not.toContain(segment);
  });
});

it('aborts a stalled media request before headers and offers a network retry', async () => {
  vi.useFakeTimers();
  try {
    const { urls, fetchFn } = fakeFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }));
    const result = codeOf(mp4('https://media.test/clip.mp4'), { fetchFn });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(urls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe('network');
    expect(urls).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

describe('a file that changed since the bar read it', () => {
  const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * (i >> 5)) & 255);
  /** Feeds `file` from `at` on, in chunks of `step`. True once a piece differs. */
  const feed = (marks: FileMarks, file: Uint8Array, at: number, step: number, grow = false): boolean => {
    const see = compareBytes(marks, at, grow);
    for (let i = at; i < file.length; i += step) if (see(file.subarray(i, i + step))) return true;
    return see();
  };

  it('knows the same bytes wherever a read starts and however they arrive', () => {
    const file = bytes(5000);
    const marks: FileMarks = { pieces: new Map() };
    expect(feed(marks, file, 0, 700, true)).toBe(false);
    expect(marks.pieces.size).toBe(5); // four full pieces and the end
    for (const [at, step] of [[0, 1], [0, 5000], [100, 333], [4096, 64]] as const) {
      const again: FileMarks = { pieces: marks.pieces };
      expect(feed(again, file, at, step)).toBe(false);
      expect(again.met).toBe(true);
    }
  });

  it('sees one changed byte in any piece, the short last one included, and says nothing about what it never read', () => {
    const file = bytes(5000);
    const marks: FileMarks = { pieces: new Map() };
    feed(marks, file, 0, 700, true);
    for (const at of [0, 1023, 1024, 4095, 4999]) {
      const other = file.slice();
      other[at]! ^= 1;
      expect(feed({ pieces: marks.pieces }, other, 0, 700)).toBe(true);
    }
    const part: FileMarks = { pieces: new Map() };
    expect(feed(part, file, 4090, 900)).toBe(false);
    expect(part.met).toBeUndefined();
    expect(part.pieces.size).toBe(0);
  });

  const serve = (file: Uint8Array, seeSize = true) => fakeFetch((_url, init) => {
    const from = Number(/\d+/.exec(new Headers(init?.headers).get('range') ?? '')?.[0] ?? 0);
    return new Response(file.slice(from), { status: 206, headers: seeSize ? { 'content-range': `bytes ${from}-${file.length - 1}/${file.length}` } : {} });
  });

  it('stops a copy on another length, and on other bytes when the length is hidden or the same', async () => {
    const file = bytes(5000), marks = (): FileMarks => {
      const m: FileMarks = { pieces: new Map(), size: file.length };
      feed(m, file, 0, 5000, true);
      return m;
    };
    const why = async (now: Uint8Array, seeSize?: boolean) =>
      (await errorOf(mp4('https://cdn.test/v.mp4'), { ...serve(now, seeSize), marks: marks() })).message;
    expect(await why(bytes(5001))).toBe(ENGINE_MSG.changed);
    expect(await why(bytes(5000, 2))).toBe(ENGINE_MSG.changed);
    expect(await why(bytes(5000, 2), false)).toBe(ENGINE_MSG.changed);
    // The same bytes are no film, which is another matter.
    expect(await why(file)).not.toBe(ENGINE_MSG.changed);
  });
});

describe('refused answers', () => {
  for (const status of [401, 403, 404, 410]) {
    it(`HTTP ${status} is refused, without retries`, async () => {
      const { urls, fetchFn } = fakeFetch(() => new Response('no', { status }));
      expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn })).toBe('refused');
      expect(urls).toHaveLength(1);
    });
  }

  it('HTTP 503 is a network error after retries', async () => {
    const { urls, fetchFn } = fakeFetch(() => new Response('busy', { status: 503 }));
    expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn })).toBe('network');
    expect(urls.length).toBeGreaterThan(1);
  });
});

describe('a connection that keeps breaking off', () => {
  const SIZE = 64 * 1024 * 1024;
  /** An MP4 whose index says it is 32 MiB long. */
  const file = new Uint8Array(1024 * 1024);
  file.set([0, 0, 0, 16, ...Buffer.from('ftypisom'), 0, 0, 0, 0, 2, 0, 0, 0, ...Buffer.from('moov')]);
  /** The file from `from`, broken off after `bytes`. */
  const cut = (from: number, bytes: number, init: ResponseInit): Response => {
    let left = bytes;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (left) c.enqueue(file.slice(from, from + left));
          else c.error(new TypeError('network error'));
          left = 0;
        },
      }),
      init,
    );
  };

  it('after a few bytes each time is a network error after five answers, not a crawl', async () => {
    const { urls, fetchFn } = fakeFetch((_url, init) => {
      const from = Number(/\d+/.exec(new Headers(init?.headers).get('range') ?? '')![0]);
      return cut(from, 100, { status: 206, headers: { 'content-range': `bytes ${from}-${SIZE - 1}/${SIZE}`, 'content-length': String(SIZE - from) } });
    });
    expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn })).toBe('network');
    expect(urls).toHaveLength(5);
  });

  it('of a whole file, which starts over each time, counts only what is new', async () => {
    const { urls, fetchFn } = fakeFetch(() => cut(0, 200_000, { status: 200, headers: { 'content-length': String(SIZE) } }));
    expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn, allowFullDownload: true })).toBe('network');
    expect(urls.length).toBeLessThanOrEqual(6);
  });
});

describe('local targets in the extension context (refuseLocal)', () => {
  for (const url of [
    'http://127.0.0.1:9000/v.mp4',
    'http://192.168.1.1/v.mp4',
    'http://10.0.0.8/v.mp4',
    'http://169.254.169.254/v.mp4',
    'http://[::1]/v.mp4',
    'http://router.localhost/v.mp4',
    'http://2130706433/v.mp4', // 127.0.0.1 written as one number
  ]) {
    it(`refuses ${url} without fetching it`, async () => {
      const { urls, fetchFn } = fakeFetch(() => new Response('x'));
      // The fixed message crosses offscreen and worker unchanged; the content script maps it to its sentence.
      expect(await errorOf(mp4(url), { fetchFn, refuseLocal: true })).toMatchObject({ code: 'blocked', message: ENGINE_MSG.localAddress });
      expect(urls).toEqual([]);
    });
  }

  it('fetches a local URL when the page itself is local (refuseLocal off)', async () => {
    const { urls, fetchFn } = fakeFetch(() => new Response('no', { status: 404 }));
    expect(await codeOf(mp4('http://127.0.0.1:9000/v.mp4'), { fetchFn })).toBe('refused');
    expect(urls).toEqual(['http://127.0.0.1:9000/v.mp4']);
  });

  // The final URL is checked once the browser has followed the redirect, so this shows the run fails
  // and nothing is kept, not that the redirected request was never sent: fetch() cannot check a
  // redirect target before it requests it.
  it('fails the run when a redirect ends on a local address, and refuses a local HLS segment', async () => {
    const redirect = fakeFetch(() => {
      const res = new Response(new Uint8Array(16), { status: 206, headers: { 'content-range': 'bytes 0-15/16' } });
      Object.defineProperty(res, 'url', { value: 'http://192.168.0.1/admin' });
      return res;
    });
    const local = { code: 'blocked', message: ENGINE_MSG.localAddress };
    expect(await errorOf(mp4('https://cdn.test/v.mp4'), { fetchFn: redirect.fetchFn, refuseLocal: true })).toMatchObject(local);

    const segment = 'http://localhost:8080/0.ts';
    const list = fakeFetch((url) => playlistResponse(PLAYLIST(segment), url));
    expect(await errorOf(hls('https://cdn.test/index.m3u8'), { fetchFn: list.fetchFn, refuseLocal: true })).toMatchObject(local);
    expect(list.urls).not.toContain(segment);
  });

  const MASTER = (variant: string): string => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n${variant}\n`;
  const MAPPED = (map: string): string => PLAYLIST('https://cdn.test/0.m4s').replace('#EXTINF', `#EXT-X-MAP:URI="${map}"\n#EXTINF`);
  for (const [what, text] of [
    ['a segment', PLAYLIST('file:///C:/Users/someone/notes.ts')],
    ['a segment on another computer', PLAYLIST('file://server/share/notes.ts')],
    ['a setup', MAPPED('file:///C:/Users/someone/notes.mp4')],
    ['a quality', MASTER('file:///C:/Users/someone/notes.m3u8')],
    ['another scheme', PLAYLIST('ftp://cdn.test/0.ts')],
  ] as const) {
    it(`refuses a file of this computer that a site's list names: ${what}`, async () => {
      const { urls, fetchFn } = fakeFetch((url) => playlistResponse(text, url));
      expect(await errorOf(hls('https://cdn.test/index.m3u8'), { fetchFn, refuseLocal: true })).toMatchObject({ code: 'blocked', message: ENGINE_MSG.localAddress });
      expect(urls.filter((u) => !u.startsWith('https://cdn.test/'))).toEqual([]);
    });
  }

  it('refuses such a file to a list on a local page as well', async () => {
    for (const file of ['file:///C:/Users/someone/notes.ts', 'file://server/share/notes.ts']) {
      const { urls, fetchFn } = fakeFetch((url) => playlistResponse(PLAYLIST(file), url));
      expect(await codeOf(hls('http://nas.local/index.m3u8'), { fetchFn })).toBe('blocked');
      expect(urls).not.toContain(file);
    }
  });

  it('reads a list that is a file here with the parts beside it, but no other computer\'s', async () => {
    const own = fakeFetch((url) => (url.endsWith('.m3u8') ? playlistResponse(PLAYLIST('0.ts'), url) : new Response('no', { status: 404 })));
    expect(await codeOf(hls('file:///C:/film/index.m3u8'), { fetchFn: own.fetchFn, refuseLocal: true })).toBe('refused');
    expect(own.urls).toContain('file:///C:/film/0.ts');
    const share = fakeFetch((url) => playlistResponse(PLAYLIST('file://server/share/0.ts'), url));
    expect(await codeOf(hls('file:///C:/film/index.m3u8'), { fetchFn: share.fetchFn, refuseLocal: true })).toBe('blocked');
    expect(share.urls).not.toContain('file://server/share/0.ts');
  });

  it('refuses an unencrypted part of an https list, and reads one of an http list', async () => {
    const segment = 'http://cdn.test/0.ts';
    const answer = (url: string): Response => (url.endsWith('.m3u8') ? playlistResponse(PLAYLIST(segment), url) : new Response('no', { status: 404 }));
    const safe = fakeFetch(answer);
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn: safe.fetchFn, refuseLocal: true })).toBe('unsupported');
    expect(safe.urls).not.toContain(segment);
    const plain = fakeFetch(answer);
    expect(await codeOf(hls('http://cdn.test/index.m3u8'), { fetchFn: plain.fetchFn, refuseLocal: true })).toBe('refused');
    expect(plain.urls).toContain(segment);
  });
});

describe('lists and setups larger than any real one', () => {
  it('stops reading a list over 8 MB, however much of it there is', async () => {
    let sent = 0;
    const { fetchFn } = fakeFetch((url) => {
      const block = new TextEncoder().encode('#X\n'.repeat(350_000));
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          sent += block.length;
          c.enqueue(block);
        },
      });
      const res = new Response(body, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      Object.defineProperty(res, 'url', { value: url });
      return res;
    });
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn })).toBe('too-large');
    expect(sent).toBeLessThan(12 * 1024 * 1024);
  });

  it('refuses short lines that a long address would be written in front of', async () => {
    const base = `https://cdn.test/${'a'.repeat(6000)}/index.m3u8`;
    const { fetchFn } = fakeFetch((url) => playlistResponse(PLAYLIST(Array.from({ length: 15_000 }, (_, i) => `${i}.ts`).join('\n#EXTINF:4,\n')), url));
    expect(await codeOf(hls(base), { fetchFn })).toBe('too-large');
  });

  const parts = (setups: readonly string[]): string =>
    ['#EXTM3U', '#EXT-X-TARGETDURATION:1', '#EXT-X-PLAYLIST-TYPE:VOD',
      ...setups.flatMap((map, i) => [...(i ? ['#EXT-X-DISCONTINUITY'] : []), `#EXT-X-MAP:URI="${map}"`, '#EXTINF:0.02,', `${i}.m4s`]),
      '#EXT-X-ENDLIST', ''].join('\n');
  const answers = (text: string, setup: (url: string) => Response) =>
    fakeFetch((url) => (url.endsWith('.m3u8') ? playlistResponse(text, url) : url.includes('init') ? setup(url) : new Response('no', { status: 404 })));

  it('asks for a setup named again and again once, and for none when there are more than any film has', async () => {
    const same = answers(parts(Array.from({ length: 60 }, (_, i) => `init${i % 2}.mp4`)), () => new Response('same'));
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn: same.fetchFn })).not.toBe('too-large');
    expect(same.urls.filter((u) => u.includes('init')).length).toBeLessThanOrEqual(3);

    const many = answers(parts(Array.from({ length: 60 }, (_, i) => `init${i}.mp4`)), () => new Response('same'));
    expect(await errorOf(hls('https://cdn.test/index.m3u8'), { fetchFn: many.fetchFn })).toMatchObject({ code: 'unsupported', message: ENGINE_MSG.mixedParts });
    expect(many.urls.filter((u) => u.includes('init'))).toEqual([]);
  });

  it('stops at a setup of more than 1 MB', async () => {
    const { fetchFn } = answers(parts(['init0.mp4', 'init1.mp4']), () => new Response(new Uint8Array(3 * 1024 * 1024)));
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn })).toBe('too-large');
  });
});

describe('too large', () => {
  const LIMIT = 1024;
  const body = (): ReadableStream<Uint8Array> =>
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(4 * LIMIT));
        c.close();
      },
    });

  it('"download the whole file": a whole file with a length over the limit has its own message', async () => {
    const { urls, fetchFn } = fakeFetch((_url, init) => {
      expect(new Headers(init?.headers).has('range')).toBe(true);
      return new Response(body(), { status: 200, headers: { 'content-length': String(4 * LIMIT) } });
    });
    const err = await errorOf(mp4('https://cdn.test/v.mp4'), { fetchFn, allowFullDownload: true, maxOutputBytes: LIMIT });
    expect(err).toMatchObject({ code: 'too-large', message: ENGINE_MSG.wholeFileTooLarge });
    expect(urls).toHaveLength(1);
  });

  it('"download the whole file": a whole file with no length has the same message once it passes the limit', async () => {
    const { fetchFn } = fakeFetch(() => new Response(body(), { status: 200 }));
    const err = await errorOf(mp4('https://cdn.test/v.mp4'), { fetchFn, allowFullDownload: true, maxOutputBytes: LIMIT });
    expect(err).toMatchObject({ code: 'too-large', message: ENGINE_MSG.wholeFileTooLarge });
  });

  it('a playlist is counted while it is read: one over the limit stops before any segment is asked for', async () => {
    const segment = 'https://cdn.test/0.ts';
    const text = PLAYLIST(segment).replace('#EXT-X-TARGETDURATION:4', '#EXT-X-TARGETDURATION:4\n' + '#X\n'.repeat(2 * LIMIT));
    const { urls, fetchFn } = fakeFetch((url) => playlistResponse(text, url));
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn, maxOutputBytes: LIMIT })).toBe('too-large');
    expect(urls).not.toContain(segment);
  });

  it('ranged answers over the limit stay a plain too-large (a shorter range can help)', async () => {
    const { fetchFn } = fakeFetch(
      () => new Response(body(), { status: 206, headers: { 'content-range': `bytes 0-${4 * LIMIT - 1}/${64 * LIMIT}` } }),
    );
    const err = await errorOf(mp4('https://cdn.test/v.mp4'), { fetchFn, maxOutputBytes: LIMIT });
    expect(err.code).toBe('too-large');
    expect(err.message).not.toBe(ENGINE_MSG.wholeFileTooLarge);
  });
});

describe('CORS or network', () => {
  /** Rejects GETs to `failing` like fetch() does; an opaque no-cors HEAD gets through. */
  function flaky(failing: (url: string) => boolean) {
    return fakeFetch((url, init) => {
      if (init?.mode === 'no-cors') return new Response(null, { status: 200 });
      if (failing(url)) throw new TypeError('Failed to fetch');
      return playlistResponse(PLAYLIST('https://cdn.test/0.ts'), url);
    });
  }

  it('a failure on an origin that never answered readably is CORS', async () => {
    (globalThis as { location?: unknown }).location = { origin: 'https://page.test' };
    const { fetchFn } = flaky(() => true);
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn })).toBe('cors');
  });

  it('does not repeat a failed cross-origin diagnostic on every real retry', async () => {
    (globalThis as { location?: unknown }).location = { origin: 'https://page.test' };
    const calls: string[] = [];
    const { fetchFn } = fakeFetch((_url, init) => {
      calls.push(init?.method ?? 'GET');
      throw new TypeError('Connection refused');
    });
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn })).toBe('network');
    expect(calls).toEqual(['GET', 'HEAD', 'GET', 'GET']);
  });

  it('a failure after the same origin already answered readably stays a network error', async () => {
    (globalThis as { location?: unknown }).location = { origin: 'https://page.test' };
    // The segment's server is gone: the no-cors HEAD fails too.
    const { urls, fetchFn } = fakeFetch((url, init) => {
      if (url.endsWith('.ts')) throw new TypeError('Failed to fetch');
      if (init?.mode === 'no-cors') return new Response(null, { status: 200 });
      return playlistResponse(PLAYLIST('https://cdn.test/0.ts'), url);
    });
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn })).toBe('network');
    // Retried, not stopped at the first failure.
    expect(urls.filter((u) => u.endsWith('.ts')).length).toBeGreaterThan(1);
  });

  it('a segment the page may not read, on the readable origin of its playlist, is CORS after the last try', async () => {
    (globalThis as { location?: unknown }).location = { origin: 'https://page.test' };
    const { urls, fetchFn } = flaky((url) => url.endsWith('.ts'));
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn })).toBe('cors');
    // Three tries, then the no-cors HEAD that tells CORS from a server that is gone.
    expect(urls.filter((u) => u === 'https://cdn.test/0.ts')).toHaveLength(4);
  });
});

describe('a server that ignores Range', () => {
  /** A full answer, as a server without Range support sends it; the body is short so the copy then fails. */
  const full = (): Response =>
    new Response(new Uint8Array(16), { status: 200, headers: { 'content-length': String(12 * 1024 * 1024) } });

  function hlsServer(playlist: string) {
    const ranges: (string | null)[] = [];
    const served = fakeFetch((url, init) => {
      if (url.endsWith('.m3u8')) return playlistResponse(playlist, url);
      ranges.push(new Headers(init?.headers).get('range'));
      return full();
    });
    return { ...served, ranges };
  }

  it('a full answer for an HLS segment listed as a whole file is read, not stopped with no-range', async () => {
    const server = hlsServer(PLAYLIST('seg/0.ts'));
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn: server.fetchFn })).not.toBe('no-range');
    expect(server.ranges[0]).toMatch(/^bytes=/);
  });

  it('a full answer for an HLS byte range of a larger file still stops with no-range', async () => {
    const playlist = PLAYLIST('all.ts').replace('#EXTINF:4,', '#EXTINF:4,\n#EXT-X-BYTERANGE:1000@0');
    expect(await codeOf(hls('https://cdn.test/index.m3u8'), { fetchFn: hlsServer(playlist).fetchFn })).toBe('no-range');
  });

  it('a small file is no exception: a full answer of a few MB, or of no stated length, stops with no-range (R1)', async () => {
    for (const length of [3 * 1024 * 1024, MAX_RANGE_BYTES + 1, null]) {
      const { urls, fetchFn } = fakeFetch(() => {
        const headers: Record<string, string> = length === null ? {} : { 'content-length': String(length) };
        return new Response(new Uint8Array(16), { status: 200, headers });
      });
      expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn }), `length ${length}`).toBe('no-range');
      expect(urls, `length ${length}`).toHaveLength(1);
    }
  });

  // R1 as written: the contract used to let a full answer through when the first read already asked for every
  // byte (a file of at most MAX_RANGE_BYTES). That still downloads the whole file without the user's yes, and a
  // section copy cannot know the file is small before the server has sent it, so it now asks like any other.
  it('a full answer no longer than the first read stops with no-range too, and is read once the user says yes (R1)', async () => {
    for (const length of [1000, MAX_RANGE_BYTES - 1, MAX_RANGE_BYTES]) {
      const ranges: (string | null)[] = [];
      const { urls, fetchFn } = fakeFetch((_url, init) => {
        ranges.push(new Headers(init?.headers).get('range'));
        return new Response(new Uint8Array(length), { status: 200, headers: { 'content-length': String(length) } });
      });
      expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn }), `length ${length}`).toBe('no-range');
      expect(urls, `length ${length}`).toHaveLength(1);
      expect(ranges[0], `length ${length}`).toBe(`bytes=0-${MAX_RANGE_BYTES - 1}`);
      // With the user's yes the same answer is read: zeros are no MP4, so the copy then fails some other way.
      const yes = fakeFetch(() => new Response(new Uint8Array(length), { status: 200, headers: { 'content-length': String(length) } }));
      expect(await codeOf(mp4('https://cdn.test/v.mp4'), { fetchFn: yes.fetchFn, allowFullDownload: true }), `length ${length}`).not.toBe('no-range');
    }
  });

  it('only hints at the first post-cut whole segment on a complete VOD timeline', () => {
    const base = 'https://cdn.test/v/index.m3u8';
    const parts = ['#EXTM3U', '#EXTINF:6,', 'a.m4s', '#EXTINF:6,', 'b.m4s', '#EXTINF:6,', 'c.m4s'];
    const ended = parts.concat('#EXT-X-ENDLIST').join('\n');
    const next = (playlist: string, end: number) => noteSegments(playlist, base, new Map(), end);
    expect(next(ended, 5.5)).toBe('https://cdn.test/v/b.m4s');
    expect(next(ended, 6)).toBe('https://cdn.test/v/b.m4s');
    expect(next(ended, 6.1)).toBe('https://cdn.test/v/c.m4s');
    expect(next(ended, 18)).toBeUndefined();
    expect(next(parts.join('\n'), 6)).toBeUndefined();
    expect(next(ended.replace('c.m4s', '#EXT-X-BYTERANGE:400@0\nc.m4s'), 7)).toBeUndefined();
  });

  it('noteSegments tells whole segments from byte ranges, and ignores the variants of a master', () => {
    const out = new Map<string, boolean>();
    const media = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:4,',
      'a.m4s?t=1',
      '#EXT-X-BYTERANGE:100@0',
      '#EXTINF:4,',
      'big.m4s',
      '#EXTINF:4,',
      'https://other.test/c.m4s',
      '#EXTINF:4,',
      '#EXT-X-BYTERANGE:100@100',
      'big.m4s',
    ].join('\n');
    noteSegments(media, 'https://cdn.test/v/index.m3u8?sig=x', out);
    noteSegments('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n', 'https://cdn.test/master.m3u8', out);
    expect([...out]).toEqual([
      ['https://cdn.test/v/init.mp4', true],
      ['https://cdn.test/v/a.m4s?t=1', true],
      ['https://cdn.test/v/big.m4s', false],
      ['https://other.test/c.m4s', true],
    ]);
  });
});

describe('anchorTime', () => {
  const live = (first: number) =>
    ['#EXTM3U', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${first}`]
      .concat(...[0, 1, 2].map((i) => ['#EXTINF:2.5,', `${first + i}.ts`]))
      .join('\n');
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360',
    'hi/index.m3u8?sig=a',
    '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180',
    'lo/index.m3u8?sig=b',
  ].join('\n');
  const read = (text: string, base: string) => ({ text, base });

  it('is the anchor segment on the first read of a media playlist', () => {
    const url = 'https://cdn.test/live/index.m3u8';
    const reads = new Map([[url, read(live(41), url)]]);
    expect(anchorTime(reads, url, undefined, 43)).toBe(5);
    // The probe saw the window end at 44 (its last listed segment was 43); this read lists 41..43.
    expect(anchorTime(reads, url, undefined, 44)).toBe(7.5);
  });

  it('follows a master to the variant the engine copies, against the master after redirects', () => {
    const url = 'https://cdn.test/master.m3u8';
    const reads = new Map([
      [url, read(master, 'https://edge.test/m/master.m3u8')],
      ['https://edge.test/m/hi/index.m3u8?sig=a', read(live(10), 'https://edge.test/m/hi/index.m3u8?sig=a')],
      ['https://edge.test/m/lo/index.m3u8?sig=b', read(live(11), 'https://edge.test/m/lo/index.m3u8?sig=b')],
    ]);
    expect(anchorTime(reads, url, undefined, 12)).toBe(5);
    expect(anchorTime(reads, url, 200, 12)).toBe(2.5);
  });

  it('is OUTSIDE for a segment the read does not list, but exact at the boundary after its last one', () => {
    const url = 'https://cdn.test/live/index.m3u8';
    // Lists 41, 42 and 43, so the boundaries run from 41 (0 s) to 44 (7.5 s).
    const reads = new Map([[url, read(live(41), url)]]);
    expect(anchorTime(reads, url, undefined, 41)).toBe(0);
    expect(anchorTime(reads, url, undefined, 44)).toBe(7.5);
    // Older than the read (the window slid past it) or newer than it (a stale read): only an estimate.
    expect(anchorTime(reads, url, undefined, 40)).toBe(OUTSIDE);
    expect(anchorTime(reads, url, undefined, 45)).toBe(OUTSIDE);
  });

  it('is null when that playlist was not read, has no segments or is not a playlist', () => {
    const url = 'https://cdn.test/master.m3u8';
    expect(anchorTime(new Map(), url, undefined, 1)).toBeNull();
    expect(anchorTime(new Map([[url, read(master, url)]]), url, undefined, 1)).toBeNull();
    expect(anchorTime(new Map([[url, read('#EXTM3U\n#EXT-X-TARGETDURATION:2\n', url)]]), url, undefined, 1)).toBeNull();
    expect(anchorTime(new Map([[url, read('<html></html>', url)]]), url, undefined, 1)).toBeNull();
  });
});

describe('hasProtectedKey', () => {
  it('reads METHOD from the attribute list, not from inside a quoted URI', () => {
    expect(hasProtectedKey('#EXT-X-KEY:URI="https://k.test/key?METHOD=SAMPLE-AES",METHOD=NONE')).toBe(false);
    expect(hasProtectedKey('#EXT-X-KEY:URI="https://k.test/key?METHOD=NONE",METHOD=AES-128')).toBe(true);
  });
});

describe('BlobSink', () => {
  const bytes = (...v: number[]): Uint8Array => new Uint8Array(v);
  const read = async (sink: BlobSink): Promise<number[]> => [...new Uint8Array(await sink.blob('video/mp4').arrayBuffer())];

  it('finishes the streamed prefix before a header rewrite and appends the tail', async () => {
    const block = 1024 * 1024;
    const sink = new BlobSink(2 * block + 4, () => new ClipError('too-large'));
    const writer = sink.writable().getWriter();
    const data = new Uint8Array(2 * block + 3).fill(1, 0, block).fill(2, block, 2 * block).fill(3, 2 * block);
    await writer.write({ type: 'write', data, position: 0 });
    expect(sink.size).toBe(data.length);
    await writer.write({ type: 'write', data: Uint8Array.of(8, 9), position: block - 1 });
    await writer.write({ type: 'write', data: Uint8Array.of(4), position: data.length });
    await writer.close();
    const file = sink.blob('video/mp4');
    expect(file.size).toBe(data.length + 1);
    expect([...new Uint8Array(await file.slice(block - 2, block + 2).arrayBuffer())]).toEqual([1, 8, 9, 2]);
    expect([...new Uint8Array(await file.slice(-5).arrayBuffer())]).toEqual([2, 3, 3, 3, 4]);
  });

  it('rejects an oversized write before adding any of its bytes', async () => {
    const sink = new BlobSink(3, () => new ClipError('too-large'));
    const writer = sink.writable().getWriter();
    await writer.write({ type: 'write', data: Uint8Array.of(1, 2), position: 0 });
    await expect(writer.write({ type: 'write', data: Uint8Array.of(3, 4), position: 2 }))
      .rejects.toMatchObject({ code: 'too-large' });
    expect(sink.size).toBe(2);
  });

  it('consumes a sequential stream on close without a header patch', async () => {
    const sink = new BlobSink(4, () => new ClipError('too-large'));
    const writer = sink.writable().getWriter();
    await writer.write({ type: 'write', data: Uint8Array.of(1, 2), position: 0 });
    await writer.write({ type: 'write', data: Uint8Array.of(3, 4), position: 2 });
    await writer.close();
    expect(await read(sink)).toEqual([1, 2, 3, 4]);
  });

  it('rejects the producer when the browser refuses Blob storage before pulling data', async () => {
    const error = new Error('no storage');
    const blob = vi.spyOn(Response.prototype, 'blob').mockRejectedValueOnce(error);
    try {
      const sink = new BlobSink(4, () => new ClipError('too-large'));
      const writer = sink.writable().getWriter();
      await expect(writer.write({ type: 'write', data: Uint8Array.of(1), position: 0 })).rejects.toThrow('no storage');
      expect(sink.size).toBe(0);
    } finally {
      blob.mockRestore();
    }
  });

  it('discards an aborted stream before the header is written', async () => {
    const sink = new BlobSink(4, () => new ClipError('too-large'));
    const writer = sink.writable().getWriter();
    await writer.write({ type: 'write', data: Uint8Array.of(1, 2), position: 0 });
    await writer.abort();
    expect(sink.blob('video/mp4').size).toBe(0);
  });

  it('appends, and splices an earlier write in place', async () => {
    const sink = new BlobSink(100, () => new ClipError('too-large'));
    sink.write(bytes(1, 2, 3, 4), 0);
    sink.write(bytes(5, 6, 7, 8), 4);
    sink.write(bytes(9, 9), 2); // like the mdat size patch at finalize
    expect(sink.size).toBe(8);
    expect(await read(sink)).toEqual([1, 2, 9, 9, 5, 6, 7, 8]);
    sink.write(bytes(0, 0, 0), 6); // overlaps the end and extends it
    expect(await read(sink)).toEqual([1, 2, 9, 9, 5, 6, 0, 0, 0]);
    expect(sink.blob('video/mp4').type).toBe('video/mp4');
  });

  it('throws too-large as soon as a write passes the limit', () => {
    const sink = new BlobSink(6, () => new ClipError('too-large'));
    sink.write(bytes(1, 2, 3, 4), 0);
    expect(() => sink.write(bytes(5, 6, 7), 4)).toThrow(expect.objectContaining({ code: 'too-large' }));
    expect(() => sink.write(bytes(1), 5)).toThrow(/past the end/);
  });
});

describe('isLocalHost', () => {
  it('knows loopback, private, link-local and .localhost names', () => {
    for (const h of ['localhost', 'a.localhost', 'LOCALHOST.', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.1.1', '0.0.0.0', '[::1]', '::', 'fd00::1', 'fe80::1', '::ffff:7f00:1', '::ffff:c0a8:101']) {
      expect(isLocalHost(h), h).toBe(true);
    }
    for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '2001:db8::1', '::ffff:808:808', 'localhost.example.com']) {
      expect(isLocalHost(h), h).toBe(false);
    }
  });

  it('knows shared (Tailscale) addresses, home and office names, and private IPv4 behind NAT64', () => {
    for (const h of ['100.64.0.1', '100.100.100.100', '100.127.255.255', 'nas', 'router.lan', 'printer.local', 'metadata.google.internal', 'box.home.arpa', 'home.arpa', 'NAS.LOCAL.', '[64:ff9b::a00:1]']) {
      expect(isLocalHost(h), h).toBe(true);
    }
    // An empty host (about:, blob:, file:) is no local site: such a page must not get to local addresses.
    for (const h of ['', '100.63.255.255', '100.128.0.1', 'local.example.com', 'notlocal.com', 'example.lan.com', '64:ff9b::808:808']) {
      expect(isLocalHost(h), h).toBe(false);
    }
  });
});

describe('range cap', () => {
  const range = (init: RequestInit | undefined): string | null => new Headers(init?.headers).get('range');
  const ask = (from: number, to: number | '' = '') => ({ headers: { range: `bytes=${from}-${to}` } });

  it('capRange ends open and long ranges at the end of their block, and leaves short ranges and playlists alone', () => {
    const B = MAX_RANGE_BYTES;
    expect(range(capRange('https://cdn.test/v.mp4', ask(0)))).toBe(`bytes=0-${B - 1}`);
    expect(range(capRange('https://cdn.test/v.mp4', ask(10, 10 + 4 * B)))).toBe(`bytes=10-${B - 1}`);
    expect(range(capRange('https://cdn.test/v.mp4', ask(2 * B)))).toBe(`bytes=${2 * B}-${3 * B - 1}`);
    expect(range(capRange('https://cdn.test/v.mp4', ask(2 * B + 7, 2 * B + 7 + B)))).toBe(`bytes=${2 * B + 7}-${3 * B - 1}`);
    expect(range(capRange('https://cdn.test/v.mp4', ask(0), 1024))).toBe('bytes=0-1023');
    expect(range(capRange('https://cdn.test/v.mp4', ask(1500), 1024))).toBe('bytes=1500-2047');
    const short = ask(0, 99);
    expect(capRange('https://cdn.test/v.mp4', short)).toBe(short);
    const across = ask(B - 10, B + 100); // shorter than a block: one request, even across a block end
    expect(capRange('https://cdn.test/v.mp4', across)).toBe(across);
    const playlist = ask(0);
    expect(capRange('https://cdn.test/index.m3u8?x=1', playlist)).toBe(playlist);
  });

  it('onDemandRange starts one 64 KiB step early on a multiple of it, and ends at the end of the block', () => {
    const B = MAX_RANGE_BYTES;
    const K = 64 * 1024;
    expect(onDemandRange(0, 12)).toEqual({ start: 0, end: B });
    expect(onDemandRange(40, 56)).toEqual({ start: 0, end: B });
    expect(onDemandRange(5 * K + 3, 5 * K + 100)).toEqual({ start: 4 * K, end: B });
    expect(onDemandRange(8 * K, 8 * K + 1)).toEqual({ start: 7 * K, end: 2 * B });
    expect(onDemandRange(3 * B - 5, 3 * B + 5)).toEqual({ start: 3 * B - 2 * K, end: 4 * B });
    // Nothing past the block of the last byte read: the same read gives the same range.
    expect(onDemandRange(B, 2 * B)).toEqual({ start: B - K, end: 2 * B });
    expect(onDemandRange(100, 200, 1024).end).toBe(1024);
  });

  it('readOnDemand puts onDemandRange into a UrlSource, and leaves a source without that internal alone', () => {
    const source = new UrlSource('https://cdn.test/v.mp4');
    expect(readOnDemand(source)).toBe(true);
    const profile = (source as unknown as { _orchestrator: { options: { prefetchProfile: (s: number, e: number, w: unknown[]) => unknown } } })
      ._orchestrator.options.prefetchProfile;
    expect(profile(5 * 1024 * 1024 + 3, 5 * 1024 * 1024 + 9, [])).toEqual(onDemandRange(5 * 1024 * 1024 + 3, 5 * 1024 * 1024 + 9));
    expect(readOnDemand({} as UrlSource)).toBe(false);
    expect(readOnDemand({ _orchestrator: { options: {} } } as unknown as UrlSource)).toBe(false);
  });
});
