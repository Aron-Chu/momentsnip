import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipError } from '../../src/shared/contracts';
import { MAX_PLAYLIST_BYTES, MAX_SEGMENT_MARKS, parseAttributes, parseHls, pickVariant, probeHls, segmentStart } from '../../src/detect/hls-probe';

it("keeps the reason of a reader that comes from another bundle, with another copy of the error's class", async () => {
  vi.resetModules();
  const other = await import('../../src/shared/contracts');
  expect(other.ClipError).not.toBe(ClipError);
  const reader = async (url: RequestInfo | URL) => {
    if (String(url).includes('blocked')) throw new other.ClipError('blocked');
    return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nhttps://blocked.test/index.m3u8\n');
  };
  await expect(probeHls('https://cdn.test/master.m3u8', reader as typeof fetch)).rejects.toMatchObject({ code: 'blocked' });
});

const BASE = 'https://cdn.example.com/vod/abc/master.m3u8?token=x1';

it('reads a long line of attributes in a moment, whatever it holds', () => {
  const start = performance.now();
  for (const line of ['A'.repeat(400_000), ' '.repeat(400_000), 'A '.repeat(200_000), 'A="'.repeat(130_000)]) parseAttributes(line);
  expect(performance.now() - start).toBeLessThan(2000);
  expect(Object.fromEntries(parseAttributes('BANDWIDTH=8,CODECS="a,b", NAME = "x" ,RESOLUTION=1x2'))).toMatchObject({ BANDWIDTH: '8', CODECS: 'a,b', NAME: 'x', RESOLUTION: '1x2' });
});

const TS_VOD = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:4.000000,
seg000.ts
#EXTINF:4.000000,
seg001.ts
#EXTINF:3.960000,
seg002.ts
#EXT-X-ENDLIST
`;

const FMP4_VOD = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
seg000.m4s
#EXTINF:4.0,
seg001.m4s
#EXT-X-ENDLIST
`;

const MASTER = `#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=426x240,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"
v240/index.m3u8?sig=a
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"
v720/index.m3u8?sig=b
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"
v360/index.m3u8?sig=c
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=80000,RESOLUTION=1920x1080,URI="iframe.m3u8"
`;

const LIVE = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:1520
#EXT-X-PROGRAM-DATE-TIME:2026-12-08T18:00:00.000Z
#EXTINF:2.002,
https://edge.example.com/live/1520.ts
#EXTINF:2.002,
https://edge.example.com/live/1521.ts
#EXTINF:2.002,
https://edge.example.com/live/1522.ts
`;

const withKey = (keyLine: string): string => TS_VOD.replace('#EXT-X-PLAYLIST-TYPE:VOD\n', `#EXT-X-PLAYLIST-TYPE:VOD\n${keyLine}\n`);

describe('parseAttributes', () => {
  it('handles quoted commas, hex and odd case', () => {
    const a = parseAttributes('METHOD=AES-128,URI="https://k.example/key?a=1,b=2",IV=0x00000000000000000000000000000001,keyformat="identity"');
    expect(a.get('METHOD')).toBe('AES-128');
    expect(a.get('URI')).toBe('https://k.example/key?a=1,b=2');
    expect(a.get('IV')).toBe('0x00000000000000000000000000000001');
    expect(a.get('KEYFORMAT')).toBe('identity');
  });
});

