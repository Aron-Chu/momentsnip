// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { SourceCandidate } from '../../src/shared/contracts';
import { chooseHls, classifyUrl, fastSource, findSources, type SourceDeps } from '../../src/detect/sources';
import { parseHls } from '../../src/detect/hls-probe';

const BASE = 'https://site.example/watch/42';

function video(currentSrc: string, sources: { src: string; type?: string }[] = []): HTMLVideoElement {
  const v = document.createElement('video');
  for (const s of sources) {
    const el = document.createElement('source');
    el.setAttribute('src', s.src);
    if (s.type) el.type = s.type;
    v.appendChild(el);
  }
  Object.defineProperty(v, 'currentSrc', { value: currentSrc });
  return v;
}

function deps(over: Partial<SourceDeps> = {}): SourceDeps {
  return { resources: [], registry: [], baseUrl: BASE, ...over };
}

const reg = (url: string, contentType?: string): SourceCandidate => ({
  url, kind: 'unknown', from: 'registry', score: 0, ...(contentType ? { contentType } : {}),
});

describe('classifyUrl', () => {
  it.each([
    ['https://a.example/v/master.m3u8?token=1', undefined, 'hls'],
    ['https://a.example/live/stream', 'application/vnd.apple.mpegurl', 'hls'],
    ['https://a.example/live/stream', 'application/x-mpegURL; charset=utf-8', 'hls'],
    ['https://a.example/clip.mp4', undefined, 'mp4'],
    ['https://a.example/clip.M4V#t=3', undefined, 'mp4'],
    ['https://a.example/clip.mov', undefined, 'mp4'],
    ['https://a.example/get?id=9', 'video/quicktime', 'mp4'],
    ['https://a.example/manifest.mpd', undefined, 'dash'],
    ['https://a.example/x', 'application/dash+xml', 'dash'],
    ['https://a.example/seg001.ts', undefined, 'unknown'],
    ['https://a.example/chunk-5.m4s', undefined, 'unknown'],
    ['https://a.example/audio.aac', undefined, 'unknown'],
    ['https://a.example/v1/init.mp4', undefined, 'unknown'],
    ['https://a.example/thumb.jpg', undefined, 'unknown'],
    ['https://a.example/subs.vtt', undefined, 'unknown'],
    ['https://a.example/seg-7', 'video/mp2t', 'unknown'],
    ['https://a.example/page', undefined, 'unknown'],
  ])('%s (%s) -> %s', (url, ct, kind) => {
    expect(classifyUrl(url, ct)).toBe(kind);
  });
});

