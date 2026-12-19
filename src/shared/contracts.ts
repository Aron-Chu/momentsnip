/**
 * Momentsnip shared contracts.
 *
 * This file is the seam between modules that are built in parallel. Change it
 * only in the integration step, never from inside a module, and keep it free of
 * runtime code that touches `chrome.*` or the DOM (it is imported everywhere,
 * including the 3 KB boot script and unit tests).
 */

// ---------------------------------------------------------------------------
// Build-time constants (replaced by esbuild `define`; see scripts/build.mjs)
// ---------------------------------------------------------------------------

declare const __PC_TARGET__: 'dev' | 'store' | 'e2e' | 'e2e-power';
declare const __PC_BLOCKED_HOSTS__: string[];
declare const __PC_E2E__: boolean;
declare global {
  /**
   * The editor hand-off (Tiltup) is in this build: `handoffFor` in scripts/build-config.mjs. Read it
   * bare, never through an exported constant, so esbuild drops the hand-off code from builds without it.
   */
  const __PC_HANDOFF__: boolean;
}

export const BUILD_TARGET: 'dev' | 'store' | 'e2e' | 'e2e-power' =
  typeof __PC_TARGET__ === 'undefined' ? 'dev' : __PC_TARGET__;
/** Host suffixes Momentsnip refuses to run on in this build (requirement R8). */
export const BLOCKED_HOSTS: readonly string[] =
  typeof __PC_BLOCKED_HOSTS__ === 'undefined' ? [] : __PC_BLOCKED_HOSTS__;
export const IS_E2E: boolean = typeof __PC_E2E__ === 'undefined' ? false : __PC_E2E__;

// ---------------------------------------------------------------------------
// Limits (REQUIREMENTS §2, §5)
// ---------------------------------------------------------------------------

export const MAX_FAST_CLIP = 600;

export const LIMITS = {
  /** Shortest clip, seconds. */
  minClip: 1,
  /** Longest fast-copy clip, seconds. */
  maxFastClip: MAX_FAST_CLIP,
  /** Longest real-time recording, seconds. */
  maxRecordClip: 300,
  /** Default selection length when the bar opens, seconds. */
  defaultClip: 30,
  /** A video must be at least this big on screen to be eligible. */
  minVideoWidth: 200,
  minVideoHeight: 112,
  /** Keyboard steps, seconds. */
  stepFine: 0.1,
  stepCoarse: 1,
  stepPage: 10,
} as const;

// ---------------------------------------------------------------------------
// Video + sources
// ---------------------------------------------------------------------------

export interface ClipRange {
  /** Seconds on the video's own timeline. */
  start: number;
  end: number;
}

export type TimeSpan = readonly [start: number, end: number];

/** A snapshot of what the page's <video> can tell us. */
export interface VideoFacts {
  /** Seconds; `Infinity` for live. */
  duration: number;
  live: boolean;
  /** The window the user can select in. For VOD: 0..duration. */
  windowStart: number;
  windowEnd: number;
  currentTime: number;
  /** Intrinsic size, 0 when unknown. */
  videoWidth: number;
  videoHeight: number;
}

export type SourceKind = 'hls' | 'mp4' | 'dash' | 'unknown';

export type SourceOrigin = 'currentSrc' | 'source-tag' | 'resource-timing' | 'registry';

export interface SourceCandidate {
  /** Absolute http(s) URL. Never a blob: or data: URL. */
  url: string;
  kind: SourceKind;
  from: SourceOrigin;
  contentType?: string;
  /** Higher is more likely to be the playing video. */
  score: number;
}

/** Real things worth drawing on the timeline (requirement R2: no fake data). */
export interface TimelineMarks {
  /** HLS segment boundaries, seconds, ascending. */
  segments?: number[];
  /** Chapter starts from text tracks of kind "chapters". */
  chapters?: { time: number; label: string }[];
}

