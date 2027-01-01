/**
 * Per-tab, per-frame store of media URLs the worker saw on the network
 * ("Work on all sites" only). Pure: no chrome.* here, so it is unit tested and
 * the worker mirrors snapshots to chrome.storage.session itself.
 */
import { parseHttpUrl, type SourceCandidate } from '../shared/contracts';
import { classifyPath } from '../shared/classify';

export type MediaKind = 'hls' | 'mp4' | 'dash';

interface RecordInput {
  tabId: number;
  frameId: number;
  url: string;
  contentType?: string;
  /** The document that made the request (webRequest documentId). */
  documentId?: string;
  /** Bytes in the whole file, from a player's own first request. */
  size?: number;
}

export interface RegistryEntry {
  url: string;
  kind: MediaKind;
  contentType?: string;
  /** Only that document is served the entry; an entry without one is served to every document of its frame. */
  documentId?: string;
  size?: number;
}

/**
 * Tabs, then each tab's frames, least recently active first, so a restarted worker evicts in
 * the same order (object keys would come back in numeric order and make frame 0 the oldest).
 * Entries newest first.
 */
type RegistrySnapshot = [tabId: number, frames: [frameId: number, entries: RegistryEntry[]][]][];

export const MAX_PER_FRAME = 20;
/**
 * Eviction follows each tab's last media request, not which tab is in use, so the cap is wide
 * enough that open tabs playing elsewhere do not push out the one being clipped.
 */
export const MAX_TABS = 100;
/** Ad and embed iframes come and go without an event; the least recently active frame goes first. */
export const MAX_FRAMES_PER_TAB = 16;
/** Chrome's document ids are 32 hex digits; a longer stored value is junk. */
const MAX_DOC_ID = 64;

/** Playlists, manifests and progressive MP4s of http(s) URLs only; segments (.ts, .m4s) are not candidates. */
export function classifyMedia(url: string, contentType?: string): MediaKind | null {
  const parsed = parseHttpUrl(url);
  if (!parsed) return null;
  const kind = classifyPath(parsed.pathname.toLowerCase(), contentType);
  return kind === 'unknown' ? null : kind;
}

const KIND_SCORE: Record<MediaKind, number> = { hls: 3, mp4: 2, dash: 1 };

// Reinsert at the newest end. Keep the mirror in the same eviction order.
function touch<T>(map: Map<number, T>, key: number, value: T, cap: number): boolean {
  if ([...map.keys()].at(-1) === key) return false;
  map.delete(key);
  map.set(key, value);
  if (map.size > cap) map.delete(map.keys().next().value!);
  return true;
}

export class MediaRegistry {
  /** Map order is recency of activity: the oldest tab is evicted first. */
  private tabs = new Map<number, Map<number, RegistryEntry[]>>();

  /** Return true on a change. If a new entry needs verification, defer it
   * to the caller and don't store or promote its tab until verified. */
  record(input: RecordInput, verify?: () => void): boolean {
    const { tabId, frameId, url, contentType, documentId, size } = input;
    if (!validId(tabId) || !validId(frameId)) return false;
    const kind = classifyMedia(url, contentType);
    if (!kind) return false;

    const frames = this.tabs.get(tabId) ?? new Map<number, RegistryEntry[]>();
    const prev = frames.get(frameId) ?? [];
    const ct = contentType?.slice(0, 200);
    const add = adds(prev, kind, url, ct, documentId, size);
    if (add && verify) {
      verify();
      return false;
    }
    const tabMoved = touch(this.tabs, tabId, frames, MAX_TABS);
    const moved = touch(frames, frameId, prev, MAX_FRAMES_PER_TAB) || tabMoved;

