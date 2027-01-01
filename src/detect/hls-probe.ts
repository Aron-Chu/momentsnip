import { ClipError, type HlsProbe } from '../shared/contracts';

/** Largest playlist this module will read, bytes. */
export const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
/** Most segment boundaries kept for the timeline. */
export const MAX_SEGMENT_MARKS = 2000;

/** A variant stream of a master playlist. `height` is 0 when the master gives no RESOLUTION. */
export interface HlsVariant {
  url: string;
  height: number;
  bandwidth: number;
}

/** Parsed playlist plus the variants a master lists (URIs resolved, in playlist order). */
export interface ParsedHls extends HlsProbe {
  variants: HlsVariant[];
  /** Media sequence number of the first listed segment. */
  firstSequence: number;
  /** Every segment boundary of a media playlist (not thinned), from 0 at the first listed segment. */
  bounds: number[];
  /** Where one recording is joined to the next (EXT-X-DISCONTINUITY), usually around an ad: seconds, never 0. */
  joins: number[];
  /** Playlists a master lists that are not a whole video: audio, subtitle and I-frame renditions. */
  parts: string[];
  /** The last two things it lists: of a media playlist, its newest segments. */
  tail: string[];
  /** How lately the page asked for something this playlist lists: its last place in `seen` (oldest first), or -1. */
  uses(seen: readonly string[]): number;
}

/** Parses `A=1,B="x,y",C=0x0F` into a map with upper-cased keys. */
export function parseAttributes(list: string): Map<string, string> {
  const out = new Map<string, string>();
  // A name is only tried from its first letter: on a long line without "=" every other start would read it all again.
  const re = /(?<![A-Za-z0-9-])([A-Za-z0-9-]+)\s*=\s*("[^"]*"|[^,]*)\s*,?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(list)) !== null) {
    if (m[0] === '') break;
    const v = m[2]!.trim();
    out.set(m[1]!.toUpperCase(), v.startsWith('"') ? v.slice(1, -1) : v);
  }
  return out;
}

/** True when a key tag's attributes mean the media is encrypted: any METHOD but NONE, or none given. */
export function keyIsProtected(attrs: Map<string, string>): boolean {
  return (attrs.get('METHOD') ?? '').toUpperCase() !== 'NONE';
}

function resolve(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

const round = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Keeps the array at most `max` long by taking every k-th entry, always ending on the last one. */
function thin(values: number[], max: number): number[] {
  if (values.length <= max) return values;
  const k = Math.ceil((values.length - 1) / (max - 1));
  const out: number[] = [];
  for (let i = 0; i < values.length - 1; i += k) out.push(values[i]!);
  out.push(values[values.length - 1]!);
  return out;
}

/** A small tolerant M3U8 reader. Throws ClipError('unsupported') when the text is not a playlist. */
export function parseHls(text: string, baseUrl: string): ParsedHls {
  const lines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/).map((l) => l.trim());
  const first = lines.find((l) => l !== '');
  if (first === undefined || !first.startsWith('#EXTM3U')) throw new ClipError('unsupported', 'not an M3U8 playlist');

  let isMaster = false;
  let endList = false;
  let vod = false;
  let isProtected = false;
  let pendingVariant: Omit<HlsVariant, 'url'> | null = null;
  let pendingDuration: number | null = null;
  let firstSequence = 0;
  let total = 0;
  const heights = new Set<number>();
  const variants: HlsVariant[] = [];
  const parts: string[] = [];
  const uris: string[] = [];
  const boundaries: number[] = [0];
  const joins: number[] = [];

  for (const line of lines) {
    if (line === '') continue;
    if (line.startsWith('#')) {
      const colon = line.indexOf(':');
      const tag = (colon < 0 ? line : line.slice(0, colon)).toUpperCase();
      const value = colon < 0 ? '' : line.slice(colon + 1);
      switch (tag) {
        case '#EXT-X-STREAM-INF': {
          isMaster = true;
          const attrs = parseAttributes(value);
          const res = /^(\d+)x(\d+)$/i.exec(attrs.get('RESOLUTION') ?? '');
          if (res) heights.add(Number(res[2]));
          pendingVariant = { height: res ? Number(res[2]) : 0, bandwidth: Number(attrs.get('BANDWIDTH')) || 0 };
          break;
        }
        case '#EXT-X-MEDIA':
        case '#EXT-X-I-FRAME-STREAM-INF': {
          const attrs = parseAttributes(value);
          const uri = attrs.get('URI');
          if (uri && attrs.get('TYPE') !== 'VIDEO') parts.push(resolve(uri, baseUrl));
          break;
        }
        case '#EXT-X-KEY':
        case '#EXT-X-SESSION-KEY':
          if (keyIsProtected(parseAttributes(value))) isProtected = true;
          break;
        case '#EXT-X-ENDLIST':
          endList = true;
          break;
        case '#EXT-X-PLAYLIST-TYPE':
          vod = value.trim().toUpperCase() === 'VOD';
          break;
        case '#EXT-X-MEDIA-SEQUENCE':
          firstSequence = parseInt(value, 10) || 0;
          break;
        case '#EXT-X-DISCONTINUITY':
          if (total) joins.push(total);
          break;
        case '#EXTINF': {
          const d = parseFloat(value);
          pendingDuration = Number.isFinite(d) && d >= 0 ? d : 0;
          break;
        }
      }
      continue;
    }
    // A URI line.
    uris.push(line);
    if (pendingVariant) {
      variants.push({ url: resolve(line, baseUrl), ...pendingVariant });
      pendingVariant = null;
    } else if (pendingDuration !== null) {
      total = round(total + pendingDuration);
      boundaries.push(total);
      pendingDuration = null;
    }
  }

  const media = !isMaster;
  return {
    isMaster,
    // A master playlist says nothing about liveness; probeHls fills it from a media playlist.
    live: media && !endList && !vod,
    heights: [...heights].sort((a, b) => b - a),
    protected: isProtected,
    // Boundaries run 0, end of segment 1, ..., total. Very long playlists (a 24 h VOD of 2 s
    // segments has 43 200) are thinned to every k-th boundary so the timeline stays cheap to draw.
    segments: media && boundaries.length > 1 ? thin(boundaries, MAX_SEGMENT_MARKS) : [],
    duration: media ? total : 0,
    endSequence: media ? firstSequence + boundaries.length - 1 : 0,
    variants,
    firstSequence,
    bounds: media ? boundaries : [],
    joins,
    parts,
    tail: uris.slice(-2).map((u) => resolve(u, baseUrl)),
    // Resolved only when asked: a day-long playlist lists 43 200.
    uses(seen) {
      const own = new Set(uris.map((u) => resolve(u, baseUrl)));
      return seen.findLastIndex((u) => own.has(u));
    },
  };
}