export interface HlsProbe {
  isMaster: boolean;
  live: boolean;
  /** Heights of the variants in a master playlist, descending, deduplicated. */
  heights: number[];
  /** True when any key tag uses a method other than NONE or AES-128. */
  protected: boolean;
  /** Segment boundaries of a media playlist, seconds, ascending. */
  segments: number[];
  /** Total duration of a VOD media playlist, seconds. */
  duration: number;
  /**
   * Media sequence number of the segment after the last one listed: it starts at the last boundary.
   * A live playlist slides, and this number names the same media on every later read.
   */
  endSequence: number;
}

export type ClipMode = 'fast' | 'record';

export type StopReason =
  | 'drm'
  | 'blocked-host'
  | 'no-video'
  | 'too-small'
  | 'needs-all-sites';

// ---------------------------------------------------------------------------
// Engine (fast copy)
// ---------------------------------------------------------------------------

export interface EngineRequest {
  url: string;
  kind: 'hls' | 'mp4';
  start: number;
  end: number;
  /** Pick the best HLS variant at or under this height. Omit for the highest. */
  maxHeight?: number;
  /**
   * Live HLS: media segment `sequence` starts at `time` on the timeline of `start` and `end` (the
   * playlist read they were measured on). The engine moves the range onto its own read of the
   * playlist through that segment, so a window that slid in between does not shift the clip.
   */
  anchor?: { sequence: number; time: number };
}

export interface EngineInfo {
  container: string;
  videoCodec: string | null;
  audioCodec: string | null;
  height: number | null;
  /** Bytes fetched from the network, when the engine could count them. */
  bytesFetched: number | null;
}

export interface EngineResult {
  blob: Blob;
  mime: 'video/mp4';
  info: EngineInfo;
}

/** The service worker only needs this error. Keep the other engine messages out of its bundle. */
export const LOCAL_ADDRESS = 'pc:local-address';

/**
 * Fixed `ClipError.message` values the engine uses when one code needs two
 * different user sentences. They cross the page / worker / offscreen
 * boundaries unchanged, so compare against these, never against translated text.
 */
export const ENGINE_MSG = {
  /** code 'blocked': the target is a loopback, private or link-local address (extension-context copy only). */
  localAddress: LOCAL_ADDRESS,
  /** code 'too-large': "download the whole file" was chosen and the whole file is over the limit. */
  wholeFileTooLarge: 'pc:whole-file-too-large',
  /** code 'unknown': a live window moved on so far that the chosen section can no longer be cut exactly. */
  liveMoved: 'pc:live-moved',
  /** code 'unknown': the live playlist of the chosen quality listed no segment, so the range could not be placed on it. */
  qualityUnchecked: 'pc:quality-unchecked',
} as const;

/**
 * Seconds a live range may reach past the playlist it is cut from and still count as inside it: float
 * slack only, far less than a frame. Both the bar's controller and the engine check against it.
 */
export const LIVE_SLACK = 0.001;

export type ClipErrorCode =
  | 'cors' // the page context may not read this URL
  | 'network' // request failed after retries
  | 'no-range' // server ignores Range; a section would download the whole file
  | 'unsupported' // container/codec the engine cannot copy
  | 'drm' // protected stream found while reading
  | 'cancelled'
  | 'too-large'
  | 'interrupted' // recording only: tab hidden, source changed, ad started
  | 'blocked' // the media URL, a variant, a segment or a redirect target is on BLOCKED_HOSTS (R8)
  | 'refused' // the media server answered 401/403/404/410: retrying as-is cannot work
  | 'stale' // the extension was updated or reloaded under this page: only a page reload helps
  | 'unknown';

export class ClipError extends Error {
  readonly code: ClipErrorCode;
  constructor(code: ClipErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ClipError';
    this.code = code;
  }
}

/**
 * Any thrown value as a ClipError. content/engine.js is its own bundle with its own ClipError
 * class, so its errors are matched by name and code, not instanceof. An abort is 'cancelled'.
 */
export function toClipError(e: unknown): ClipError {
  if (e instanceof ClipError) return e;
  const name = (e as { name?: unknown } | null)?.name;
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : String(e);
  if (name === 'ClipError' && typeof code === 'string') return new ClipError(code as ClipErrorCode, message);
  return new ClipError(name === 'AbortError' ? 'cancelled' : 'unknown', message);
}