describe('findSources', () => {
  it('copies the element\'s own MP4 even when its name looks like a segment; requests keep the segment rule', () => {
    const out = findSources(video('https://cdn.example/news/segment-news.mp4'), deps());
    expect(out[0]).toMatchObject({ kind: 'mp4', from: 'currentSrc' });
    expect(fastSource(out)).toEqual({ url: 'https://cdn.example/news/segment-news.mp4', kind: 'mp4' });
    expect(classifyUrl('https://cdn.example/news/segment-news.mp4', 'video/mp4')).toBe('unknown');
    const blob = findSources(video('blob:https://site.example/1'), deps({ registry: [reg('https://cdn.example/v/seg-1.mp4', 'video/mp4')] }));
    expect(blob).toEqual([]);
  });

  it('lets a direct mp4 currentSrc win outright', () => {
    const out = findSources(
      video('https://cdn.example/movie.mp4'),
      deps({ registry: [reg('https://cdn.example/other/master.m3u8')], resources: [{ name: 'https://cdn.example/x/master.m3u8' }] }),
    );
    expect(out[0]).toMatchObject({ url: 'https://cdn.example/movie.mp4', kind: 'mp4', from: 'currentSrc' });
    expect(fastSource(out)).toEqual({ url: 'https://cdn.example/movie.mp4', kind: 'mp4' });
  });

  it('lets a direct hls currentSrc win outright', () => {
    const out = findSources(video('https://cdn.example/a/index.m3u8'), deps({ registry: [reg('https://cdn.example/b/master.m3u8')] }));
    expect(out[0]?.from).toBe('currentSrc');
    expect(out[0]?.kind).toBe('hls');
  });

  it('returns [] for a blob: player when nothing fetchable is found', () => {
    const out = findSources(
      video('blob:https://site.example/1234-5678'),
      deps({ resources: [{ name: 'https://site.example/app.js', initiatorType: 'script' }, { name: 'https://cdn.example/s/seg1.ts' }] }),
    );
    expect(out).toEqual([]);
    expect(fastSource(out)).toBeNull();
  });

  it('never returns blob:, data: or mediastream URLs', () => {
    const out = findSources(video('data:video/mp4;base64,AAAA', [{ src: 'blob:https://x/1' }]), deps());
    expect(out).toEqual([]);
  });

  it('finds an MSE player source from resource timing', () => {
    const out = findSources(
      video('blob:https://site.example/abcd'),
      deps({
        resources: [
          { name: 'https://cdn.example/v/master.m3u8?sig=1', initiatorType: 'xmlhttprequest' },
          { name: 'https://cdn.example/v/720p/media.m3u8?sig=1', initiatorType: 'xmlhttprequest' },
          { name: 'https://cdn.example/v/720p/seg0.ts', initiatorType: 'xmlhttprequest' },
          { name: 'https://cdn.example/poster.jpg', initiatorType: 'img' },
        ],
      }),
    );
    expect(out.map((c) => c.url)).toEqual(['https://cdn.example/v/master.m3u8?sig=1', 'https://cdn.example/v/720p/media.m3u8?sig=1']);
    expect(out.every((c) => c.from === 'resource-timing')).toBe(true);
    expect(fastSource(out)).toEqual({ url: 'https://cdn.example/v/master.m3u8?sig=1', kind: 'hls' });
  });

  it('does not go by the type the browser reports: only by the address, or what Chrome saw', () => {
    const resources = [{ name: 'https://cdn.example/play?id=7', initiatorType: 'fetch', contentType: 'application/vnd.apple.mpegurl' }];
    expect(findSources(video('blob:https://site.example/abcd'), deps({ resources }))).toEqual([]);
  });

  it('prefers the first-requested playlist when no name says master', () => {
    const out = findSources(
      video('blob:https://site.example/abcd'),
      deps({ resources: [{ name: 'https://cdn.example/v/a.m3u8' }, { name: 'https://cdn.example/v/b.m3u8' }] }),
    );
    expect(out[0]?.url).toBe('https://cdn.example/v/a.m3u8');
  });

  it('ranks registry entries above resource-timing guesses', () => {
    const out = findSources(
      video('blob:https://site.example/abcd'),
      deps({
        resources: [{ name: 'https://cdn.example/rt/master.m3u8' }],
        registry: [reg('https://cdn.example/reg/stream', 'application/vnd.apple.mpegurl')],
      }),
    );
    expect(out[0]).toMatchObject({ url: 'https://cdn.example/reg/stream', from: 'registry', kind: 'hls', contentType: 'application/vnd.apple.mpegurl' });
    expect(out[1]?.from).toBe('resource-timing');
  });

  it('breaks ties by recency', () => {
    const out = findSources(
      video('blob:https://site.example/abcd'),
      deps({ resources: [{ name: 'https://cdn.example/old.mp4' }, { name: 'https://cdn.example/new.mp4' }] }),
    );
    expect(out[0]?.url).toBe('https://cdn.example/new.mp4');
  });

  it('dedupes by URL without the fragment, keeping the best origin', () => {
    const out = findSources(
      video('https://cdn.example/movie.mp4#t=5'),
      deps({ resources: [{ name: 'https://cdn.example/movie.mp4', initiatorType: 'video' }] }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ url: 'https://cdn.example/movie.mp4', from: 'currentSrc' });
  });

  it('takes the kind of an extension-less currentSrc from the registry content type and copies it fast', () => {
    const url = 'https://cdn.example/media/12345?sig=abc';
    const out = findSources(video(url), deps({ registry: [reg(url, 'video/mp4')] }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ url, kind: 'mp4', from: 'currentSrc', contentType: 'video/mp4' });
    expect(out[0]!.score).toBeGreaterThanOrEqual(1000);
    expect(fastSource(out)).toEqual({ url, kind: 'mp4' });
    // Without a content type it stays unknown: nothing to copy.
    const bare = findSources(video(url), deps());
    expect(bare[0]).toMatchObject({ kind: 'unknown' });
    expect(fastSource(bare)).toBeNull();
    // The same through a <source type> whose src is the playing currentSrc.
    const tagged = findSources(video(url, [{ src: url, type: 'video/mp4' }]), deps());
    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toMatchObject({ url, kind: 'mp4', from: 'currentSrc' });
    expect(fastSource(tagged)).toEqual({ url, kind: 'mp4' });
    // A DASH content type makes it dash: the controller reads that manifest before it is used.
    expect(fastSource(findSources(video(url), deps({ registry: [reg(url, 'application/dash+xml')] })))).toEqual({ url, kind: 'dash' });
  });

  it('reads <source> children with their type and resolves relative URLs', () => {
    const out = findSources(
      video('', [
        { src: '/media/stream?id=3', type: 'application/x-mpegURL' },
        { src: 'fallback.webm', type: 'video/webm' },
      ]),
      deps(),
    );
    expect(out[0]).toMatchObject({ url: 'https://site.example/media/stream?id=3', kind: 'hls', from: 'source-tag', contentType: 'application/x-mpegURL' });
    expect(out[1]).toMatchObject({ url: 'https://site.example/watch/fallback.webm', kind: 'mp4', contentType: 'video/webm' });
  });

  it('gives a DASH manifest as one, and nothing for an unknown best candidate', () => {
    const out = findSources(video('blob:https://x/1'), deps({ resources: [{ name: 'https://cdn.example/m/manifest.mpd' }] }));
    expect(fastSource(out)).toEqual({ url: 'https://cdn.example/m/manifest.mpd', kind: 'dash' });
    expect(fastSource([])).toBeNull();
  });
});

