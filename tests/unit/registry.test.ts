import { describe, expect, it } from 'vitest';
import { MAX_FRAMES_PER_TAB, MAX_PER_FRAME, MAX_TABS, MediaRegistry, classifyMedia } from '../../src/background/registry';

const frameIds = (r: MediaRegistry, tabId: number) => r.toJSON().find(([t]) => t === tabId)?.[1].map(([f]) => f) ?? [];
const frameList = (r: MediaRegistry, tabId: number, frameId: number) =>
  r.toJSON().find(([t]) => t === tabId)?.[1].find(([f]) => f === frameId)?.[1] ?? [];
const rec = (r: MediaRegistry, url: string, extra: Partial<Parameters<MediaRegistry['record']>[0]> = {}) =>
  r.record({ tabId: 1, frameId: 0, url, ...extra });

describe('classifyMedia', () => {
  it('classifies by content type and extension', () => {
    expect(classifyMedia('https://a.test/x', 'application/vnd.apple.mpegURL; charset=utf-8')).toBe('hls');
    expect(classifyMedia('https://a.test/x', 'application/x-mpegurl')).toBe('hls');
    expect(classifyMedia('https://a.test/x', 'application/dash+xml')).toBe('dash');
    expect(classifyMedia('https://a.test/x', 'video/mp4')).toBe('mp4');
    expect(classifyMedia('https://a.test/live/index.m3u8?token=1')).toBe('hls');
    expect(classifyMedia('https://a.test/manifest.MPD')).toBe('dash');
    expect(classifyMedia('http://a.test/v.mp4#t=3')).toBe('mp4');
  });

  it('rejects segments, other types and non-http URLs', () => {
    expect(classifyMedia('https://a.test/seg1.ts', 'video/mp2t')).toBeNull();
    expect(classifyMedia('https://a.test/seg1.m4s')).toBeNull();
    expect(classifyMedia('https://a.test/page.html', 'text/html')).toBeNull();
    expect(classifyMedia('blob:https://a.test/123', 'video/mp4')).toBeNull();
    expect(classifyMedia('data:video/mp4;base64,AAAA')).toBeNull();
    expect(classifyMedia('not a url')).toBeNull();
  });
});