export interface EngineRunOptions {
  /** 0..1, already throttled to at most ~10 calls a second by the engine. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /**
   * Fast copy only: the server ignores Range, and the user chose to download
   * the whole file and trim it. Without this the engine throws 'no-range'.
   */
  allowFullDownload?: boolean;
}

/** Extra engine options for the extension-context copy (the offscreen document). */
export interface ExtEngineRunOptions extends EngineRunOptions {
  fetchFn?: typeof fetch;
  /**
   * Refuse loopback, private, link-local and .localhost targets, which the page itself could not read.
   * The check reads the final URL once the browser has followed redirects, so a redirected request
   * has already been sent when it stops the run; nothing from it is read or saved.
   */
  refuseLocal?: boolean;
}

/** What `content/engine.js` installs on the global of the page's isolated world and of the offscreen document. */
export interface MomentsnipEngine {
  clip(req: EngineRequest, opts?: ExtEngineRunOptions): Promise<EngineResult>;
}

export const ENGINE_GLOBAL = '__momentsnipEngine';

// ---------------------------------------------------------------------------
// Recorder (real-time fallback)
// ---------------------------------------------------------------------------

export interface RecordResult {
  blob: Blob;
  mime: string; // e.g. "video/webm;codecs=vp9,opus"
  /** Seconds actually recorded. */
  duration: number;
}

export interface Recorder {
  record(video: HTMLVideoElement, range: ClipRange, opts?: EngineRunOptions): Promise<RecordResult>;
}

// ---------------------------------------------------------------------------
// Clip bar UI
// ---------------------------------------------------------------------------

export type BarActionId = 'record-instead' | 'retry' | 'continue-full-download' | 'open-handoff' | 'dismiss';

export interface BarAction {
  id: BarActionId;
  /** Already-localized label. */
  label: string;
  primary?: boolean;
}

export type BarState =
  | { kind: 'ready' }
  | { kind: 'saving'; fraction: number }
  | { kind: 'recording'; fraction: number }
  /** `confirmed`: Chrome reported the download complete (the extension saved it). Without it the page only
   *  handed the file to the browser, which says nothing about how the download ends. */
  | { kind: 'saved'; filename: string; actions: BarAction[]; confirmed?: true }
  | { kind: 'notice'; tone: 'info' | 'warn' | 'error'; message: string; actions: BarAction[] }
  | { kind: 'stop'; reason: StopReason; message: string };

export interface BarModel {
  /** Selectable window, seconds. */
  windowStart: number;
  windowEnd: number;
  range: ClipRange;
  /** Playback position, seconds. */
  playhead: number;
  mode: ClipMode;
  state: BarState;
  buffered: TimeSpan[];
  /** Parts the user has already watched (video.played). */
  played: TimeSpan[];
  /**
   * Already-localized detail for the mode chip, without the mode name:
   * "MP4 · 360p", "HLS · 1080p", or "30 s takes 30 s" when recording. May be empty.
   */
  modeDetail: string;
  /** Intrinsic picture exceeds the pixel count of a 1080p frame. */
  highResolution?: boolean;
  /** True while "Play selection" is playing: the control shows Pause and stops it. */
  playingSelection?: boolean;
  marks: TimelineMarks;
  /** Variant heights; the quality control shows only when length > 1. */
  heights: number[];
  /** Selected height, or null for "best". */
  height: number | null;
  /** Longest range allowed in the current mode, seconds. */
  maxClip: number;
  /** Whether a Tiltup address is set (builds with the hand-off only). */
  handoff?: boolean;
}

export type RangeEdge = 'start' | 'end' | 'both';

export interface BarCallbacks {
  /**
   * The user moved the range. `phase: 'drag'` fires continuously (use it for
   * the live seek preview); `'commit'` fires once when the gesture ends.
   */
  onRangeChange(range: ClipRange, edge: RangeEdge, phase: 'drag' | 'commit'): void;
  onSave(): void;
  /** Cancel a running save/recording. */
  onCancel(): void;
  onClose(): void;
  onAction(id: BarActionId): void;
  onPlaySelection(): void;
  onHeight(height: number | null): void;
  /** A plain click (no drag) on the timeline: seek the video there, seconds. Optional. */
  onSeek?(time: number): void;
}

