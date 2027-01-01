import type { SourceCandidate, SourceKind, SourceOrigin } from '../shared/contracts';
import { MASTER_NAME, classifyUrl, isIgnored, pathOf } from '../shared/classify';
import type { ParsedHls } from './hls-probe';

export { classifyUrl };

/** A source Momentsnip can copy directly. */
export interface FastSource {
  url: string;
  kind: 'hls' | 'mp4' | 'dash';
}

export interface SourceDeps {
  /** performance.getEntriesByType('resource') of the frame, oldest first. */
  resources: { name: string; initiatorType?: string; contentType?: string }[];
  /** Candidates from the worker's request registry, oldest first. */
  registry: SourceCandidate[];
  /** Base for resolving relative URLs (document.baseURI). */
  baseUrl: string;
  /** What the page's other videos play: a request for one of these is theirs (a hero loop beside the player). */
  taken?: readonly string[];
}

/** The parts of a <video> this module reads (a real element fits). */
export interface SourceVideo {
  currentSrc: string;
  src: string;
  querySelectorAll(selectors: 'source'): ArrayLike<{ src: string; type: string; getAttribute(name: string): string | null }>;
}

function absoluteHttp(raw: string | null | undefined, baseUrl: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw, baseUrl);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function stripFragment(url: string): string {
  const i = url.indexOf('#');
  return i < 0 ? url : url.slice(0, i);
}

// Score bands keep the ordering rules independent: a direct currentSrc > <source> > registry > resource timing.
const BAND: Record<SourceOrigin, number> = { currentSrc: 400, 'source-tag': 300, registry: 200, 'resource-timing': 100 };
const KIND_BONUS: Record<SourceKind, number> = { hls: 30, mp4: 30, dash: 10, unknown: 0 };
const DIRECT_WIN = 1000;
const MASTER_BONUS = 40;

/** Score request-derived entries (registry, resource timing): master playlists first, then recency. */
function scoreObserved(
  entries: { url: string; contentType?: string }[],
  from: 'registry' | 'resource-timing',
): SourceCandidate[] {
  const out: SourceCandidate[] = [];
  let firstHls = true;
  entries.forEach((e, i) => {
    const kind = classifyUrl(e.url, e.contentType);
    if (kind === 'unknown') return;
    let score = BAND[from] + KIND_BONUS[kind];
    if (kind === 'hls') {
      if (MASTER_NAME.test(pathOf(e.url)) || firstHls) score += MASTER_BONUS;
      firstHls = false;
    }
    score += (i + 1) / (entries.length + 1); // recency tie-break, always < 1
    const c: SourceCandidate = { url: e.url, kind, from, score };
    if (e.contentType) c.contentType = e.contentType;
    out.push(c);
  });
  return out;
}

/**
 * All fetchable sources for `video`, best first. A video playing from blob:/data:/a MediaStream
 * with nothing fetchable found returns [].
 */