describe('MediaRegistry', () => {
  it('keeps only media, newest first, as registry candidates', () => {
    const r = new MediaRegistry();
    expect(rec(r, 'https://a.test/a.mp4')).toBe(true);
    expect(rec(r, 'https://a.test/b.mp4')).toBe(true);
    expect(rec(r, 'https://a.test/style.css', { contentType: 'text/css' })).toBe(false);
    const got = r.get(1, 0);
    expect(got.map((c) => c.url)).toEqual(['https://a.test/b.mp4', 'https://a.test/a.mp4']);
    expect(got.every((c) => c.from === 'registry' && c.kind === 'mp4')).toBe(true);
    expect(got[0]!.score).toBeGreaterThan(got[1]!.score);
  });

  it('ranks kind above recency', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/master.m3u8');
    rec(r, 'https://cdn.test/v.mp4');
    rec(r, 'https://a.test/m.mpd');
    expect(r.get(1, 0).map((c) => c.kind)).toEqual(['hls', 'mp4', 'dash']);
  });

  it('dedupes by URL: a repeat keeps its place, a new content type moves it to the front', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/a.mp4');
    rec(r, 'https://a.test/b.mp4');
    expect(rec(r, 'https://a.test/a.mp4')).toBe(false);
    expect(r.get(1, 0).map((c) => c.url)).toEqual(['https://a.test/b.mp4', 'https://a.test/a.mp4']);
    expect(rec(r, 'https://a.test/a.mp4', { contentType: 'video/mp4' })).toBe(true);
    expect(r.get(1, 0).map((c) => c.url)).toEqual(['https://a.test/a.mp4', 'https://a.test/b.mp4']);
  });

  it('treats a repeat of the newest URL as no change (live playlist refresh, MP4 range request)', () => {
    const r = new MediaRegistry();
    const ct = { contentType: 'application/vnd.apple.mpegurl' };
    expect(rec(r, 'https://a.test/live.m3u8', ct)).toBe(true);
    expect(rec(r, 'https://a.test/live.m3u8', ct)).toBe(false);
    expect(rec(r, 'https://a.test/live.m3u8', ct)).toBe(false);
    expect(frameList(r, 1, 0)).toEqual([{ url: 'https://a.test/live.m3u8', kind: 'hls', contentType: ct.contentType }]);
    // A different content type is a change.
    expect(rec(r, 'https://a.test/live.m3u8', { contentType: 'application/x-mpegurl' })).toBe(true);
    expect(rec(r, 'https://cdn.test/v.mp4')).toBe(true);
  });

  it('treats alternating video and audio playlist refreshes as no change (#39)', () => {
    const r = new MediaRegistry();
    const ct = { contentType: 'application/vnd.apple.mpegurl' };
    expect(rec(r, 'https://a.test/live/video.m3u8', ct)).toBe(true);
    expect(rec(r, 'https://a.test/live/audio.m3u8', ct)).toBe(true);
    for (let i = 0; i < 4; i++) {
      expect(rec(r, 'https://a.test/live/video.m3u8', ct)).toBe(false);
      expect(rec(r, 'https://a.test/live/audio.m3u8', ct)).toBe(false);
    }
    expect(frameList(r, 1, 0).map((e) => e.url)).toEqual(['https://a.test/live/audio.m3u8', 'https://a.test/live/video.m3u8']);
  });

  it('caps frames per tab and evicts the least recently active frame', () => {
    const r = new MediaRegistry();
    for (let f = 0; f < MAX_FRAMES_PER_TAB; f++) rec(r, `https://ads.test/${f}.mp4`, { frameId: f });
    rec(r, 'https://a.test/top.mp4', { frameId: 0 }); // frame 0 becomes the most recent
    rec(r, 'https://ads.test/new.mp4', { frameId: 999 });
    expect(frameIds(r, 1)).toHaveLength(MAX_FRAMES_PER_TAB);
    expect(r.get(1, 0)).toHaveLength(2);
    expect(r.get(1, 1)).toEqual([]);
    expect(r.get(1, 999)).toHaveLength(1);
  });

  it('caps entries per frame and keeps the newest', () => {
    const r = new MediaRegistry();
    for (let i = 0; i < MAX_PER_FRAME + 5; i++) rec(r, `https://a.test/${i}.mp4`);
    const got = r.get(1, 0);
    expect(got).toHaveLength(MAX_PER_FRAME);
    expect(got[0]!.url).toBe(`https://a.test/${MAX_PER_FRAME + 4}.mp4`);
    expect(got.some((c) => c.url === 'https://a.test/0.mp4')).toBe(false);
  });

  it('caps tabs and evicts the least recently active', () => {
    const r = new MediaRegistry();
    for (let tab = 0; tab < MAX_TABS; tab++) rec(r, 'https://a.test/v.mp4', { tabId: tab });
    rec(r, 'https://a.test/v.mp4', { tabId: 0 }); // tab 0 becomes the most recent
    rec(r, 'https://a.test/v.mp4', { tabId: MAX_TABS });
    expect(r.get(0, 0)).toHaveLength(1);
    expect(r.get(1, 0)).toHaveLength(0);
    expect(r.get(MAX_TABS, 0)).toHaveLength(1);
  });

  it('a repeat that moves its tab or frame up the eviction order is a change, so the stored order follows', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/v.mp4', { tabId: 1 });
    rec(r, 'https://b.test/w.mp4', { tabId: 2 });
    expect(rec(r, 'https://a.test/v.mp4', { tabId: 1 })).toBe(true); // tab 1 is the most recent again
    expect(r.toJSON().map(([t]) => t)).toEqual([2, 1]);
    expect(rec(r, 'https://a.test/v.mp4', { tabId: 1 })).toBe(false); // nothing moved
    rec(r, 'https://a.test/f.mp4', { tabId: 1, frameId: 3 });
    expect(rec(r, 'https://a.test/v.mp4', { tabId: 1, frameId: 0 })).toBe(true);
    expect(frameIds(r, 1)).toEqual([3, 0]);
    // A segment of a known playlist is not stored, but it moves its frame up too.
    rec(r, 'https://a.test/p/index.m3u8', { tabId: 1, frameId: 3 });
    expect(rec(r, 'https://a.test/v.mp4', { tabId: 1, frameId: 0 })).toBe(true);
    expect(rec(r, 'https://a.test/p/fileSequence1.mp4', { tabId: 1, frameId: 3 })).toBe(true);
    expect(frameIds(r, 1)).toEqual([0, 3]);
    expect(rec(r, 'https://a.test/p/fileSequence2.mp4', { tabId: 1, frameId: 3 })).toBe(false);
    expect(frameList(r, 1, 3).map((e) => e.url)).toEqual(['https://a.test/p/index.m3u8', 'https://a.test/f.mp4']);
  });

  it('keeps the first tab while 40 other tabs make media requests after it', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/v.mp4', { tabId: 999 });
    for (let tab = 0; tab < 40; tab++) rec(r, 'https://a.test/v.mp4', { tabId: tab });
    expect(r.get(999, 0)).toHaveLength(1);
  });

  it('keeps frames apart and clears frames and tabs', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/top.mp4', { frameId: 0 });
    rec(r, 'https://b.test/embed.m3u8', { frameId: 7 });
    rec(r, 'https://c.test/other.mp4', { tabId: 2 });
    expect(r.get(1, 7).map((c) => c.url)).toEqual(['https://b.test/embed.m3u8']);
    expect(r.clearFrame(1, 7)).toBe(true);
    expect(r.get(1, 7)).toEqual([]);
    expect(r.get(1, 0)).toHaveLength(1);
    expect(r.clearTab(1)).toBe(true);
    expect(r.get(1, 0)).toEqual([]);
    expect(r.get(2, 0)).toHaveLength(1);
    expect(r.clearTab(1)).toBe(false);
  });

  it('rejects bad ids and oversized URLs', () => {
    const r = new MediaRegistry();
    expect(rec(r, 'https://a.test/a.mp4', { tabId: -1 })).toBe(false);
    expect(rec(r, 'https://a.test/a.mp4', { frameId: 1.5 })).toBe(false);
    expect(rec(r, 'https://a.test/' + 'x'.repeat(5000) + '.mp4')).toBe(false);
  });

  it('round-trips through a snapshot and drops junk', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/a.mp4');
    rec(r, 'https://a.test/b.m3u8', { contentType: 'application/x-mpegurl' });
    rec(r, 'https://b.test/c.mp4', { tabId: 3, frameId: 4 });
    const json = JSON.parse(JSON.stringify(r.toJSON())) as [number, [number, unknown[]][]][];
    json.find(([t]) => t === 1)![1].find(([f]) => f === 0)![1].push({ url: 'javascript:alert(1)', time: 1 }, { url: 5 }, null);
    json.push([7, [['0' as never, [{ url: 'https://x.test/x.mp4', time: 1 }]]]], 'junk' as never, [8, 'junk' as never]);
    const back = MediaRegistry.from(json);
    expect(back.get(1, 0)).toEqual(r.get(1, 0));
    expect(back.get(3, 4)).toEqual(r.get(3, 4));
    expect(back.toJSON().map(([t]) => t)).toEqual([1, 3]);
    expect(MediaRegistry.from(null).toJSON()).toEqual([]);
    expect(MediaRegistry.from('nope').toJSON()).toEqual([]);
    expect(MediaRegistry.from({ 1: { 0: [{ url: 'https://a.test/a.mp4', time: 1 }] } }).toJSON()).toEqual([]);
  });

  it('keeps how long the file was that a player opened, until the player opens another one there', () => {
    const r = new MediaRegistry(), url = 'https://a.test/v.mp4';
    const size = () => r.get(1, 0).find((c) => c.url === url)?.size;
    rec(r, url);
    expect(size()).toBeUndefined();
    expect(rec(r, url, { size: 1000 })).toBe(true);
    expect(rec(r, url, { size: 1000 })).toBe(false);
    // Another read of it, such as a script's, does not say.
    expect(rec(r, url)).toBe(false);
    rec(r, url, { contentType: 'video/mp4' });
    expect(size()).toBe(1000);
    expect(rec(r, url, { contentType: 'video/mp4', size: 2000 })).toBe(true);
    expect(size()).toBe(2000);
    expect(MediaRegistry.from(JSON.parse(JSON.stringify(r.toJSON()))).get(1, 0)).toEqual(r.get(1, 0));
  });

  it('stores url, kind and content type only when that is all there is, and restores an older snapshot that also has a time', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/v.mp4', { contentType: 'video/mp4' });
    expect(frameList(r, 1, 0)).toEqual([{ url: 'https://a.test/v.mp4', kind: 'mp4', contentType: 'video/mp4' }]);
    const old = [[1, [[0, [{ url: 'https://a.test/v.mp4', kind: 'mp4', contentType: 'video/mp4', time: 1796805107168.123 }]]]]];
    expect(MediaRegistry.from(old).toJSON()).toEqual(r.toJSON());
  });

  it('ignores fMP4 segments under a known playlist folder, so they never push the playlist out', () => {
    const r = new MediaRegistry();
    expect(rec(r, 'https://cdn.test/v/master.m3u8?token=1')).toBe(true);
    expect(rec(r, 'https://cdn.test/v/720p/prog_index.m3u8')).toBe(true);
    for (let i = 0; i < MAX_PER_FRAME + 10; i++) {
      expect(rec(r, `https://cdn.test/v/720p/fileSequence${i}.mp4`)).toBe(false);
    }
    expect(r.get(1, 0).map((c) => c.url)).toEqual(['https://cdn.test/v/720p/prog_index.m3u8', 'https://cdn.test/v/master.m3u8?token=1']);
    // A segment in another frame is not this frame's playlist.
    expect(rec(r, 'https://cdn.test/v/720p/fileSequence0.mp4', { frameId: 3 })).toBe(true);
  });

  it('keeps a real MP4 next to a playlist at the host root', () => {
    const r = new MediaRegistry();
    expect(rec(r, 'https://cdn.x.test/live.m3u8')).toBe(true);
    expect(rec(r, 'https://cdn.x.test/v/123', { contentType: 'video/mp4' })).toBe(true);
    expect(rec(r, 'https://cdn.x.test/clip.mp4')).toBe(true);
    expect(r.get(1, 0).map((c) => c.kind)).toEqual(['hls', 'mp4', 'mp4']);
    // A playlist one folder down still claims its segments.
    expect(rec(r, 'https://cdn.x.test/v/live.m3u8')).toBe(true);
    expect(rec(r, 'https://cdn.x.test/v/fileSequence1.mp4')).toBe(false);
  });

  it('keeps an MP4 on another path next to a playlist', () => {
    const r = new MediaRegistry();
    rec(r, 'https://cdn.test/live/index.m3u8');
    expect(rec(r, 'https://cdn.test/ads/promo.mp4')).toBe(true);
    expect(rec(r, 'https://other.test/live/clip.mp4')).toBe(true);
    expect(r.get(1, 0).map((c) => c.kind)).toEqual(['hls', 'mp4', 'mp4']);
  });

  it('over the cap drops the oldest MP4 before any playlist', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/p/master.m3u8');
    for (let i = 0; i < MAX_PER_FRAME + 5; i++) rec(r, `https://b.test/${i}.mp4`);
    const got = r.get(1, 0);
    expect(got).toHaveLength(MAX_PER_FRAME);
    expect(got[0]).toMatchObject({ url: 'https://a.test/p/master.m3u8', kind: 'hls' });
    expect(got.some((c) => c.url === 'https://b.test/0.mp4')).toBe(false);
    expect(got[1]!.url).toBe(`https://b.test/${MAX_PER_FRAME + 4}.mp4`);
  });

  it('keeps frame and tab recency across a snapshot round trip, so the top frame is not evicted first', () => {
    const r = new MediaRegistry();
    for (let f = 1; f < MAX_FRAMES_PER_TAB; f++) rec(r, `https://ads.test/${f}.mp4`, { frameId: f });
    rec(r, 'https://a.test/master.m3u8', { frameId: 0 }); // the top frame is the most recent
    rec(r, 'https://b.test/other.mp4', { tabId: 2 });
    rec(r, 'https://c.test/again.mp4', { tabId: 1, frameId: 0 }); // tab 1 is the most recent tab
    const back = MediaRegistry.from(JSON.parse(JSON.stringify(r.toJSON())));
    expect(back.toJSON().map(([t]) => t)).toEqual([2, 1]);
    rec(back, 'https://ads.test/new.mp4', { frameId: 999 });
    expect(back.get(1, 0).map((c) => c.url)).toContain('https://a.test/master.m3u8');
    expect(back.get(1, 1)).toEqual([]);
    expect(frameIds(back, 1)).toHaveLength(MAX_FRAMES_PER_TAB);
  });
});