export interface ClipBar {
  /** The host element (carries the closed shadow root). */
  readonly el: HTMLElement;
  update(patch: Partial<BarModel>): void;
  /** Re-anchor to the video's current on-screen rect. Cheap; call from rAF only while needed. */
  place(videoRect: DOMRectReadOnly, viewport: { width: number; height: number }): void;
  focus(): void;
  destroy(): void;
}

// ---------------------------------------------------------------------------
// Settings (chrome.storage.sync)
// ---------------------------------------------------------------------------

export interface Settings {
  /** Tiltup base address for the "Open Tiltup" hand-off (+ /editor); empty hides it. Builds with the hand-off only. */
  handoffUrl: string;
}

export const DEFAULT_SETTINGS: Settings = { handoffUrl: '' };
export const POWER: chrome.permissions.Permissions = { origins: ['<all_urls>'], permissions: ['webRequest', 'downloads'] };

export const SETTINGS_KEY = 'pc.settings';

/** Longest URL Momentsnip accepts from a page, a message or storage. */
export const MAX_URL = 4096;

/** Parse a bounded http(s) URL once for validation and classification. */
export function parseHttpUrl(v: unknown): URL | null {
  if (typeof v !== 'string' || v.length > MAX_URL) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

export function isHttpUrl(v: unknown): v is string {
  return parseHttpUrl(v) !== null;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** content/settings -> service worker (chrome.runtime.sendMessage). */
export type ToWorker =
  /** Inject content/engine.js into the sender's frame. */
  | { type: 'pc/inject-engine' }
  /** Media URLs the worker saw for the sender's tab+frame (empty unless "Work on all sites" is on). */
  | { type: 'pc/registry-get' }
  | { type: 'pc/status' }
  /**
   * Content (boot.js Clip pill) only: inject the picker into the sender's frame and activate it.
   * Refused (`ok: false`) without "Work on all sites". boot.js leaves the clicked video under
   * `Symbol.for('momentsnip.clicked')` in the frame's isolated world for the picker to take.
   */
  | { type: 'pc/activate-frame'; srcUrl?: string }
  /** Settings only: reflect a permission grant or revocation. */
  | { type: 'pc/power-changed' }
  /** Open the hand-off URL in a new tab. */
  | { type: 'pc/open-handoff' }
  /**
   * Content only: the user chose a Clip pill in the sender's frame while other frames of the tab
   * show pills from the same activation. The worker sends `pc/cancel-picking` to the tab's frames,
   * so a leftover pill elsewhere cannot open a second bar.
   */
  | { type: 'pc/picked' };

export interface WorkerReplies {
  'pc/inject-engine': { ok: true } | { ok: false; error: string };
  'pc/registry-get': { candidates: SourceCandidate[] };
  'pc/status': { allSites: boolean; settings: Settings; target: string };
  'pc/activate-frame': { ok: boolean; error?: string };
  'pc/power-changed': { allSites: boolean };
  'pc/open-handoff': { ok: boolean };
  'pc/picked': { ok: true };
}

/** service worker -> content (chrome.tabs.sendMessage). */
export type ToContent =
  /**
   * Start (or focus) the picker in this frame. `srcUrl` narrows to one video
   * (context menu). The worker sends this to every frame it could inject into
   * and adds up the replies.
   */
  | {
      type: 'pc/activate';
      srcUrl?: string;
      mode?: 'open' | 'pills';
      /**
       * Pills mode across several frames: this frame numbers its pills from
       * `first` (1-based) out of `total` in the whole tab, so every pill in
       * the tab has a different name ("Clip video 2 of 3").
       */
      first?: number;
      total?: number;
    }
  /**
   * Count eligible videos in this frame. A lone top frame with single set
   * may act once loaded and acknowledge with handled. Otherwise the worker
   * counts every frame without showing anything, then sends
   * `pc/activate` with mode 'open' to the one frame that holds the only
   * eligible video, or mode 'pills' to every frame that holds one when there
   * are several. One activation never opens more than one bar. Without `mode`
   * a frame behaves as 'open' (one eligible video opens the bar, more show pills).
   */
  | { type: 'pc/count'; single?: boolean }
  /** Wait once in the first loading document. The reply is false when picking ends early. */
  | { type: 'pc/settle' }
  /**
   * Top frame only: no frame found an eligible video. The picker chooses the
   * sentence ('needs-all-sites' when the page has iframes and all-sites is off).
   */
  | { type: 'pc/notice'; reason: 'no-video'; /** Videos found in any frame that were too small to clip. */ tooSmall?: number }
  | { type: 'pc/ping' }
  /** End picking in this frame (a pill was chosen in another frame); an open bar is left alone. */
  | { type: 'pc/cancel-picking' };

export interface ContentReplies {
  /** Eligible videos found in this frame (0 = this frame showed nothing). */
  'pc/activate': { videos: number; tooSmall: number };
  /**
   * `open` is true when this frame already has a clip bar open. The worker
   * then only focuses that bar (plain `pc/activate` to that frame) and shows
   * no pills anywhere: a second activation never leads to a second bar.
   */
  'pc/count': { videos: number; tooSmall: number; open?: boolean; loading?: boolean; handled?: boolean };
  'pc/settle': { ok: boolean };
  'pc/notice': { ok: true };
  'pc/ping': { ok: true };
  'pc/cancel-picking': { ok: true };
}

/**
 * Extension-context fast copy ("Work on all sites" only), for sources the page
 * itself may not read. A long-lived port from the content script to the worker;
 * the worker relays to the offscreen document and saves with chrome.downloads.
 */
export const EXT_CLIP_PORT = 'pc/ext-clip';
export type ExtClipIn =
  | { type: 'start'; req: EngineRequest; filename: string; allowFullDownload?: boolean }
  | { type: 'cancel' };
export type ExtClipOut =
  | { type: 'progress'; fraction: number }
  | { type: 'done'; filename: string; info: EngineInfo }
  | { type: 'error'; code: ClipErrorCode; message: string };

/** worker <-> offscreen document (chrome.runtime messages, `target: 'offscreen'`). */
export type ToOffscreen =
  | {
      target: 'offscreen';
      type: 'clip';
      id: string;
      req: EngineRequest;
      allowFullDownload?: boolean;
      /** The requesting page is itself on a local host, so local media targets are allowed (dev, e2e). */
      allowLocal?: boolean;
    }
  | { target: 'offscreen'; type: 'cancel'; id: string }
  | { target: 'offscreen'; type: 'revoke'; url: string };
export type FromOffscreen =
  | { source: 'offscreen'; type: 'progress'; id: string; fraction: number }
  | { source: 'offscreen'; type: 'done'; id: string; blobUrl: string; info: EngineInfo }
  | { source: 'offscreen'; type: 'error'; id: string; code: ClipErrorCode; message: string };

// ---------------------------------------------------------------------------
// Small pure helpers shared by every bundle
// ---------------------------------------------------------------------------

export function isBlockedHost(hostname: string, blocked: readonly string[] = BLOCKED_HOSTS): boolean {
  // "www.example.com." is the same host as "www.example.com".
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  return blocked.some((b) => h === b || h.endsWith('.' + b));
}

/**
 * True when `url` (absolute, any scheme) points at a blocked host. Every place
 * that is about to read or record media checks the media URL with this, not
 * only the page's own hostname. Unparseable input is not blocked.
 */
export function isBlockedUrl(url: string | undefined, blocked: readonly string[] = BLOCKED_HOSTS): boolean {
  try {
    return !!url && isBlockedHost(new URL(url).hostname, blocked);
  } catch {
    return false;
  }
}

/**
 * True for a literal loopback, private, link-local or unspecified IP address, and for
 * localhost and *.localhost. Names that only resolve to such an address are not caught.
 */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (v4) return localV4Prefix(Number(v4[1]), Number(v4[2]));
  if (!h.includes(':')) return false;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    return localV4Prefix(hi >> 8, hi & 255);
  }
  return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
}

// The blocked IPv4 ranges depend only on the first two octets, including IPv4 mapped into IPv6.
function localV4Prefix(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** isLocalHost for an absolute URL. Unparseable input is not local. */
export function isLocalUrl(url: string): boolean {
  try {
    return isLocalHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