/**
 * Start of media segment `sequence` on a media playlist's timeline (0 at its first listed segment).
 * Outside the list it is estimated from the nearest segment's duration, as Mediabunny estimates
 * segments that left a live playlist. Null when the playlist lists no segment.
 */
export function segmentStart(p: ParsedHls, sequence: number): number | null {
  const b = p.bounds;
  const n = b.length - 1;
  if (n < 1) return null;
  const i = sequence - p.firstSequence;
  if (i < 0) return i * b[1]!;
  return i <= n ? b[i]! : b[n]! + (i - n) * (b[n]! - b[n - 1]!);
}

function isCrossOrigin(url: string): boolean {
  const loc = (globalThis as { location?: Location }).location;
  if (!loc || !loc.origin || loc.origin === 'null') return true;
  try {
    return new URL(url, loc.href).origin !== loc.origin;
  } catch {
    return true;
  }
}

const tooLarge = (): ClipError => new ClipError('too-large', 'playlist larger than 2 MB');

/** The text of a playlist or manifest, up to MAX_PLAYLIST_BYTES. */
export async function readCapped(res: Response): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > MAX_PLAYLIST_BYTES) {
    void res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) {
    const text = await res.text();
    if (text.length > MAX_PLAYLIST_BYTES) throw tooLarge();
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_PLAYLIST_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function fetchPlaylist(
  url: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<{ text: string; finalUrl: string }> {
  let res: Response | undefined;
  try {
    // Default credentials mode, like the page's own player for same-origin playlists.
    res = await fetchFn(url, signal ? { signal } : {});
    if (!res.ok) throw new ClipError('network', `HTTP ${res.status}`);
    return { text: await readCapped(res), finalUrl: res.url || url };
  } catch (err) {
    if (err instanceof ClipError) throw err;
    if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') throw new ClipError('cancelled');
    // No answer at all: the page may not read that server. One that breaks off later is the network's doing.
    if (!res && err instanceof TypeError && isCrossOrigin(url)) throw new ClipError('cors', err.message);
    throw new ClipError('network', err instanceof Error ? err.message : String(err));
  }
}

/**
 * The variant the engine copies for `maxHeight` (clip.ts): the tallest at or under it, or the
 * tallest of all without one, the highest BANDWIDTH among equals, the first listed on a tie.
 * When none is at or under the limit, the shortest.
 */
export function pickVariant(variants: readonly HlsVariant[], maxHeight?: number): HlsVariant | undefined {
  const fit = maxHeight === undefined ? variants : variants.filter((v) => v.height <= maxHeight);
  const dir = fit.length ? 1 : -1;
  let best: HlsVariant | undefined;
  for (const v of fit.length ? fit : variants) {
    if (!best || dir * (v.height - best.height) > 0 || (v.height === best.height && v.bandwidth > best.bandwidth)) best = v;
  }
  return best;
}

/** Fetches and parses one playlist, resolving its URIs against where it was finally served from. */
async function readOne(url: string, fetchFn: typeof fetch, signal?: AbortSignal): Promise<ParsedHls> {
  const r = await fetchPlaylist(url, fetchFn, signal);
  return parseHls(r.text, r.finalUrl);
}

/** One playlist, a master with what the variant the engine would copy for `maxHeight` says. */
export async function readHls(url: string, fetchFn: typeof fetch, signal?: AbortSignal, maxHeight?: number): Promise<ParsedHls> {
  const p = await readOne(url, fetchFn, signal);
  const variant = pickVariant(p.variants, maxHeight);
  // A protected master is a DRM stop whatever its variants say, or whether they load at all.
  if (!variant || p.protected) return p;
  const { live, protected: locked, segments, bounds, joins, tail, duration, firstSequence, endSequence, uses } = await readOne(variant.url, fetchFn, signal);
  return { ...p, live, protected: locked, segments, bounds, joins, tail, duration, firstSequence, endSequence, uses: (seen) => Math.max(p.uses(seen), uses(seen)) };
}

/**
 * Fetches a playlist and, for a master, the media playlist of the variant the engine would copy
 * for `maxHeight` (omit for the best), to learn heights, liveness, segment boundaries, duration
 * and whether any key tag means encrypted media. Live times line up only with that variant's playlist.
 */
export async function probeHls(
  url: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  maxHeight?: number,
): Promise<HlsProbe> {
  const { variants, firstSequence, bounds, joins, parts, tail, uses, ...probe } = await readHls(url, fetchFn, signal, maxHeight);
  return probe;
}