describe('MediaRegistry and documents', () => {
  const A = 'A'.repeat(32);
  const B = 'B'.repeat(32);
  const urls = (r: MediaRegistry, doc?: string, frameId = 0) => r.get(1, frameId, doc).map((c) => c.url);

  it('serves a document only its own entries and those without a document id', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/old.mp4', { documentId: A });
    rec(r, 'https://a.test/any.mp4');
    rec(r, 'https://a.test/new.m3u8', { documentId: B });
    expect(urls(r, B)).toEqual(['https://a.test/new.m3u8', 'https://a.test/any.mp4']);
    expect(urls(r, A)).toEqual(['https://a.test/any.mp4', 'https://a.test/old.mp4']);
    // Without a document id (the e2e hook) every entry comes back.
    expect(urls(r)).toHaveLength(3);
    // The candidate a content script gets carries no document id.
    expect(Object.keys(r.get(1, 0, B)[0]!).sort()).toEqual(['from', 'kind', 'score', 'url']);
  });

  it('keeps the entries of a same-document navigation (pushState: the document id does not change)', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/v1.mp4', { documentId: A });
    rec(r, 'https://a.test/v2.mp4', { documentId: A });
    expect(urls(r, A)).toEqual(['https://a.test/v2.mp4', 'https://a.test/v1.mp4']);
  });

  it('gives a URL the new document requests again to that document (a reload), as a change', () => {
    const r = new MediaRegistry();
    const ct = { contentType: 'application/vnd.apple.mpegurl' };
    rec(r, 'https://a.test/other.mp4', { documentId: B });
    // A late response of the old document is recorded after the new document's load.
    expect(rec(r, 'https://a.test/p/live.m3u8', { ...ct, documentId: A })).toBe(true);
    expect(urls(r, B)).toEqual(['https://a.test/other.mp4']);
    // The new document fetches the same playlist: it gets an entry of its own.
    expect(rec(r, 'https://a.test/p/live.m3u8', { ...ct, documentId: B })).toBe(true);
    expect(urls(r, B)).toEqual(['https://a.test/p/live.m3u8', 'https://a.test/other.mp4']);
    expect(frameList(r, 1, 0).filter((e) => e.url.endsWith('live.m3u8'))).toEqual([
      { url: 'https://a.test/p/live.m3u8', kind: 'hls', contentType: ct.contentType, documentId: B },
      { url: 'https://a.test/p/live.m3u8', kind: 'hls', contentType: ct.contentType, documentId: A },
    ]);
    // Its refreshes are no change again.
    expect(rec(r, 'https://a.test/p/live.m3u8', { ...ct, documentId: B })).toBe(false);
  });

  it("a late response of the page before does not take the open page's entry for the same URL", () => {
    const r = new MediaRegistry();
    expect(rec(r, 'https://a.test/movie.mp4', { documentId: B })).toBe(true);
    expect(rec(r, 'https://a.test/movie.mp4', { documentId: A })).toBe(true);
    expect(urls(r, B)).toEqual(['https://a.test/movie.mp4']);
    expect(urls(r, A)).toEqual(['https://a.test/movie.mp4']);
    // A new content type from the same document still replaces that document's entry.
    expect(rec(r, 'https://a.test/movie.mp4', { documentId: B, contentType: 'video/mp4' })).toBe(true);
    expect(frameList(r, 1, 0).filter((e) => e.documentId === B)).toEqual([
      { url: 'https://a.test/movie.mp4', kind: 'mp4', contentType: 'video/mp4', documentId: B },
    ]);
  });

  it('lets only a playlist of the same document claim an .mp4 as its segment', () => {
    const r = new MediaRegistry();
    rec(r, 'https://cdn.test/v/master.m3u8', { documentId: A });
    expect(rec(r, 'https://cdn.test/v/seg1.mp4', { documentId: A })).toBe(false);
    expect(rec(r, 'https://cdn.test/v/clip.mp4', { documentId: B })).toBe(true);
    expect(urls(r, B)).toEqual(['https://cdn.test/v/clip.mp4']);
    // Entries without a document id behave as before.
    rec(r, 'https://cdn.test/w/master.m3u8');
    expect(rec(r, 'https://cdn.test/w/seg1.mp4')).toBe(false);
  });

  it('over the cap drops another document\'s non-playlist entries first, then the oldest non-playlist entry', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/p/master.m3u8', { documentId: A });
    rec(r, 'https://a.test/old.mp4', { documentId: A });
    for (let i = 0; i < MAX_PER_FRAME - 1; i++) rec(r, `https://b.test/${i}.mp4`, { documentId: B });
    // The other document's MP4 went first; every entry of the recording document is still there.
    expect(urls(r, A)).toEqual(['https://a.test/p/master.m3u8']);
    expect(urls(r, B)).toHaveLength(MAX_PER_FRAME - 1);
    expect(urls(r, B)).toContain('https://b.test/0.mp4');
    // With no other non-playlist entry left, the oldest non-playlist entry goes, as before.
    rec(r, 'https://b.test/q/master.m3u8', { documentId: B });
    expect(urls(r)).toHaveLength(MAX_PER_FRAME);
    expect(urls(r, B)[0]).toBe('https://b.test/q/master.m3u8');
    expect(urls(r, B)).not.toContain('https://b.test/0.mp4');
  });

  it('over the cap in a frame of playlists only, drops another document\'s playlist first', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/p/master.m3u8', { documentId: A });
    for (let i = 0; i < MAX_PER_FRAME; i++) rec(r, `https://b.test/${i}/index.m3u8`, { documentId: B });
    expect(urls(r, A)).toEqual([]);
    expect(urls(r, B)).toHaveLength(MAX_PER_FRAME);
    expect(urls(r, B)).toContain('https://b.test/0/index.m3u8');
  });

  it.each([
    ['of the page before it', { documentId: A }],
    ['without a document id', {}],
  ])('at the cap, a late response %s does not push out the open page\'s playlist', (_name, late) => {
    const r = new MediaRegistry();
    rec(r, 'https://b.test/q/master.m3u8', { documentId: B });
    for (let i = 0; i < MAX_PER_FRAME - 1; i++) rec(r, `https://b.test/${i}.mp4`, { documentId: B });
    expect(rec(r, 'https://a.test/late.mp4', late)).toBe(true);
    expect(urls(r, B)[0]).toBe('https://b.test/q/master.m3u8');
    expect(urls(r, B).filter((u) => u.startsWith('https://b.test/'))).toHaveLength(MAX_PER_FRAME - 1);
    expect(urls(r, B)).not.toContain('https://b.test/0.mp4');
  });

  it('round-trips document ids through a snapshot, drops bad ones and reads older snapshots without them', () => {
    const r = new MediaRegistry();
    rec(r, 'https://a.test/a.mp4', { documentId: A });
    rec(r, 'https://a.test/b.mp4');
    const back = MediaRegistry.from(JSON.parse(JSON.stringify(r.toJSON())));
    expect(back.toJSON()).toEqual(r.toJSON());
    expect(back.get(1, 0, B).map((c) => c.url)).toEqual(['https://a.test/b.mp4']);

    const junk = [[1, [[0, [
      { url: 'https://a.test/long.mp4', documentId: 'x'.repeat(65) },
      { url: 'https://a.test/num.mp4', documentId: 7 },
      { url: 'https://a.test/ok.mp4', documentId: 'x'.repeat(64) },
    ]]]]];
    expect(frameList(MediaRegistry.from(junk), 1, 0)).toEqual([
      { url: 'https://a.test/long.mp4', kind: 'mp4' },
      { url: 'https://a.test/num.mp4', kind: 'mp4' },
      { url: 'https://a.test/ok.mp4', kind: 'mp4', documentId: 'x'.repeat(64) },
    ]);
    const old = [[1, [[0, [{ url: 'https://a.test/v.mp4', kind: 'mp4' }]]]]];
    expect(MediaRegistry.from(old).get(1, 0, A).map((c) => c.url)).toEqual(['https://a.test/v.mp4']);
  });
});
