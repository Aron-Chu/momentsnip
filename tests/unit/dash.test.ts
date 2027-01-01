import { describe, expect, it, vi } from 'vitest';
import { ClipError } from '../../src/shared/contracts';
import { dashReader, fillTemplate, findDash, isoSeconds, parseDash, probeDash, readIndex } from '../../src/detect/dash';
import { parseHls } from '../../src/detect/hls-probe';

const URL_ = 'https://cdn.example.com/vod/abc/manifest.mpd?token=x1';
const mpd = (period: string, attrs = 'type="static" mediaPresentationDuration="PT10S"'): string =>
  `<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attrs}><Period id="0">${period}</Period></MPD>`;
const VIDEO = 'mimeType="video/mp4" codecs="avc1.64001f"';
/** One 720p track whose segments are listed by `inner`. */
const one = (inner: string): string => mpd(`<AdaptationSet ${VIDEO}><Representation id="v1" bandwidth="800" width="1280" height="720">${inner}</Representation></AdaptationSet>`);
const never = (): Promise<never> => Promise.reject(new Error('nothing to read'));

/** The media playlist of one track, and what an HLS reader makes of it. */
async function listed(text: string, n = 0): Promise<{ text: string; urls: string[]; starts: number[]; duration: number }> {
  const playlist = await [...parseDash(text, URL_).tracks.values()][n]!.playlist(never);
  const probe = parseHls(playlist, URL_);
  if (probe.isMaster) throw new Error('not a media playlist');
  return { text: playlist, urls: playlist.split('\n').filter((l) => !l.startsWith('#')), starts: probe.segments, duration: probe.duration };
}
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ClipError) return e.code;
    throw e;
  }
  return 'none';
};

