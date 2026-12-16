// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { SourceCandidate } from '../../src/shared/contracts';
import { classifyUrl, fastSource, findSources, type SourceDeps } from '../../src/detect/sources';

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
    // Without a content type it stays unknown and records.
    const bare = findSources(video(url), deps());
    expect(bare[0]).toMatchObject({ kind: 'unknown' });
    expect(fastSource(bare)).toBeNull();
    // The same through a <source type> whose src is the playing currentSrc.
    const tagged = findSources(video(url, [{ src: url, type: 'video/mp4' }]), deps());
    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toMatchObject({ url, kind: 'mp4', from: 'currentSrc' });
    expect(fastSource(tagged)).toEqual({ url, kind: 'mp4' });
    // A DASH content type makes it dash, which still records.
    expect(fastSource(findSources(video(url), deps({ registry: [reg(url, 'application/dash+xml')] })))).toBeNull();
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
    expect(out[1]).toMatchObject({ url: 'https://site.example/watch/fallback.webm', kind: 'unknown' });
  });

  it('chooses record mode for DASH or unknown best candidates', () => {
    const out = findSources(video('blob:https://x/1'), deps({ resources: [{ name: 'https://cdn.example/m/manifest.mpd' }] }));
    expect(out[0]?.kind).toBe('dash');
    expect(fastSource(out)).toBeNull();
    expect(fastSource([])).toBeNull();
  });
});
