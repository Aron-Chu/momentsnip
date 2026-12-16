/**
 * Per-tab, per-frame store of media URLs the worker saw on the network
 * ("Work on all sites" only). Pure: no chrome.* here, so it is unit tested and
 * the worker mirrors snapshots to chrome.storage.session itself.
 */
import { MAX_URL, type SourceCandidate } from '../shared/contracts';
import { classifyUrl } from '../shared/classify';

export type MediaKind = 'hls' | 'mp4' | 'dash';

interface RecordInput {
  tabId: number;
  frameId: number;
  url: string;
  contentType?: string;
  /** The document that made the request (webRequest documentId). */
  documentId?: string;
}

export interface RegistryEntry {
  url: string;
  kind: MediaKind;
  contentType?: string;
  /** Only that document is served the entry; an entry without one is served to every document of its frame. */
  documentId?: string;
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
  try {
    const { protocol } = new URL(url);
    if (protocol !== 'http:' && protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const kind = classifyUrl(url, contentType);
  return kind === 'unknown' ? null : kind;
}

const KIND_SCORE: Record<MediaKind, number> = { hls: 3, mp4: 2, dash: 1 };

export class MediaRegistry {
  /** Map order is recency of activity: the oldest tab is evicted first. */
  private tabs = new Map<number, Map<number, RegistryEntry[]>>();

  /** Returns true when the store changed. */
  record(input: RecordInput): boolean {
    const { tabId, frameId, url, contentType, documentId } = input;
    if (!validId(tabId) || !validId(frameId)) return false;
    if (url.length > MAX_URL) return false;
    const kind = classifyMedia(url, contentType);
    if (!kind) return false;

    let frames = this.tabs.get(tabId);
    // A request from a tab or frame that was not the most recently active moves it up the eviction
    // order: a change to store even when the entry repeats, so a restarted worker evicts the same one.
    let moved = [...this.tabs.keys()].at(-1) !== tabId;
    if (frames) this.tabs.delete(tabId);
    else frames = new Map();
    this.tabs.set(tabId, frames);
    while (this.tabs.size > MAX_TABS) {
      const oldest = this.tabs.keys().next().value as number;
      this.tabs.delete(oldest);
    }

    moved ||= [...frames.keys()].at(-1) !== frameId;
    const prev = frames.get(frameId) ?? [];
    frames.delete(frameId);
    frames.set(frameId, prev);
    while (frames.size > MAX_FRAMES_PER_TAB) frames.delete(frames.keys().next().value as number);

    const ct = contentType?.slice(0, 200);
    // A live playlist refresh (often video and audio playlists in turn) or an MP4 range request
    // repeats a URL the frame already has: nothing to store unless the order above moved.
    // The list order is first seen.
    if (prev.some((e) => e.url === url && e.contentType === ct && e.documentId === documentId)) return moved;
    // An .mp4 under a known playlist's folder is one of its fMP4 segments (fileSequence12.mp4), not a video.
    // Only a playlist of the same document claims it: another document's playlist is not this page's.
    const same = (e: RegistryEntry): boolean => e.documentId === documentId;
    if (kind === 'mp4' && prev.some((e) => e.kind === 'hls' && same(e) && isUnderPlaylist(url, e.url))) return moved;
    // A new observation replaces only this document's entry for the URL. Another document's stays: a
    // late response of the page before must not take the open page's entry, which get() serves only
    // to its own document. A reload's new document gets its own entry.
    const list = prev.filter((e) => e.url !== url || !same(e));
    const entry: RegistryEntry = { url, kind };
    if (ct) entry.contentType = ct;
    if (documentId) entry.documentId = documentId;
    list.unshift(entry);
    // Over the cap a playlist goes last: it is the best source a frame has. Which document is the
    // open one is not known here (a late response of the page before records too), so the oldest MP4
    // or DASH entry of a document other than this one goes first, then the oldest MP4 or DASH entry,
    // then the oldest entry of another document, then the oldest entry.
    while (list.length > MAX_PER_FRAME) {
      let i = list.findLastIndex((e) => !same(e) && e.kind !== 'hls');
      if (i < 0) i = list.findLastIndex((e) => e.kind !== 'hls');
      if (i < 0) i = list.findLastIndex((e) => !same(e));
      list.splice(i < 0 ? -1 : i, 1);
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
    for (const tab of Array.isArray(snapshot) ? snapshot : []) {
      if (!Array.isArray(tab) || !Array.isArray(tab[1])) continue;
      const tabId: unknown = tab[0];
      for (const frame of tab[1] as unknown[]) {
        if (!Array.isArray(frame) || !Array.isArray(frame[1])) continue;
        const frameId: unknown = frame[0];
        const list = frame[1] as unknown[];
        if (typeof tabId !== 'number' || typeof frameId !== 'number') continue;
        // Oldest first so record() leaves the newest at the front.
        for (const e of [...list].reverse()) {
          if (!e || typeof e !== 'object') continue;
          // Older snapshots also stored a time, and none stored a documentId; only url, contentType
          // and documentId are read.
          const { url, contentType, documentId } = e as Record<string, unknown>;
          if (typeof url !== 'string') continue;
          reg.record({
            tabId,
            frameId,
            url,
            ...(typeof contentType === 'string' ? { contentType } : {}),
            ...(typeof documentId === 'string' && documentId.length <= MAX_DOC_ID ? { documentId } : {}),
          });
        }
      }
    }
    return reg;
  }
}

/** The URL up to and including the last '/' of its path, without query or fragment. */
function folderOf(url: string): string {
  const path = url.split(/[?#]/, 1)[0]!;
  return path.slice(0, path.lastIndexOf('/') + 1);
}

/**
 * True when url sits in the playlist's folder. A playlist at the host root claims nothing:
 * its folder would be the whole host, so every real MP4 there would look like a segment.
 */
function isUnderPlaylist(url: string, playlist: string): boolean {
  const folder = folderOf(playlist);
  try {
    if (new URL(folder).pathname === '/') return false;
  } catch {
    return false;
  }
  return url.startsWith(folder);
}

function validId(n: number): boolean {
  return Number.isInteger(n) && n >= 0;
}
