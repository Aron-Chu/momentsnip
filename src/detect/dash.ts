// DASH as HLS. Mediabunny reads no .mpd, so a manifest is answered with the HLS playlists that list the same
// segments: probeHls and the engine then read it as any other HLS, behind the same checks.
import { ClipError, isBlockedUrl, type HlsProbe, type SourceCandidate } from '../shared/contracts';
import { probeHls, readCapped } from './hls-probe';

/** Most segments of one track that are listed (a day of 2 s segments has 43 200). */
const MAX_SEGMENTS = 100_000;
/** Most things listed in one period, or in one set of tracks. Few have over 30. */
const MAX_CHILDREN = 200;
/** Longest address a template may make, and what all of one track's may come to: 43 200 of some 1500 letters. */
const MAX_ADDRESS = 16_384, MAX_TEXT = 64 * 1024 * 1024;

const unsupported = (what: string): ClipError => new ClipError('unsupported', 'DASH: ' + what);

interface Xml {
  name: string;
  attrs: Record<string, string>;
  children: Xml[];
  text: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string): string =>
  s.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, dec?: string, name?: string) =>
    name ? (ENTITIES[name] ?? all) : String.fromCodePoint(Math.min(0x10ffff, hex ? parseInt(hex, 16) : Number(dec))));

const CDATA = '<![CDATA[';
/** What is no element, by how it starts and ends. */
const SKIPPED = [['<!--', '-->'], ['<?', '?>'], [CDATA, ']]>']] as const;

/**
 * A small tolerant XML reader, without name-space prefixes. Not DOMParser: it takes no plain string on a page that
 * demands Trusted Types, and the tests run in Node.
 */
