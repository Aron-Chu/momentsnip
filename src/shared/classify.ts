/**
 * The one pure media-URL classifier, shared by page-side detection
 * (src/detect/sources.ts) and the worker's request registry
 * (src/background/registry.ts). No DOM, no chrome.*.
 */
import type { SourceKind } from './contracts';

const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];
const MP4_TYPES = ['video/mp4', 'video/quicktime', 'video/x-m4v'];

// Segments, init segments, audio-only pieces, subtitles and images: never the playable source.
const IGNORED_EXT = /\.(ts|m4s|m4a|m4f|aac|mp3|ac3|ec3|cmfa|cmfv|vtt|webvtt|srt|ttml|dfxp|key|jpe?g|png|gif|webp|avif|svg|ico|js|css|json|html?)$/i;
const SEGMENT_NAME = /(^|[/_.-])(init|seg|segment|chunk|frag|fragment)[\w-]*\.(mp4|m4v)$/i;
export const MASTER_NAME = /master|playlist|index/i;

export function pathOf(url: string): string {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch {
    return url.split(/[?#]/)[0]!.toLowerCase();
  }
}

/**
 * `own`: the URL is the element's own source (its currentSrc or src). The element plays it, so it is
 * a whole file even when its name looks like a segment ("segment-news.mp4", "initial-d.mp4").
 */
export function isIgnored(url: string, contentType?: string, own = false): boolean {
  return classifyPath(pathOf(url), contentType, own) === null;
}

export function classifyUrl(url: string, contentType?: string, own = false): SourceKind {
  return classifyPath(pathOf(url), contentType, own) ?? 'unknown';
}

/** Accept a lower-case pathname. Null excludes a resource, while unknown leaves it open to sniffing. */
export function classifyPath(path: string, contentType?: string, own = false): SourceKind | null {
  const ct = contentType?.split(';')[0]!.trim().toLowerCase();
  // Audio-labelled HLS playlists override filename exclusions, as before.
  if (ct?.startsWith('audio/')) return HLS_TYPES.includes(ct) ? 'hls' : null;
  if (ct && /^(image|text\/vtt|text\/css|text\/html|application\/javascript)/.test(ct)) return null;
  if (ct === 'video/mp2t' || ct === 'video/iso.segment') return null;
  if (IGNORED_EXT.test(path) || (!own && SEGMENT_NAME.test(path))) return null;
  if (ct) {
    if (HLS_TYPES.includes(ct)) return 'hls';
    if (MP4_TYPES.includes(ct)) return 'mp4';
    if (ct === 'application/dash+xml') return 'dash';
  }
  if (/\.m3u8?$/.test(path)) return 'hls';
  if (/\.(mp4|m4v|mov)$/.test(path)) return 'mp4';
  if (/\.mpd$/.test(path)) return 'dash';
  return 'unknown';
}