describe('parseHls', () => {
  it('reads a TS VOD media playlist', () => {
    const p = parseHls(TS_VOD, BASE);
    expect(p.isMaster).toBe(false);
    expect(p.live).toBe(false);
    expect(p.protected).toBe(false);
    expect(p.segments).toEqual([0, 4, 8, 11.96]);
    expect(p.duration).toBe(11.96);
    expect(p.heights).toEqual([]);
  });

  it('reads an fMP4 playlist with EXT-X-MAP', () => {
    const p = parseHls(FMP4_VOD, BASE);
    expect(p.segments).toEqual([0, 4, 8]);
    expect(p.duration).toBe(8);
    expect(p.live).toBe(false);
  });

  it('reads a master with 3 variants and an audio group', () => {
    const p = parseHls(MASTER, BASE);
    expect(p.isMaster).toBe(true);
    expect(p.heights).toEqual([720, 360, 240]);
    expect(p.variants).toEqual([
      { url: 'https://cdn.example.com/vod/abc/v240/index.m3u8?sig=a', height: 240, bandwidth: 400000 },
      { url: 'https://cdn.example.com/vod/abc/v720/index.m3u8?sig=b', height: 720, bandwidth: 2500000 },
      { url: 'https://cdn.example.com/vod/abc/v360/index.m3u8?sig=c', height: 360, bandwidth: 900000 },
    ]);
    expect(p.segments).toEqual([]);
    expect(p.live).toBe(false);
    expect(p.protected).toBe(false);
  });

  it('lists a master\'s audio and I-frame renditions as parts, not variants', () => {
    expect(parseHls(MASTER, BASE).parts).toEqual([
      'https://cdn.example.com/vod/abc/audio/index.m3u8',
      'https://cdn.example.com/vod/abc/iframe.m3u8',
    ]);
    const video = MASTER.replace('TYPE=AUDIO', 'TYPE=VIDEO');
    expect(parseHls(video, BASE).parts).toEqual(['https://cdn.example.com/vod/abc/iframe.m3u8']);
    expect(parseHls(TS_VOD, BASE).parts).toEqual([]);
  });

  it('dedupes heights and tolerates a missing RESOLUTION', () => {
    const text = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=100000
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360
a.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=950000,RESOLUTION=600x360
b.m3u8
`;
    const p = parseHls(text, BASE);
    expect(p.heights).toEqual([360]);
    expect(p.variants).toHaveLength(3);
  });

  it('marks a playlist without ENDLIST or VOD type as live', () => {
    const p = parseHls(LIVE, BASE);
    expect(p.live).toBe(true);
    expect(p.segments).toEqual([0, 2.002, 4.004, 6.006]);
  });

  it('treats PLAYLIST-TYPE:VOD without ENDLIST as not live', () => {
    expect(parseHls(TS_VOD.replace('#EXT-X-ENDLIST\n', ''), BASE).live).toBe(false);
  });

  it('copes with BOM and CRLF', () => {
    const p = parseHls('﻿' + TS_VOD.replace(/\n/g, '\r\n'), BASE);
    expect(p.duration).toBe(11.96);
    expect(p.live).toBe(false);
  });

  it('resolves relative variant URIs against a base with a query string', () => {
    const text = '#EXTM3U\r\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\r\n../hi/prog.m3u8?x=1&y=2\r\n';
    expect(parseHls(text, BASE).variants.map((v) => v.url)).toEqual(['https://cdn.example.com/vod/hi/prog.m3u8?x=1&y=2']);
  });

  it('rejects text that is not a playlist', () => {
    expect(() => parseHls('<html>nope</html>', BASE)).toThrowError(ClipError);
    expect(() => parseHls('', BASE)).toThrowError(ClipError);
  });

  it('keeps at most MAX_SEGMENT_MARKS boundaries, ascending, ending at the total', () => {
    let text = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n';
    for (let i = 0; i < 43200; i++) text += `#EXTINF:2.0,\ns${i}.ts\n`;
    text += '#EXT-X-ENDLIST\n';
    const p = parseHls(text, BASE);
    expect(p.segments.length).toBeLessThanOrEqual(MAX_SEGMENT_MARKS);
    expect(p.segments.length).toBeGreaterThan(MAX_SEGMENT_MARKS / 2);
    expect(p.segments[0]).toBe(0);
    expect(p.segments[p.segments.length - 1]).toBe(86400);
    expect(p.duration).toBe(86400);
    for (let i = 1; i < p.segments.length; i++) expect(p.segments[i]!).toBeGreaterThan(p.segments[i - 1]!);
    // Thinning is for drawing only: the segment count and every boundary stay.
    expect(p.endSequence).toBe(43200);
    expect(p.bounds).toHaveLength(43201);
  });

  it('names the segment after the last one listed by its media sequence number', () => {
    expect(parseHls(LIVE, BASE)).toMatchObject({ firstSequence: 1520, endSequence: 1523 });
    expect(parseHls(TS_VOD, BASE).endSequence).toBe(3);
    // No EXT-X-MEDIA-SEQUENCE: the first segment is 0.
    expect(parseHls(FMP4_VOD, BASE)).toMatchObject({ firstSequence: 0, endSequence: 2 });
    expect(parseHls(MASTER, BASE)).toMatchObject({ endSequence: 0, bounds: [] });
  });

  it('knows where recordings are joined, but not at its very start', () => {
    const text = '#EXTM3U\n#EXT-X-DISCONTINUITY\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:3.5,\nad.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:4,\nc.ts\n#EXT-X-ENDLIST\n';
    expect(parseHls(text, BASE).joins).toEqual([8, 11.5]);
    expect(parseHls(TS_VOD, BASE).joins).toEqual([]);
  });

  describe('protection', () => {
    it('METHOD=NONE is not protected', () => {
      expect(parseHls(withKey('#EXT-X-KEY:METHOD=NONE'), BASE).protected).toBe(false);
    });

    it.each([
      ['#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000000'],
      ['#EXT-X-KEY:METHOD=AES-128,URI="key.bin",KEYFORMAT="identity"'],
      ['#EXT-X-KEY:URI="key.bin"'],
      ['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"'],
      ['#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:text/plain;base64,AAAA",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",KEYFORMATVERSIONS="1"'],
      ['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"'],
      ['#EXT-X-KEY:METHOD=ISO-23001-7,URI="data:text/plain;base64,AAAA",KEYFORMAT="com.microsoft.playready"'],
      ['#EXT-X-KEY:METHOD=AES-128,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"'],
    ])('%s is protected', (line) => {
      expect(parseHls(withKey(line), BASE).protected).toBe(true);
    });

    it('sees an EXT-X-SESSION-KEY in a master', () => {
      const text = MASTER.replace(
        '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"',
      );
      expect(parseHls(text, BASE).protected).toBe(true);
    });
  });
});