    // Nothing to store unless the order above moved. The list order is first seen.
    if (!add) return moved;
    const same = (e: RegistryEntry): boolean => e.documentId === documentId;
    // A new observation replaces only this document's entry for the URL. Another document's stays: a
    // late response of the page before must not take the open page's entry, which get() serves only
    // to its own document. A reload's new document gets its own entry.
    const list = prev.filter((e) => e.url !== url || !same(e));
    list.unshift({ url, kind, contentType: ct, documentId, size: size ?? prev.find((e) => e.url === url && same(e))?.size });
    // Over the cap a playlist goes last: it is the best source a frame has. Which document is the
    // open one is not known here (a late response of the page before records too), so the oldest MP4
    // or DASH entry of a document other than this one goes first, then the oldest MP4 or DASH entry,
    // then the oldest entry of another document, then the oldest entry.
    while (list.length > MAX_PER_FRAME) {
      // Preserve HLS first, then prefer the current document. A tie evicts the oldest.
      const ranks = list.map((e) => (e.kind === 'hls' ? 2 : 0) + +same(e));
      list.splice(ranks.lastIndexOf(Math.min(...ranks)), 1);
    }
    frames.set(frameId, list);
    return true;
  }

  /**
   * The frame's entries for the asking document: its own, and those without a document id.
   * A response that outlives its document (a keepalive fetch) is recorded after the next document's
   * load cleared the frame; its documentId keeps it from that next document. Without `documentId`
   * (the e2e hook) every entry is returned.
   */
  get(tabId: number, frameId: number, documentId?: string): SourceCandidate[] {
    const list = (this.tabs.get(tabId)?.get(frameId) ?? []).filter(
      (e) => !documentId || !e.documentId || e.documentId === documentId,
    );
    return list
      .map((e, i): SourceCandidate => {
        const c: SourceCandidate = {
          url: e.url,
          kind: e.kind,
          from: 'registry',
          // Kind dominates; within a kind the newest wins.
          score: KIND_SCORE[e.kind] + (MAX_PER_FRAME - i) / (MAX_PER_FRAME + 1),
        };
        if (e.contentType) c.contentType = e.contentType;
        if (e.size) c.size = e.size;
        return c;
      })
      .sort((a, b) => b.score - a.score);
  }

  clearFrame(tabId: number, frameId: number): boolean {
    const frames = this.tabs.get(tabId);
    if (!frames?.delete(frameId)) return false;
    if (frames.size === 0) this.tabs.delete(tabId);
    return true;
  }

  clearTab(tabId: number): boolean {
    return this.tabs.delete(tabId);
  }

  clearAll(): boolean {
    const had = this.tabs.size > 0;
    this.tabs.clear();
    return had;
  }

  toJSON(): RegistrySnapshot {
    return [...this.tabs].map(([tabId, frames]) => [tabId, [...frames]]);
  }

  /** Rebuilds from a stored snapshot, re-validating every entry (storage is not trusted blindly). */
  static from(snapshot: unknown): MediaRegistry {
    const reg = new MediaRegistry();
    // Replayed in stored order (least recently active first), so record() rebuilds the same order.
    const rows = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
    for (const tab of rows(snapshot)) {
      const [tabId, frames] = rows(tab);
      for (const frame of rows(frames)) {
        const [frameId, entries] = rows(frame);
        if (!validId(tabId) || !validId(frameId)) continue;
        for (const e of rows(entries).toReversed()) {
          const { url, contentType, documentId, size } = (e ?? {}) as Record<string, unknown>;
          if (typeof url === 'string') reg.record({
            tabId, frameId, url,
            contentType: typeof contentType === 'string' ? contentType : undefined,
            documentId: typeof documentId === 'string' && documentId.length <= MAX_DOC_ID ? documentId : undefined,
            size: validId(size) ? size : undefined,
          });
        }
      }
    }
    return reg;
  }
}

/** Only non-root folders can claim MP4 segments. Both URLs passed classifyMedia. */
/**
 * False when the document's list already covers this request: a live playlist refresh (often video and
 * audio playlists in turn) or an MP4 range request repeats a URL, and an .mp4 under a playlist's folder is
 * one of its fMP4 segments (fileSequence12.mp4), not a video. Another document's playlist is not this page's.
 */
function adds(prev: RegistryEntry[], kind: MediaKind, url: string, ct: string | undefined, documentId?: string, size?: number): boolean {
  return !prev.some((e) => e.documentId === documentId &&
    ((e.url === url && e.contentType === ct && (!size || e.size === size)) || (kind === 'mp4' && e.kind === 'hls' && isUnderPlaylist(url, e.url))));
}

function isUnderPlaylist(url: string, playlist: string): boolean {
  const folder = new URL('.', playlist);
  return folder.pathname !== '/' && url.startsWith(folder.href);
}

export function validId(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 0;
}