function parseXml(text: string): Xml {
  const root: Xml = { name: '', attrs: {}, children: [], text: '' };
  const open = [root];
  // Each letter is read a fixed number of times, whatever the text holds: other saves wait while this runs.
  const head = /<(\/?)(?:[\w.-]+:)?([\w.-]+)/y;
  const inside = /[^<>"']+|"[^"]*"|'[^']*'/y;
  for (let at = 0; at < text.length; ) {
    const top = open.at(-1)!;
    const next = text.indexOf('<', at);
    if (next !== at) {
      const to = next < 0 ? text.length : next;
      top.text += decode(text.slice(at, to).trim());
      at = to;
      continue;
    }
    const [start, end] = SKIPPED.find(([s]) => text.startsWith(s, at)) ?? [];
    if (start && end) {
      const to = text.indexOf(end, at + start.length);
      if (to < 0) throw unsupported('an unreadable manifest');
      if (start === CDATA) top.text += text.slice(at + start.length, to).trim();
      at = to + end.length;
      continue;
    }
    head.lastIndex = at;
    const tag = head.exec(text);
    // A document type, or a stray "<".
    if (!tag) {
      at++;
      continue;
    }
    const from = (inside.lastIndex = head.lastIndex);
    let to = from;
    while (inside.test(text)) to = inside.lastIndex;
    if (text[to] !== '>') throw unsupported('an unreadable manifest');
    at = to + 1;
    if (tag[1]) {
      if (open.length > 1) open.pop();
      continue;
    }
    const rest = text.slice(from, to);
    const el: Xml = { name: tag[2]!, attrs: {}, children: [], text: '' };
    for (const [, key, a, b] of rest.matchAll(/(?<![\w.:-])(?:[\w.-]+:)?([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.attrs[key!] = decode(a ?? b ?? '');
    top.children.push(el);
    if (!rest.endsWith('/')) open.push(el);
  }
  return root;
}

const all = (el: Xml | undefined, name: string): Xml[] => el?.children.filter((c) => c.name === name) ?? [];

/** Seconds of an XML duration such as PT1H2M3.5S; NaN when it is none. */
export function isoSeconds(value: string | undefined): number {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(value ?? '');
  if (!m) return NaN;
  const [y, mo, d, h, min, s] = m.slice(1).map((v) => Number(v ?? 0));
  return (((y! * 365 + mo! * 30 + d!) * 24 + h!) * 60 + min!) * 60 + s!;
}

/** Fills in a SegmentTemplate address: $Number%05d$ and its like, and $$ for a dollar sign. */
export function fillTemplate(template: string, values: Record<string, string | number>): string {
  let size = template.length;
  return template.replace(/\$(?:(\w+)(?:%0(\d+)d)?)?\$/g, (_, name?: string, width?: string) => {
    if (!name) return '$';
    if (!(name in values)) throw unsupported(`$${name}$`);
    const value = String(values[name]), wide = Number(width ?? 0);
    if ((size += Math.max(value.length, wide)) > MAX_ADDRESS) throw unsupported('an address too long');
    return value.padStart(wide, '0');
  });
}

interface Piece {
  url: string;
  /** First and last byte, as in a Range header; absent for a whole file. */
  range?: string | undefined;
}
interface Segment extends Piece {
  seconds: number;
}
type ReadBytes = (piece: Piece) => Promise<Uint8Array>;

/** The segments an index (sidx box) lists. `at` is the position in the file that `data` was read from. */
export function readIndex(data: Uint8Array, at: number, url: string): Segment[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: Segment[] = [];
  try {
    let box = 0;
    while (view.getUint32(box + 4) !== 0x73696478) box += view.getUint32(box) || Infinity;
    const wide = view.getUint8(box + 8) > 0;
    const scale = view.getUint32(box + 16);
    const first = wide ? Number(view.getBigUint64(box + 28)) : view.getUint32(box + 24);
    let ref = box + (wide ? 40 : 32);
    let from = at + box + view.getUint32(box) + first;
    for (let left = view.getUint16(ref - 2); left > 0; left--, ref += 12) {
      const size = view.getUint32(ref);
      if (size >= 0x80000000) throw unsupported('an index of indexes');
      out.push({ url, range: `${from}-${from + size - 1}`, seconds: view.getUint32(ref + 4) / scale });
      from += size;
    }
  } catch (e) {
    throw e instanceof ClipError ? e : unsupported('an unreadable index');
  }
  return out;
}

interface Track {
  mime: string;
  codecs: string;
  height: number;
  width: number;
  bandwidth: number;
  /** Media timestamps are this many seconds ahead of the time the player shows. */
  offset: number;
  segments(read: ReadBytes): Promise<[Piece | undefined, Segment[]]>;
  playlist(read: ReadBytes): Promise<string>;
}

const byteRange = (range: string): string => {
  const [a, b] = range.split('-').map(Number);
  return `${b! - a! + 1}@${a}`;
};

function mediaPlaylist(init: Piece | undefined, segments: Segment[]): string {
  if (!segments.length) throw unsupported('no segments');
  if (segments.reduce((sum, s) => sum + s.url.length, 0) > MAX_TEXT) throw unsupported('addresses too long');
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXT-X-TARGETDURATION:${Math.ceil(segments.reduce((m, s) => Math.max(m, s.seconds), 0))}`];
  if (init) lines.push(`#EXT-X-MAP:URI="${init.url}"${init.range ? `,BYTERANGE="${byteRange(init.range)}"` : ''}`);
  for (const s of segments) {
    lines.push(`#EXTINF:${s.seconds.toFixed(6)},`, ...(s.range ? ['#EXT-X-BYTERANGE:' + byteRange(s.range)] : []), s.url);
  }
  return [...lines, '#EXT-X-ENDLIST'].join('\n');
}

/**
 * One Representation. `levels` are the elements it inherits from: itself, its AdaptationSet, its Period. `total` is
 * the length of its period.
 */
function readTrack(levels: Xml[], base: string, total: number, periodStart: number): Track {
  const attr = (els: Xml[], name: string): string | undefined => els.find((e) => name in e.attrs)?.attrs[name];
  const kind = ['SegmentTemplate', 'SegmentList', 'SegmentBase'].find((k) => levels.some((l) => all(l, k).length));
  const own = levels.flatMap((l) => all(l, kind ?? ''));
  const child = (name: string): Xml | undefined => own.flatMap((e) => all(e, name))[0];
  const scale = Number(attr(own, 'timescale') ?? 1);
  const id = attr(levels, 'id') ?? '';
  const bandwidth = Number(attr(levels, 'bandwidth')) || 0;
  let text = 0;
  const at = (uri: string): string => {
    const { href } = new URL(uri, base);
    if ((text += href.length) > MAX_TEXT) throw unsupported('addresses too long');
    return href;
  };

  /** Start and length of each segment, in seconds; start also as it is written in an address. */
  const times = (count = Infinity): { time: number; seconds: number }[] => {
    const out: { time: number; seconds: number }[] = [];
    const add = (time: number, length: number): void => {
      if (!(length > 0) || out.length >= MAX_SEGMENTS) throw unsupported('a segment list of no use');
      out.push({ time, seconds: length / scale });
    };
    const timeline = all(child('SegmentTimeline'), 'S');
    if (!timeline.length) {
      const length = Number(attr(own, 'duration'));
      const end = total * scale;
      if (!(end > 0) && count === Infinity) throw unsupported('no length');
      // What is left over at the end is a rounding error when it is under a twentieth of a second.
      const n = Math.min(count, end > 0 ? Math.max(1, Math.ceil((end - scale / 20) / length)) : count);
      for (let i = 0; i < n; i++) add(i * length, i === n - 1 && end > i * length ? Math.min(length, end - i * length) : length);
      return out;
    }
    let time = 0;
    timeline.forEach((s, i) => {
      const from = Number(s.attrs.t ?? time);
      // A gap belongs to the segment before it, so that the playlist's time stays the media's.
      if (out.length) out.at(-1)!.seconds += (from - time) / scale;
      time = from;
      const length = Number(s.attrs.d);
      let more = Number(s.attrs.r ?? 0);
      // Repeated up to the next entry, or to the end.
      if (more < 0) more = Math.ceil((Number(timeline[i + 1]?.attrs.t ?? (total + offset) * scale) - time) / length) - 1;
      for (; more >= 0; more--, time += length) add(time, length);
    });
    return out;
  };
  const offset = Number(attr(own, 'presentationTimeOffset') ?? 0) / scale - periodStart;

  const segments: Track['segments'] = async (read) => {
    text = 0;
    const initialization = child('Initialization');
    const init = initialization && { url: at(initialization.attrs.sourceURL ?? ''), range: initialization.attrs.range };
    if (kind === 'SegmentTemplate') {
      const media = attr(own, 'media');
      if (!media) throw unsupported('no segment addresses');
      const first = Number(attr(own, 'startNumber') ?? 1);
      const last = attr(own, 'endNumber');
      const values = { RepresentationID: id, Bandwidth: bandwidth };
      const start = attr(own, 'initialization');
      return [
        start === undefined ? init : { url: at(fillTemplate(start, values)) },
        times(last === undefined ? undefined : Number(last) - first + 1).map(({ time, seconds }, i) => (
          { url: at(fillTemplate(media, { ...values, Number: first + i, Time: time })), seconds }
        )),
      ];
    }
    if (kind === 'SegmentList') {
      const urls = own.map((e) => all(e, 'SegmentURL')).find((u) => u.length) ?? [];
      const list = times(urls.length);
      return [init, urls.slice(0, list.length).map((u, i) => ({ url: at(u.attrs.media ?? ''), range: u.attrs.mediaRange, seconds: list[i]!.seconds }))];
    }
    const index = attr(own, 'indexRange');
    if (!index) throw unsupported('a file without an index');
    const from = Number(index.split('-')[0]);
    return [init ?? { url: at(''), range: `0-${from - 1}` }, readIndex(await read({ url: at(''), range: index }), from, at(''))];
  };
  const track: Track = {
    mime: attr(levels, 'mimeType') ?? (attr(levels, 'contentType') ?? '') + '/',
    codecs: (attr(levels, 'codecs') ?? '').slice(0, 200),
    height: Number(attr(levels, 'height')) || 0,
    width: Number(attr(levels, 'width')) || 0,
    bandwidth,
    offset,
    segments,
    playlist: async (read) => {
      const [init, list] = await segments(read);
      return mediaPlaylist(init, list);
    },
  };
  return track;
}

export interface Dash {
  /** An HLS master playlist of its video qualities, each with the main sound track. */
  master: string;
  /** The tracks by the address `master` gives their playlist. */
  tracks: Map<string, Track>;
  /** Media timestamps are this many seconds ahead of the time the player shows. */
  offset: number;
}

/**
 * Reads a manifest that was served at `url`. Throws ClipError 'drm' when anything in it is protected, and
 * 'unsupported' for one that no clip can be made of: a live one, or one of several periods.
 */
export function parseDash(text: string, url: string): Dash {
  const mpd = parseXml(text.replace(/^﻿/, '')).children.find((c) => c.name === 'MPD');
  if (!mpd) throw unsupported('not a manifest');
  // Anywhere at all, before anything else is looked at.
  if (/<(?:[\w.-]+:)?ContentProtection[\s/>]/.test(text)) throw new ClipError('drm', 'DASH: protected');
  if (mpd.attrs.type === 'dynamic') throw unsupported('live');
  const [period, ...others] = all(mpd, 'Period');
  if (!period || others.length || period.attrs.href) throw unsupported('more than one period');
  const start = isoSeconds(period.attrs.start) || 0;
  const length = isoSeconds(period.attrs.duration) || isoSeconds(mpd.attrs.mediaPresentationDuration) - start;
  const baseOf = (el: Xml, base: string): string => new URL(all(el, 'BaseURL')[0]?.text ?? '', base).href;
  const has = (el: Xml, name: string, value: RegExp): boolean => all(el, name).some((e) => value.test(e.attrs.value ?? '') || value.test(e.attrs.schemeIdUri ?? ''));
  // The main picture and sound before the rest, and a dub, a commentary or a signer last.
  const rank = (set: Xml): number => (has(set, 'Role', /^main$/) ? 0 : has(set, 'Role', /^(alternate|supplementary|commentary|dub|description|sign|emergency)$/) ? 2 : 1);
  // WebM does not go into an MP4 as it is, and a clip without its sound is not the clip.
  const usable = (list: Track[]): Track[] => {
    const fit = list.filter((t) => !/webm/.test(t.mime));
    if (list.length && !fit.length) throw unsupported('WebM');
    return fit;
  };
  const video: Track[] = [];
  const sound: Track[] = [];
  const root = baseOf(period, baseOf(mpd, url));
  // Every track looks through what it inherits from, so a crowd here costs its square.
  if ([period, ...all(period, 'AdaptationSet')].some((el) => el.children.length > MAX_CHILDREN)) throw unsupported('too many tracks');
  const sets = all(period, 'AdaptationSet').sort((a, b) => rank(a) - rank(b));
  for (const set of sets) {
    if (has(set, 'EssentialProperty', /trickmode/)) continue;
    const base = baseOf(set, root);
    const found = all(set, 'Representation').map((r) => readTrack([r, set, period], baseOf(r, base), length, start));
    if (/^video/.test(found[0]?.mime ?? '')) {
      if (!video.length || rank(set) < 2) video.push(...found);
    } else if (/^audio/.test(found[0]?.mime ?? '') && !sound.length) sound.push(...found);
  }
  const pictures = usable(video);
  const audio = usable(sound).reduce<Track | undefined>((best, t) => (best && best.bandwidth >= t.bandwidth ? best : t), undefined);
  if (!pictures.length && !audio) throw unsupported('no tracks');
  const used = [...pictures, ...(audio ? [audio] : [])];
  const offset = used[0]!.offset;
  if (used.some((t) => Math.abs(t.offset - offset) > 0.01)) throw unsupported('tracks on timelines of their own');

  // The playlists have no address of their own: the manifest's, with a fragment, which no server is ever sent.
  const address = (i: number): string => new URL(`#${i}.m3u8`, url).href;
  const lines = ['#EXTM3U'];
  const tracks = new Map(used.map((t, i) => [address(i), t]));
  const paired = audio && pictures.length;
  if (paired) lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="a",DEFAULT=YES,AUTOSELECT=YES,URI="${address(used.length - 1)}"`);
  for (const [playlist, t] of tracks) {
    if (paired && t === audio) continue;
    const codecs = [t.codecs, paired ? audio.codecs : ''].filter(Boolean).join(',');
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${t.bandwidth + (paired ? audio.bandwidth : 0)}` +
        (t.height ? `,RESOLUTION=${t.width}x${t.height}` : '') +
        (codecs ? `,CODECS="${codecs}"` : '') +
        (paired ? ',AUDIO="a"' : ''),
      playlist,
    );
  }
  return { master: lines.join('\n'), tracks, offset };
}

export interface DashReader {
  /** Answers the manifest's address and those of its playlists as an HLS server would; passes the rest on. */
  fetch: typeof fetch;
  /** Set once the manifest was read. */
  dash?: Dash;
}

/**
 * Reads the manifest at `url` through `inner`. An index in a media file is read through `media`, for a caller
 * whose own checks on media requests lie around the returned fetch.
 */
export function dashReader(url: string, inner: typeof fetch, media: typeof fetch = inner): DashReader {
  const answer = (text: string, from?: Response): Response => {
    // 206, as a server answers Mediabunny's range requests; it warns on the console about a 200.
    const res = new Response(text, { status: 206, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    // Where the manifest came from in the end still has to pass the caller's checks.
    if (from) for (const key of ['url', 'redirected', 'type'] as const) Object.defineProperty(res, key, { value: from[key] });
    return res;
  };
  const reader: DashReader = {
    fetch: async (input, init) => {
      const at = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, url).href;
      const track = reader.dash?.tracks.get(at);
      if (track) {
        return answer(await track.playlist(async (piece) => {
          const res = await media(piece.url, { headers: { range: `bytes=${piece.range}` }, ...(init?.signal && { signal: init.signal }) });
          // Anything but the bytes asked for could be the whole file.
          if (res.status !== 206) {
            void res.body?.cancel().catch(() => {});
            throw res.ok ? unsupported('the server ignores Range requests') : new ClipError('network', `HTTP ${res.status}`);
          }
          return new Uint8Array(await res.arrayBuffer());
        }));
      }
      const res = await inner(input, init);
      if (at !== new URL(url).href || !res.ok) return res;
      const text = await readCapped(res);
      try {
        reader.dash = parseDash(text, res.url || url);
      } catch (e) {
        throw e instanceof ClipError ? e : unsupported('an unreadable manifest');
      }
      return answer(reader.dash.master, res);
    },
  };
  return reader;
}

/**
 * probeHls for a DASH manifest: the same facts about it, and the same errors. Protected is a result, not an error.
 */
export async function probeDash(url: string, fetchFn: typeof fetch = fetch, signal?: AbortSignal, maxHeight?: number): Promise<HlsProbe> {
  const reader = dashReader(url, fetchFn);
  try {
    return await probeHls(url, reader.fetch, signal, maxHeight);
  } catch (e) {
    if (e instanceof ClipError && e.code === 'drm') {
      return { isMaster: true, live: false, heights: [], protected: true, segments: [], duration: 0, endSequence: 0 };
    }
    throw e;
  }
}

/** Most manifests read for one video, and how long each may take. */
const MAX_MANIFESTS = 6, READ_MS = 8000;

/**
 * Of the manifests in the page's requests, the one `video` plays: as long, to a second. One that is protected
 * could be this video's, so it wins and passes for as long: the caller stops there. One that cannot be read or
 * copied is passed over, but one that leads to a blocked host is the caller's to stop on. Null also for a player that
 * is not fed from script.
 */
export async function findDash(
  cands: readonly SourceCandidate[],
  video: Pick<HTMLVideoElement, 'currentSrc' | 'duration' | 'seekable'>,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<(HlsProbe & { url: string }) | null> {
  if (!video.currentSrc.startsWith('blob:')) return null;
  const urls = cands.filter((c) => c.kind === 'dash' && !isBlockedUrl(c.url)).slice(0, MAX_MANIFESTS).map((c) => c.url);
  const read = await Promise.all(urls.map(async (url) => {
    const probe = await probeDash(url, fetchFn, AbortSignal.any([signal, AbortSignal.timeout(READ_MS)])).catch((e: ClipError) => {
      if (e.code === 'blocked') throw e;
      return null;
    });
    return probe && { ...probe, url, ...(probe.protected && { duration: video.duration }) };
  }));
  const found = read.find((p) => p?.protected) ?? read.find((p) => p && Math.abs(p.duration - video.duration) <= 1);
  return found ?? null;
}