describe('hero loop beside the player (P03)', () => {
  it('skips a request that another video on the page is playing', () => {
    const resources = [{ name: 'https://cdn.example/hero-loop.mp4', initiatorType: 'fetch' }];
    expect(fastSource(findSources(video('blob:https://site.example/1'), deps({ resources })))).toEqual({ url: 'https://cdn.example/hero-loop.mp4', kind: 'mp4' });
    const out = findSources(video('blob:https://site.example/1'), deps({ resources, taken: ['https://cdn.example/hero-loop.mp4#t=0'] }));
    expect(fastSource(out)).toBeNull();
    // Loaded by a media element, so not what a script feeds this player.
    const played = [{ name: 'https://cdn.example/hero-loop.mp4', initiatorType: 'video' }];
    expect(findSources(video('blob:https://site.example/1'), deps({ resources: played }))).toEqual([]);
    // The element's own source is never someone else's.
    const own = findSources(video('https://cdn.example/hero-loop.mp4'), deps({ taken: ['https://cdn.example/hero-loop.mp4'] }));
    expect(fastSource(own)).toEqual({ url: 'https://cdn.example/hero-loop.mp4', kind: 'mp4' });
  });
});

describe('chooseHls (P02)', () => {
  const V = 'https://cdn.example/v/';
  const master = parseHls(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO="a"
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="a"
720p/index.m3u8
`, `${V}master.m3u8`);
  const vod = (seconds: number) => parseHls(`#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:${seconds},\ns.ts\n#EXT-X-ENDLIST\n`, `${V}x.m3u8`);
  const liveList = parseHls('#EXTM3U\n#EXTINF:2,\ns.ts\n', `${V}x.m3u8`);
  const film = { live: false, duration: 120 };

  /** What copying from `urls` would take, when the page asked for `seen` (oldest first). */
  const choose = (urls: string[], read: Parameters<typeof chooseHls>[1], seen: string[] = [], video = film): string | null =>
    urls[chooseHls(urls, read, video, seen)] ?? null;
  // What a master is read as: with the length of the variant that would be copied.
  const whole = { ...master, duration: 120 };
  const own = (dir: string, seconds = 120) =>
    parseHls(`#EXTM3U\n#EXTINF:${seconds / 2},\na.ts\n#EXTINF:${seconds / 2},\nb.ts\n#EXT-X-ENDLIST\n`, `${V}${dir}/x.m3u8`);

  it('takes the master over its variants and its audio rendition, whatever the order', () => {
    const audio = `${V}audio/index.m3u8`;
    const low = `${V}360p/index.m3u8?t=1`;
    expect(choose([audio, low, `${V}master.m3u8`], [vod(120), vod(120), whole])).toBe(`${V}master.m3u8`);
    expect(choose([`${V}master.m3u8`, low, audio], [whole, vod(120), vod(120)])).toBe(`${V}master.m3u8`);
  });

  it('never returns a rendition a read playlist lists as a part', () => {
    const audio = `${V}audio/index.m3u8`;
    expect(choose([audio, `${V}y.m3u8`], [vod(120), { ...vod(120), parts: [audio] }])).toBe(`${V}y.m3u8`);
    expect(choose([audio], [{ ...vod(120), parts: [audio] }])).toBeNull();
  });

  it('passes over an ad: only a playlist as long, or as live, as the video counts', () => {
    const ad = 'https://ads.example/ad/a.m3u8';
    const main = `${V}main.m3u8`;
    expect(choose([ad, main], [vod(15), vod(120)])).toBe(main);
    expect(choose([ad, main], [{ ...master, duration: 15 }, vod(120)])).toBe(main);
    expect(choose([ad, main], [vod(15), liveList], [], { live: true, duration: Infinity })).toBe(main);
    expect(choose([ad, main], [vod(15), vod(60)])).toBeNull();
  });

  it('leaves playlists that cannot be read in the given order, after any that fits', () => {
    expect(choose([`${V}a.m3u8`, `${V}b.m3u8`], [null, null])).toBe(`${V}a.m3u8`);
    expect(choose([`${V}a.m3u8`, `${V}b.m3u8`], [null, vod(120)])).toBe(`${V}b.m3u8`);
  });

  it('takes none of several that fit when nothing tells them apart, not even another query of one address', () => {
    expect(choose([`${V}one.m3u8`, `${V}two.m3u8`], [own('one'), own('two')])).toBeNull();
    expect(choose([`${V}w.m3u8?id=1`, `${V}w.m3u8?id=2`], [own('one'), own('two')])).toBeNull();
    expect(choose([`${V}one.m3u8`, `${V}two.m3u8`], [own('one'), own('two')], [`${V}logo.png`])).toBeNull();
    // Live: nothing measures them against the player at all.
    expect(choose([`${V}one.m3u8`, `${V}two.m3u8`], [liveList, liveList], [], { live: true, duration: Infinity })).toBeNull();
  });

  it('of several that fit, takes the one whose segments the page asked for last', () => {
    const urls = [`${V}one.m3u8`, `${V}two.m3u8`];
    const read = [own('one'), own('two')];
    expect(choose(urls, read, [`${V}one/a.ts`, `${V}two/a.ts`])).toBe(urls[1]);
    expect(choose(urls, read, [`${V}two/a.ts`, `${V}one/a.ts`, `${V}logo.png`])).toBe(urls[0]);
    expect(choose(urls, read, [`${V}one/a.ts`])).toBe(urls[0]);
    // The same segments: one video under two addresses.
    expect(choose([`${V}w.m3u8?sig=b`, `${V}w.m3u8?sig=a`], [own('one'), own('one')], [`${V}one/a.ts`])).toBe(`${V}w.m3u8?sig=b`);
  });

  it('does not take the variant of one video for that of another with a different query', () => {
    const listing = parseHls('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8?id=1\n', `${V}m.m3u8?id=1`);
    const urls = [`${V}m.m3u8?id=1`, `${V}v.m3u8?id=2`];
    const read = [{ ...listing, duration: 120 }, own('two')];
    expect(choose(urls, read)).toBeNull();
    expect(choose(urls, read, [`${V}v.m3u8?id=1`, `${V}two/a.ts`])).toBe(urls[1]);
  });
});