describe('a manifest made to keep the reader busy', () => {
  const N = 300_000;
  it('is read or refused in a moment', () => {
    const start = performance.now();
    for (const text of [
      '<MPD>' + '<!--'.repeat(N), '<MPD>' + '<?'.repeat(N), '<MPD>' + '<'.repeat(N), '<MPD>' + '<![CDATA['.repeat(N / 4),
      '<MPD ' + 'a'.repeat(N), '<MPD ' + 'a="'.repeat(N), '<MPD ' + 'a = '.repeat(N) + '>', '<MPD ' + '"'.repeat(N) + '>', '<MPD>' + ' '.repeat(N) + 'x',
    ]) expect(codeOf(() => parseDash(text, URL_))).toBe('unsupported');
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('may name no address longer than any server takes, nor ones too long together', async () => {
    expect(codeOf(() => fillTemplate('$Number%0999999999d$', { Number: 1 }))).toBe('unsupported');
    expect(codeOf(() => fillTemplate('$RepresentationID$'.repeat(2000), { RepresentationID: 'x'.repeat(100) }))).toBe('unsupported');
    const long = one(`<SegmentTemplate media="${'a'.repeat(9000)}$Number$.m4s" timescale="1" duration="1"/>`).replace('PT10S', 'PT20000S');
    await expect(listed(long)).rejects.toMatchObject({ code: 'unsupported' });
  });

  it('is refused when one set or period lists more than any real one', () => {
    const start = performance.now();
    for (const crowd of [`<AdaptationSet ${VIDEO}>${'<Representation/>'.repeat(100_000)}</AdaptationSet>`, `<AdaptationSet ${VIDEO}/>`.repeat(30_000)]) {
      expect(codeOf(() => parseDash(mpd(crowd), URL_))).toBe('unsupported');
    }
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('a day of short segments with long signed addresses is still listed', async () => {
    const day = one(`<SegmentTemplate media="s/$Number$.m4s?sig=${'a'.repeat(1000)}" timescale="1" duration="2"/>`).replace('PT10S', 'P1D');
    expect((await listed(day)).urls.filter(Boolean)).toHaveLength(43_200);
  });

  it('comments, instructions and a document type are passed over', async () => {
    const plain = one('<SegmentTemplate media="$Number$.m4s" timescale="1" duration="5"/>');
    const dressed = plain.replace('<MPD', '<!DOCTYPE MPD><!-- <Period> > --><MPD').replace('<Period', '<?note "x" ?><Period');
    expect((await listed(dressed)).urls).toEqual((await listed(plain)).urls);
  });
});

describe('isoSeconds and fillTemplate', () => {
  it('reads durations', () => {
    expect(['PT1H2M3.5S', 'PT0.04S', 'P1DT1S', 'PT90M'].map(isoSeconds)).toEqual([3723.5, 0.04, 86401, 5400]);
    expect(isoSeconds(undefined)).toBeNaN();
    expect(isoSeconds('10')).toBeNaN();
  });

  it('fills in identifiers, widths and $$, and refuses one it does not know', () => {
    const values = { RepresentationID: 'v/1', Bandwidth: 800, Number: 7, Time: 123456 };
    expect(fillTemplate('$RepresentationID$/$Bandwidth$/s-$Number%05d$-$Time$.m4s', values)).toBe('v/1/800/s-00007-123456.m4s');
    expect(fillTemplate('$Number%01d$-$Time%03d$-$$5', values)).toBe('7-123456-$5');
    expect(codeOf(() => fillTemplate('$SubNumber$', values))).toBe('unsupported');
  });
});

describe('segments', () => {
  it('$Number$ and a fixed duration: up to the end, the last one shorter', async () => {
    const r = await listed(one('<SegmentTemplate timescale="1000" duration="4000" startNumber="5" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number%03d$.m4s"/>'));
    const at = 'https://cdn.example.com/vod/abc/v1/';
    expect(r.urls).toEqual(['005', '006', '007'].map((n) => `${at}${n}.m4s`));
    expect(r.text).toContain(`#EXT-X-MAP:URI="${at}init.mp4"\n`);
    expect(r.starts).toEqual([0, 4, 8, 10]);
    expect(r.duration).toBeCloseTo(10, 5);
  });

  it('no segment for a rounding error at the end, and endNumber counts', async () => {
    const whole = mpd(`<AdaptationSet ${VIDEO}><SegmentTemplate duration="5" media="$Number$"/><Representation id="a"/></AdaptationSet>`, 'mediaPresentationDuration="PT10.021S"');
    expect((await listed(whole)).starts).toEqual([0, 5, 10]);
    expect((await listed(one('<SegmentTemplate duration="4" endNumber="2" media="$Number$"/>'))).starts).toEqual([0, 4, 8]);
  });

  it('$Time$ and a SegmentTimeline: repeats, r="-1" up to the next entry and to the end, and a gap', async () => {
    const timeline = '<SegmentTimeline><S t="0" d="100" r="1"/><S d="200" r="-1"/><S t="600" d="50"/><S t="700" d="100" r="-1"/></SegmentTimeline>';
    const r = await listed(one(`<SegmentTemplate timescale="100" media="s$Time$">${timeline}</SegmentTemplate>`));
    expect(r.urls.map((u) => u.split('/s').pop())).toEqual(['0', '100', '200', '400', '600', '700', '800', '900']);
    // The half second without media lengthens the segment before it, so later ones keep their time.
    expect(r.starts).toEqual([0, 1, 2, 4, 6, 7, 8, 9, 10]);
    expect(r.duration).toBeCloseTo(10, 5);
  });

  it('the parts of a template may lie on several levels', async () => {
    const r = await listed(mpd(`<SegmentTemplate timescale="10"/><AdaptationSet ${VIDEO}><SegmentTemplate media="$RepresentationID$-$Number$" initialization="i"/>
      <Representation id="a" bandwidth="1"><SegmentTemplate duration="50"/></Representation></AdaptationSet>`));
    expect(r.urls.map((u) => u.split('/').pop())).toEqual(['a-1', 'a-2']);
  });

  it('a SegmentList: files and byte ranges', async () => {
    const files = await listed(one('<SegmentList duration="4"><Initialization sourceURL="i.mp4"/><SegmentURL media="1.m4s"/><SegmentURL media="2.m4s"/><SegmentURL media="3.m4s"/></SegmentList>'));
    expect(files.urls.map((u) => u.split('/').pop())).toEqual(['1.m4s', '2.m4s', '3.m4s']);
    const ranges = await listed(one('<BaseURL>v.mp4</BaseURL><SegmentList duration="5"><Initialization range="0-99"/><SegmentURL mediaRange="100-299"/><SegmentURL mediaRange="300-349"/></SegmentList>'));
    expect(ranges.text).toContain('#EXT-X-MAP:URI="https://cdn.example.com/vod/abc/v.mp4",BYTERANGE="100@0"');
    expect(ranges.text.match(/BYTERANGE:\S+/g)).toEqual(['BYTERANGE:200@100', 'BYTERANGE:50@300']);
  });

  it('BaseURL nests, absolute ones win, and an address may be escaped or CDATA', async () => {
    const text = `<ns:MPD mediaPresentationDuration="PT4S"><ns:BaseURL>https://b.example/x/</ns:BaseURL><!-- <Period/> --><ns:Period><ns:BaseURL>y/</ns:BaseURL>
      <ns:AdaptationSet mimeType='video/mp4'><ns:BaseURL><![CDATA[z/?a=1&b=2]]></ns:BaseURL><ns:Representation id="a&amp;b"><ns:SegmentTemplate duration="4" media="$RepresentationID$.m4s?k=1&amp;l=&#50;"/></ns:Representation></ns:AdaptationSet>
      <ns:AdaptationSet mimeType="audio/mp4"><ns:BaseURL>//c.example/</ns:BaseURL><ns:Representation id="s"><ns:SegmentTemplate duration="4" media="s.m4s"/></ns:Representation></ns:AdaptationSet></ns:Period></ns:MPD>`;
    expect((await listed(text)).urls).toEqual(['https://b.example/x/y/z/a&b.m4s?k=1&l=2']);
    expect((await listed(text, 1)).urls).toEqual(['https://c.example/s.m4s']);
  });

  it.each([0, 1])('a SegmentBase: the ranges of its index (version %i)', async (version) => {
    const wide = version ? 8 : 4;
    const box = Buffer.alloc(12 + 8 + 2 * wide + 4 + 2 * 12);
    box.writeUInt32BE(box.length, 0);
    box.write('sidx', 4, 'latin1');
    box[8] = version;
    box.writeUInt32BE(1000, 16);
    box.writeUInt32BE(20, 20 + 2 * wide - 4); // 20 bytes between the index and the first segment
    box.writeUInt16BE(2, 20 + 2 * wide + 2);
    [[500, 4000], [300, 2500]].forEach(([size, duration], i) => {
      box.writeUInt32BE(size!, 24 + 2 * wide + 12 * i);
      box.writeUInt32BE(duration!, 28 + 2 * wide + 12 * i);
    });
    const from = 800 + box.length + 20;
    const expected = [
      { url: 'v', range: `${from}-${from + 499}`, seconds: 4 },
      { url: 'v', range: `${from + 500}-${from + 799}`, seconds: 2.5 },
    ];
    expect(readIndex(box, 800, 'v')).toEqual(expected);
    // Another box may come first.
    expect(readIndex(Buffer.concat([Buffer.from([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]), box]), 792, 'v')).toEqual(expected);
    expect(codeOf(() => readIndex(box.subarray(0, -12), 800, 'v'))).toBe('unsupported');
    expect(codeOf(() => readIndex(Buffer.alloc(40), 800, 'v'))).toBe('unsupported');
    box.writeUInt32BE(0x80000000 + 500, 24 + 2 * wide);
    expect(codeOf(() => readIndex(box, 800, 'v'))).toBe('unsupported');
  });
});

describe('parseDash', () => {
  const list = '<SegmentTemplate duration="4" media="$RepresentationID$-$Number$"/>';
  const audio = (id: string, attrs = '', inner = ''): string =>
    `<AdaptationSet contentType="audio" mimeType="audio/mp4">${inner}${list}<Representation id="${id}" codecs="mp4a.40.2" bandwidth="128" ${attrs}/></AdaptationSet>`;
  const video = `<AdaptationSet ${VIDEO}>${list}<Representation id="hi" bandwidth="5000" width="1920" height="1080"/><Representation id="lo" bandwidth="800" width="640" height="360"/></AdaptationSet>`;

  it('makes a master playlist with every quality and the main sound', () => {
    const { master, tracks, offset } = parseDash(mpd(audio('dub', '', '<Role schemeIdUri="urn:mpeg:dash:role:2011" value="dub"/>') + video + audio('main', '', '<Role value="main"/>')), URL_);
    const probe = parseHls(master, URL_);
    if (!probe.isMaster) throw new Error('not a master');
    expect(probe.variants.map((v) => v.height)).toEqual([1080, 360]);
    expect(master).toContain('BANDWIDTH=5128,RESOLUTION=1920x1080,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"');
    expect(tracks.size).toBe(3);
    expect(offset).toBe(0);
  });

  it('leaves out trick play and a signer, and takes sound alone', () => {
    const trick = video.replace(list, '<EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="0"/>' + list);
    const sign = video.replace(list, '<Role value="sign"/>' + list);
    expect(parseDash(mpd(trick + sign + video), URL_).tracks.size).toBe(2);
    expect(parseDash(mpd(audio('a')), URL_).master).toContain('BANDWIDTH=128,CODECS="mp4a.40.2"');
  });

  it('knows how far the media\'s time lies ahead of the player\'s', () => {
    const late = mpd(video.replace('duration="4"', 'duration="400" timescale="100" presentationTimeOffset="100000"'));
    expect(parseDash(late, URL_).offset).toBe(1000);
    expect(parseDash(late.replace('<Period id="0"', '<Period start="PT2S"'), URL_).offset).toBe(998);
    expect(codeOf(() => parseDash(late.replace('</AdaptationSet>', '</AdaptationSet>' + audio('a')), URL_))).toBe('unsupported');
  });

  it.each([
    ['on the set', mpd(video.replace(list, '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>' + list))],
    ['with a prefix, on sound only', mpd(video + audio('a').replace(list, '<mpd:ContentProtection>x</mpd:ContentProtection>' + list))],
    ['live as well', mpd(video + '<ContentProtection/>', 'type="dynamic"')],
    ['in a second period', mpd(video).replace('</MPD>', '<Period><ContentProtection/></Period></MPD>')],
  ])('ContentProtection %s: drm', (_, text) => {
    expect(codeOf(() => parseDash(text, URL_))).toBe('drm');
  });

  // [what, manifest]
  it.each([
    ['live', mpd(video, 'type="dynamic"')],
    ['two periods', mpd(video).replace('</MPD>', '<Period/></MPD>')],
    ['a period kept elsewhere', mpd(video).replace('<Period', '<Period xlink:href="https://x.example/p"')],
    ['WebM', mpd(video.replaceAll('video/mp4', 'video/webm'))],
    ['WebM sound only', mpd(video + audio('a').replace('audio/mp4', 'audio/webm'))],
    ['no tracks', mpd('')],
    ['no manifest', '<html><body>Not found</body></html>'],
  ])('%s: unsupported', (_, text) => {
    expect(codeOf(() => parseDash(text, URL_))).toBe('unsupported');
  });

  it('WebM is taken only when there is no MP4 of it', () => {
    const webm = video.replaceAll('video/mp4', 'video/webm');
    expect(parseDash(mpd(webm + video), URL_).master).toBe(parseDash(mpd(video), URL_).master);
  });

  it.each([
    ['a file without an index', one('<BaseURL>v.mp4</BaseURL>')],
    ['no length', mpd(video, '')],
    ['a segment of no length', one('<SegmentTemplate media="$Number$"><SegmentTimeline><S d="0" r="5"/></SegmentTimeline></SegmentTemplate>')],
    ['a list without end', one('<SegmentTemplate media="$Number$"><SegmentTimeline><S d="1" r="999999999"/></SegmentTimeline></SegmentTemplate>')],
  ])('%s: unsupported once its segments are asked for', async (_, text) => {
    await expect(listed(text)).rejects.toMatchObject({ code: 'unsupported' });
  });
});

describe('probeDash', () => {
  const text = one('<SegmentTemplate duration="4" media="$Number$"/>');
  const serve = (body: string, status = 200) => vi.fn<typeof fetch>(async () => new Response(body, { status }));

  it('tells what probeHls tells, from the manifest alone', async () => {
    const fetchFn = serve(text);
    expect(await probeDash(URL_, fetchFn)).toMatchObject({ isMaster: true, live: false, heights: [720], protected: false, segments: [0, 4, 8, 10], endSequence: 3 });
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([URL_]);
  });

  it('protected is a result; live, a failed request and a cancel are errors', async () => {
    expect(await probeDash(URL_, serve(text.replace('<Representation', '<ContentProtection/><Representation')))).toMatchObject({ protected: true, segments: [] });
    // Without a list of times only the clock tells which parts are there now.
    await expect(probeDash(URL_, serve(text.replace('static', 'dynamic')))).rejects.toMatchObject({ code: 'unsupported' });
    await expect(probeDash(URL_, serve('', 404))).rejects.toMatchObject({ code: 'network' });
    await expect(probeDash(URL_, async () => { throw new DOMException('', 'AbortError'); })).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('the playlists never reach the network, and the manifest keeps the address it was served from', async () => {
    const inner = vi.fn<typeof fetch>(async () => Object.defineProperty(new Response(text), 'url', { value: 'https://moved.example/a/b.mpd' }));
    const reader = dashReader(URL_, inner);
    const res = await reader.fetch(URL_);
    expect(res.url).toBe('https://moved.example/a/b.mpd');
    const address = (await res.text()).split('\n').at(-1)!;
    expect(address).toBe('https://moved.example/a/b.mpd#0.m3u8');
    expect(await (await reader.fetch(address)).text()).toContain('https://moved.example/a/1');
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

describe('findDash', () => {
  const of = (seconds: number, extra = ''): string =>
    mpd(`<AdaptationSet ${VIDEO}>${extra}<SegmentTemplate duration="5" media="$Number$"/><Representation id="a" height="720" width="1280"/></AdaptationSet>`, `mediaPresentationDuration="PT${seconds}S"`);
  const served = (files: Record<string, string>) => vi.fn(async (input: RequestInfo | URL) => {
    const text = files[String(input)];
    return text === undefined ? new Response('', { status: 404 }) : new Response(text);
  }) as unknown as typeof fetch;
  const cand = (url: string, kind: 'dash' | 'mp4' = 'dash') => ({ url, kind, from: 'registry' as const, score: 1 });
  const seekableTo = (end: number) => ({ length: 1, start: () => 0, end: () => end }) as TimeRanges;
  const find = (files: Record<string, string>, duration: number, currentSrc = 'blob:https://site.test/1', edge = duration) =>
    findDash([cand('https://a.test/seg.mp4', 'mp4'), ...Object.keys(files).map((u) => cand(u))], { currentSrc, duration, seekable: seekableTo(edge) }, served(files), new AbortController().signal);

  it('takes the one as long as the video, past an ad and one that cannot be read', async () => {
    const files = { 'https://a.test/ad.mpd': of(15), 'https://a.test/broken.mpd': '<html>', 'https://a.test/film.mpd': of(600) };
    expect(await find(files, 600.4)).toMatchObject({ url: 'https://a.test/film.mpd', duration: 600, heights: [720] });
    expect(await find(files, 300)).toBeNull();
  });

  it('a protected one wins and passes for as long, so the caller stops', async () => {
    const files = { 'https://a.test/film.mpd': of(600), 'https://a.test/locked.mpd': of(90, '<ContentProtection schemeIdUri="urn:x"/>') };
    expect(await find(files, 600)).toMatchObject({ url: 'https://a.test/locked.mpd', protected: true, duration: 600 });
  });

  it('stops on a manifest whose index is on a blocked host, unlike one that cannot be read', async () => {
    const files = { 'https://a.test/film.mpd': mpd(`<AdaptationSet ${VIDEO}><Representation id="a" height="720" width="1280"><BaseURL>https://cdn.blocked.localhost/a.mp4</BaseURL><SegmentBase indexRange="100-199"/></Representation></AdaptationSet>`, 'mediaPresentationDuration="PT600S"') };
    const asked = served(files);
    const guarded = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('blocked')) throw new ClipError('blocked');
      return asked(input, init);
    }) as typeof fetch;
    const run = (fetchFn: typeof fetch) => findDash([cand('https://a.test/film.mpd')], { currentSrc: 'blob:https://site.test/1', duration: 600, seekable: seekableTo(600) }, fetchFn, new AbortController().signal);
    await expect(run(guarded)).rejects.toMatchObject({ code: 'blocked' });
    expect(await run(asked)).toBeNull();
  });

  it('is nothing for a video that plays a file of its own', async () => {
    expect(await find({ 'https://a.test/film.mpd': of(600) }, 600, 'https://a.test/film.mp4')).toBeNull();
  });
});