export function findSources(video: SourceVideo, deps: SourceDeps): SourceCandidate[] {
  const all: SourceCandidate[] = [];
  const taken = new Set(deps.taken?.map(stripFragment));
  const free = (url: string): boolean => !taken.has(stripFragment(url));

  const direct = absoluteHttp(video.currentSrc || video.src, deps.baseUrl);
  if (direct) {
    const kind = classifyUrl(direct, undefined, true);
    const score = kind === 'hls' || kind === 'mp4' ? DIRECT_WIN : BAND.currentSrc + KIND_BONUS[kind];
    all.push({ url: direct, kind, from: 'currentSrc', score });
  }

  const tags = video.querySelectorAll('source');
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i]!;
    const url = absoluteHttp(tag.getAttribute('src') ?? tag.src, deps.baseUrl);
    if (!url) continue;
    const type = tag.type || tag.getAttribute('type') || undefined;
    const kind = classifyUrl(url, type);
    if (kind === 'unknown' && isIgnored(url, type)) continue;
    const c: SourceCandidate = { url, kind, from: 'source-tag', score: BAND['source-tag'] + KIND_BONUS[kind] };
    if (type) c.contentType = type;
    all.push(c);
  }

  const registry = deps.registry
    .map((r) => ({ url: absoluteHttp(r.url, deps.baseUrl), contentType: r.contentType }))
    .filter((r): r is { url: string; contentType: string | undefined } => r.url !== null && free(r.url))
    .map((r) => (r.contentType ? { url: r.url, contentType: r.contentType } : { url: r.url }));
  all.push(...scoreObserved(registry, 'registry'));

  const resources = deps.resources
    .filter((r) => !r.initiatorType || !/^(img|css|script|link|beacon|navigation|iframe|video|audio)$/.test(r.initiatorType))
    .map((r) => ({ url: absoluteHttp(r.name, deps.baseUrl) }))
    .filter((r): r is { url: string } => r.url !== null && free(r.url));
  all.push(...scoreObserved(resources, 'resource-timing'));

  const byUrl = new Map<string, SourceCandidate>();
  for (const c of all) {
    const key = stripFragment(c.url);
    const prev = byUrl.get(key);
    const next = !prev || c.score > prev.score ? { ...c, url: key } : prev;
    next.contentType ??= next === prev ? c.contentType : prev?.contentType;
    if (next.contentType === undefined) delete next.contentType;
    // An extension-less currentSrc is 'unknown' until the registry reports its content type.
    if (next.kind === 'unknown' && next.contentType) {
      const direct = c.from === 'currentSrc' || prev?.from === 'currentSrc';
      next.kind = classifyUrl(key, next.contentType, direct);
      if (direct && (next.kind === 'hls' || next.kind === 'mp4')) next.score = DIRECT_WIN;
    }
    byUrl.set(key, next);
  }
  return [...byUrl.values()].sort((a, b) => b.score - a.score);
}

/** Found among the document's requests (registry, resource timing), so not tied to one element. */
export function fromRequests(c: SourceCandidate | undefined): boolean {
  return c?.from === 'registry' || c?.from === 'resource-timing';
}

/** The best candidate when it can be copied (HLS, MP4 or a DASH manifest), else null. */
export function fastSource(candidates: readonly SourceCandidate[]): FastSource | null {
  const best = candidates[0];
  return best && best.kind !== 'unknown' ? { url: best.url, kind: best.kind } : null;
}

/** Without its query, which a player may add to or renew. */
export const bare = (url: string): string => url.split(/[?#]/)[0]!;

/** A playlist can be this video's: as live, and as long (a player that is fed takes its length from it). */
export const fits = (p: Pick<ParsedHls, 'live' | 'duration'>, video: { live: boolean; duration: number }): boolean =>
  p.live === video.live && (p.live || Math.abs(p.duration - video.duration) <= 1);

/**
 * A live playlist can be what a player with a length plays: hls.js gives a live stream one, the edge it has
 * read so far. The player is then inside the seconds the playlist lists before that edge, which a recording
 * beside somebody else's live stream is not. While the list is as long as the video, it reads as a recording.
 */
export const plays = (p: Pick<ParsedHls, 'live' | 'duration'>, video: { duration: number; currentTime: number }): boolean =>
  p.live && p.duration < video.duration - 1 && video.currentTime >= video.duration - p.duration - 1;

/**
 * Of several playlists in the document's requests, the place of the one to copy, from what reading each found
 * (null: unreadable), or -1. Names and order mislead, so only one that fits the video counts, never one that a
 * master lists (the master stands for it). When several still do, it is the one whose variants or segments the page
 * (`seen`, oldest first) asked for last; with no such request nothing tells them apart, and none is taken. Playlists
 * that could not be read keep the given order: the engine measures those.
 */
export function chooseHls(
  urls: readonly string[],
  read: readonly (Pick<ParsedHls, 'live' | 'duration' | 'variants' | 'parts' | 'uses'> | null)[],
  video: { live: boolean; duration: number },
  seen: readonly string[],
): number {
  const lists = read.flatMap((p) => (p ? [...p.parts, ...p.variants.map((v) => v.url)] : []));
  // A player may add a token of its own to a listed address, but another query in both is another file.
  const free = (u: string): boolean => !lists.some((l) => l === u || l === bare(u));
  const use = read.map((p, i) => (p && free(urls[i]!) && fits(p, video) ? p.uses(seen) : -2));
  const last = Math.max(...use);
  if (last < -1) return urls.findIndex((u, i) => !read[i] && free(u));
  return last < 0 && use.filter((n) => n === last).length > 1 ? -1 : use.indexOf(last);
}