function fakeFetch(map: Record<string, string | (() => never)>): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const body = map[url];
    if (body === undefined) return new Response('missing', { status: 404 });
    if (typeof body === 'function') body();
    const res = new Response(body as string, { status: 200 });
    Object.defineProperty(res, 'url', { value: url });
    return res;
  }) as typeof fetch & { calls: string[] };
  fn.calls = calls;
  return fn;
}

describe('segmentStart', () => {
  const live = parseHls(LIVE, BASE);

  it('is the boundary a listed segment starts at, the end for the segment after the last', () => {
    expect(segmentStart(live, 1520)).toBe(0);
    expect(segmentStart(live, 1522)).toBe(4.004);
    expect(segmentStart(live, 1523)).toBe(6.006);
  });

  it('is estimated from the nearest segment outside the list', () => {
    expect(segmentStart(live, 1518)).toBeCloseTo(-4.004, 9);
    expect(segmentStart(live, 1525)).toBeCloseTo(10.01, 9);
  });

  it('is null for a playlist without segments', () => {
    expect(segmentStart(parseHls(MASTER, BASE), 0)).toBeNull();
    expect(segmentStart(parseHls('#EXTM3U\n#EXT-X-TARGETDURATION:2\n', BASE), 0)).toBeNull();
  });
});

describe('pickVariant', () => {
  const v = (url: string, height: number, bandwidth: number) => ({ url, height, bandwidth });
  const list = [v('a', 360, 900), v('b', 720, 2500), v('c', 720, 3000), v('d', 240, 400), v('e', 720, 3000)];

  it('takes the tallest at or under the limit, then the highest bandwidth, then the first listed, like the engine', () => {
    expect(pickVariant(list)?.url).toBe('c');
    expect(pickVariant(list, 1080)?.url).toBe('c');
    expect(pickVariant(list, 719)?.url).toBe('a');
    expect(pickVariant(list, 240)?.url).toBe('d');
  });

  it('takes the shortest when none is at or under the limit, and nothing from an empty list', () => {
    expect(pickVariant(list, 100)?.url).toBe('d');
    expect(pickVariant([])).toBeUndefined();
  });
});

