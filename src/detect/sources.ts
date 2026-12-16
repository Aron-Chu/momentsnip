import type { SourceCandidate, SourceKind, SourceOrigin } from '../shared/contracts';
import { MASTER_NAME, classifyUrl, isIgnored, pathOf } from '../shared/classify';

export { classifyUrl };

/** A source Momentsnip can copy directly. */
export interface FastSource {
  url: string;
  kind: 'hls' | 'mp4';
}

export interface SourceDeps {
  /** performance.getEntriesByType('resource') of the frame, oldest first. */
  resources: { name: string; initiatorType?: string }[];
  /** Candidates from the worker's request registry, oldest first. */
  registry: SourceCandidate[];
  /** Base for resolving relative URLs (document.baseURI). */
  baseUrl: string;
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
 * with nothing fetchable found returns [] and the caller records instead.
 */
export function findSources(video: SourceVideo, deps: SourceDeps): SourceCandidate[] {
  const all: SourceCandidate[] = [];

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
    .filter((r): r is { url: string; contentType: string | undefined } => r.url !== null)
    .map((r) => (r.contentType ? { url: r.url, contentType: r.contentType } : { url: r.url }));
  all.push(...scoreObserved(registry, 'registry'));

  const resources = deps.resources
    .filter((r) => !r.initiatorType || !/^(img|css|script|link|beacon|navigation|iframe)$/.test(r.initiatorType))
    .map((r) => absoluteHttp(r.name, deps.baseUrl))
    .filter((u): u is string => u !== null)
    .map((url) => ({ url }));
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

/** The best candidate when it can be copied directly (HLS or MP4), else null: the caller records. */
export function fastSource(candidates: readonly SourceCandidate[]): FastSource | null {
  const best = candidates[0];
  return best && (best.kind === 'hls' || best.kind === 'mp4') ? { url: best.url, kind: best.kind } : null;
}