describe('probeHls', () => {
  afterEach(() => vi.unstubAllGlobals());

  const V720 = 'https://cdn.example.com/vod/abc/v720/index.m3u8?sig=b';
  const V360 = 'https://cdn.example.com/vod/abc/v360/index.m3u8?sig=c';

  it('fills a master probe from the variant the engine copies by default, the tallest', async () => {
    const f = fakeFetch({ [BASE]: MASTER, [V720]: TS_VOD });
    const p = await probeHls(BASE, f);
    expect(f.calls).toEqual([BASE, V720]);
    expect(p).toEqual({
      isMaster: true,
      live: false,
      heights: [720, 360, 240],
      protected: false,
      segments: [0, 4, 8, 11.96],
      duration: 11.96,
      endSequence: 3,
    });
    expect(p).not.toHaveProperty('variants');
  });

  it('reads the variant the engine copies for a height limit, so live times line up with it', async () => {
    const f = fakeFetch({ [BASE]: MASTER, [V360]: LIVE });
    const p = await probeHls(BASE, f, undefined, 480);
    expect(f.calls).toEqual([BASE, V360]);
    expect(p.live).toBe(true);
    expect(p.segments).toEqual([0, 2.002, 4.004, 6.006]);
    expect(p.endSequence).toBe(1523);
  });

  it('reports protection found only in the media playlist', async () => {
    const f = fakeFetch({
      [BASE]: MASTER,
      [V720]: withKey('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"'),
    });
    expect((await probeHls(BASE, f)).protected).toBe(true);
  });

  it('reports a protected master without reading a variant, even one that would fail', async () => {
    const master = MASTER.replace('#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"');
    const f = fakeFetch({ [BASE]: master }); // every variant answers 404
    expect((await probeHls(BASE, f)).protected).toBe(true);
    expect(f.calls).toEqual([BASE]);
  });

  it('returns a media playlist probe with one fetch', async () => {
    const f = fakeFetch({ 'https://edge.example.com/live/index.m3u8': LIVE });
    const p = await probeHls('https://edge.example.com/live/index.m3u8', f);
    expect(f.calls).toHaveLength(1);
    expect(p.live).toBe(true);
    expect(p.endSequence).toBe(1523);
    // Parser internals stay out of the probe.
    expect(p).not.toHaveProperty('bounds');
    expect(p).not.toHaveProperty('joins');
    expect(p).not.toHaveProperty('firstSequence');
  });

  it('maps a cross-origin TypeError to cors', async () => {
    vi.stubGlobal('location', { origin: 'https://site.example', href: 'https://site.example/watch' });
    const f = fakeFetch({ [BASE]: () => { throw new TypeError('Failed to fetch'); } });
    await expect(probeHls(BASE, f)).rejects.toMatchObject({ code: 'cors' });
  });

  it('maps a same-origin TypeError to network', async () => {
    vi.stubGlobal('location', { origin: 'https://cdn.example.com', href: 'https://cdn.example.com/watch' });
    const f = fakeFetch({ [BASE]: () => { throw new TypeError('Failed to fetch'); } });
    await expect(probeHls(BASE, f)).rejects.toMatchObject({ code: 'network' });
  });

  it('maps an HTTP error to network', async () => {
    await expect(probeHls(BASE, fakeFetch({}))).rejects.toMatchObject({ code: 'network' });
  });

  it('maps an abort to cancelled', async () => {
    const ac = new AbortController();
    ac.abort();
    const f = (async () => { throw new DOMException('aborted', 'AbortError'); }) as unknown as typeof fetch;
    await expect(probeHls(BASE, f, ac.signal)).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('refuses to read more than 2 MB', async () => {
    const big = '#EXTM3U\n' + '#EXT-X-DISCONTINUITY\n'.repeat(Math.ceil(MAX_PLAYLIST_BYTES / 20) + 10);
    await expect(probeHls(BASE, fakeFetch({ [BASE]: big }))).rejects.toMatchObject({ code: 'too-large' });
  });

  it('passes the signal and leaves credentials at the default', async () => {
    const seen: (RequestInit | undefined)[] = [];
    const f = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init);
      return new Response(TS_VOD);
    }) as typeof fetch;
    const ac = new AbortController();
    await probeHls(BASE, f, ac.signal);
    expect(seen[0]?.signal).toBe(ac.signal);
    expect(seen[0]?.credentials).toBeUndefined();
  });
});
