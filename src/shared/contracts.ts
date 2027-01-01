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

/** Esc typed in one of these belongs to the page (DESIGN §6: never from page inputs or dialogs). */
export const PAGE_ESC = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),dialog,[role=dialog],[role=alertdialog]';

export const MAX_FAST_CLIP = 600;

export const LIMITS = {
  /** Shortest clip, seconds. */
  minClip: 1,
  /** Longest fast-copy clip, seconds. */
  maxFastClip: MAX_FAST_CLIP,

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
  /** Bytes in the whole file, as the server told the player ("Work on all sites" only). */
  size?: number | undefined;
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
  /** True when any key tag uses a method other than NONE (AES-128 included): encrypted media is never copied. */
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

/** `none`: no file of this video has been found that Momentsnip can copy. */
export type ClipMode = 'fast' | 'none';

export type StopReason =
  | 'drm'
  | 'blocked-host'
  | 'blocked-player'
  | 'offscreen'
  | 'interrupted-player'
  | 'no-video'
  | 'too-small'
  | 'needs-all-sites';

// ---------------------------------------------------------------------------
// Engine (fast copy)
// ---------------------------------------------------------------------------

export interface EngineRequest {
  /** `mp4` is any single file: MP4, MOV or WebM, also a blob: file the page made (page engine only). */
  url: string;
  kind: 'hls' | 'mp4' | 'dash';
  /** The file of an <audio> element in step with the video, used when `url` holds no sound. */
  soundUrl?: string;
  /** The player has decoded sound, so a copy without any would be wrong. */
  heard?: true;
  /** Seconds the player's video lasts, when nothing else ties `url` to it: a file of another length is refused. */
  length?: number;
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
  /** The player opened `url` itself, so its own request says how long that file is. For a copy outside the page. */
  direct?: true;
  /** Bytes in the file the player opened. The worker fills it in for `direct`. */
  size?: number;
}

export interface EngineInfo {
  container: string;
  videoCodec: string | null;
  audioCodec: string | null;
  height: number | null;
  /** Bytes fetched from the network, when the engine could count them. */
  bytesFetched: number | null;
  /**
   * The file itself starts on the chosen frame: 'copy' (a key frame lies there, or at most 0.1 s before it) or
   * 'encoded' (the picture was encoded again). Absent when it starts earlier, with `lead` hidden seconds.
   */
  exact?: 'copy' | 'encoded';
  /** Seconds before the start that a copied file still holds, hidden from players by its edit list. */
  lead?: number;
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
 * boundaries unchanged, so compare against these, never against translated text. An enum, not an object: the build
 * writes each value where it is used, and no bundle carries the ones it never names.
 */
export enum ENGINE_MSG {
  /** code 'blocked': the target is a loopback, private or link-local address (extension-context copy only). */
  localAddress = 'pc:local-address',
  /** code 'too-large': "download the whole file" was chosen and the whole file is over the limit. */
  wholeFileTooLarge = 'pc:whole-file-too-large',
  /** code 'unknown': a live window moved on so far that the chosen section can no longer be cut exactly. */
  liveMoved = 'pc:live-moved',
  /** code 'unknown': the live playlist of the chosen quality listed no segment, so the range could not be placed on it. */
  qualityUnchecked = 'pc:quality-unchecked',
  /** code 'unsupported': the player was heard, but no file Momentsnip can read holds its sound. */
  noSound = 'pc:no-sound',
  /** code 'unsupported': the file is not as long as the video the player shows, so it is another one. */
  otherLength = 'pc:other-length',
  /** code 'unsupported': the section runs across a change of the stream's setup, such as into a stitched-in ad. */
  mixedParts = 'pc:mixed-parts',
  /** code 'unsupported': the file shows another picture than the player did at the same moment. */
  otherPicture = 'pc:other-picture',
  /** code 'unsupported': the page's list of requests has gaps, and nothing else says that this file is the video's. */
  unsure = 'pc:unsure',
  /** code 'unsupported': the site put another file at this address after the player read it. */
  changed = 'pc:changed',
  /** code 'unsupported': nothing could be compared with the player: neither its picture nor its file. */
  unchecked = 'pc:unchecked',
}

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
  | 'blocked' // the media URL, a variant, a segment or a redirect target is on BLOCKED_HOSTS (R8)
  | 'refused' // the media server answered 401/403/404/410: retrying as-is cannot work
  | 'stale' // the extension was updated or reloaded under this page: only a page reload helps
  | 'unknown';

export class ClipError extends Error {
  /**
   * content/engine.js is its own bundle with its own copy of this class, and errors cross both ways: a page
   * reader handed to the engine throws the bar's. So one is known by its name, whichever copy made it.
   */
  static override [Symbol.hasInstance](e: unknown): boolean {
    return (e as Error | null)?.name === 'ClipError';
  }
  readonly code: ClipErrorCode;
  constructor(code: ClipErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'ClipError';
    this.code = code;
  }
}

/** Any thrown value as a ClipError. An abort is 'cancelled'. */
export function toClipError(e: unknown): ClipError {
  if (e instanceof ClipError) return e;
  return new ClipError((e as Error | null)?.name === 'AbortError' ? 'cancelled' : 'unknown', e instanceof Error ? e.message : String(e));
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
  /** Given for a file that was worked out from the page's requests: it must show what the player shows. */
  check?: PictureCheck;
}

/** A player's picture, small, and when it showed it. */
export interface Shot {
  time: number;
  picture: CanvasImageSource;
}

/** What a player showed (src/engine/same.ts), the newest first. */
export interface Look {
  readonly shots: readonly Shot[];
  shoot(): Shot | undefined;
  playing(): boolean;
}

/**
 * What a file's bytes were when the bar first read them. The index of an MP4 lists every sample's size, so another cut,
 * another sound or another film at the same address does not have the same one.
 */
export interface FileMarks {
  /** A short sum of each full piece of the file read so far, by its number. */
  pieces: Map<number, number>;
  /** Bytes in the whole file, when the server says. */
  size?: number | undefined;
  /** Something of it was compared with a later read, and was the same. */
  met?: boolean;
}

/** Reads small pictures of a finished video at times on the player's clock. Null when there is none. */
export interface FrameReader {
  (time: number): Promise<CanvasImageSource | null>;
  /** Reads the file's index, and resolves with what it was. */
  marks?(): Promise<FileMarks>;
}

export interface PictureCheck {
  look: Look;
  /** The strip's own reader of the same file. */
  frames?: (time: number) => Promise<CanvasImageSource | null>;
  /** What that reader found in the file when the bar opened. */
  marks?: Promise<FileMarks | undefined> | undefined;
  /** The file is at the player's own address. What stands there now may still be another. */
  direct?: boolean;
  /** Where the section starts on the player's clock. */
  start: number;
  /** What the page asked for already says that this file is the video's. */
  sure: boolean;
}

/** Extra engine options for the extension-context copy (the offscreen document). */
export interface ExtEngineRunOptions extends EngineRunOptions {
  maxOutputBytes?: number;
  /** What the file at `url` was before: another one is refused. */
  marks?: FileMarks | undefined;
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
  /** The DASH manifest `video` plays (src/detect/dash.ts). It is here because the bar's bundle has no room for it. */
  findDash?(cands: SourceCandidate[], video: HTMLVideoElement, fetchFn: typeof fetch, signal: AbortSignal): Promise<(HlsProbe & { url: string }) | null>;
  /** Reads a playlist (src/detect/hls-probe.ts). It is here because the bar's bundle has no room for it. */
  readHls?(url: string, fetchFn: typeof fetch, signal?: AbortSignal, maxHeight?: number): Promise<import('../detect/hls-probe').ParsedHls>;
  clip(req: EngineRequest, opts?: ExtEngineRunOptions): Promise<EngineResult>;
  /** Pictures of what `video` shows, for `check`. With a signal, it keeps some until that aborts. */
  look?(video: HTMLVideoElement, signal?: AbortSignal): Look;
  /** The page's list of requests does not hold all of them. */
  gaps?(): boolean;
  /** Hands a finished clip to Chrome's downloads, from the page (src/content/save.ts). Resolves with its blob URL. */
  save?(blob: Blob, filename: string): Promise<string>;
  /** Small pictures of a finished video at times on the player's clock, for the strip. Null when there is none. */
  frames?(req: Pick<EngineRequest, 'url' | 'kind' | 'length'>, opts?: ExtEngineRunOptions): FrameReader;
  /** This page's saves, in line (src/engine/queue.ts). It is here because the bar's bundle has no room for it. */
  queue?: SaveQueue;
}

/** What a save produced: the file name, and whether Chrome reported the download complete. */
export type Saved = {
  filename: string;
  confirmed?: true;
  note?: string;
  /** The bar stops showing `note`: the page keeps it from here on. `closed`: because the user closed the bar. */
  keep?(closed?: boolean): void;
};

export interface QueueJob {
  /** The file it will make. */
  name: string;
  seconds: number;
  /** Runs at once, beside the line and not in the list: a live window slides on, so its save never waits. */
  now?: boolean;
  /** Can run again: "Try again" in the panel calls it anew. */
  run(onProgress: (fraction: number) => void, signal: AbortSignal): Promise<Saved>;
  ctrl: AbortController;
  /** Below 0: it waits for the one before it. */
  onProgress(fraction: number): void;
  /** The bar still shows this save, so the bar says how it ended. */
  shown(): boolean;
  /** It failed: `hold` puts it back in the list, for a bar that closes on the failure. */
  onFail?(hold: () => void): void;
}

export interface SaveQueue {
  add(job: QueueJob): Promise<Saved>;
  /** Told how many saves wait or run, or -1 when only failed ones are left. */
  onSize?: (n: number) => void;
}

/** The panel (popup/queue.html) opens this port to every frame of its tab. */
export const QUEUE_PORT = 'pc-queue';

export interface QueueRow {
  id: string;
  name: string;
  seconds: number;
  state: 'waiting' | 'saving' | 'saved' | 'failed';
  fraction: number;
  error?: ClipErrorCode;
  confirmed?: true;
  /** What the file holds besides the section. Kept only while nothing else has shown it. */
  note?: string;
}
/** One frame's list. */
export type QueueView = { from: string; rows: QueueRow[]; /** Seconds to go, once known. */ left?: number };
export type QueueAsk = { do: 'remove' | 'retry'; id: string } | { do: 'clear' };

export const ENGINE_GLOBAL = '__momentsnipEngine';

// ---------------------------------------------------------------------------
// Clip bar UI
// ---------------------------------------------------------------------------

export type BarActionId = 'open-player' | 'retry' | 'continue-full-download' | 'open-handoff' | 'open-settings' | 'dismiss' | 'reload';

export interface BarAction {
  id: BarActionId;
  /** Already-localized label. */
  label: string;
  primary?: boolean;
}

export type BarState =
  | { kind: 'ready' }
  | { kind: 'saving'; /** Below 0: waiting for the save before it. */ fraction: number; /** Another section may be marked meanwhile. */ free?: boolean }

  /** `confirmed`: Chrome reported the download complete (the extension saved it). Without it the page only
   *  handed the file to the browser, which says nothing about how the download ends. */
  | { kind: 'saved'; filename: string; actions: BarAction[]; confirmed?: true; note?: string }
  | { kind: 'notice'; tone: 'info' | 'warn' | 'error'; message: string; actions: BarAction[] }
  | { kind: 'stop'; reason: StopReason; message: string; actions?: BarAction[] };

export interface BarModel {
  /** No file to copy yet, and the search for one is still running. */
  checkingSource?: boolean;
  /** A picture of the source at a time, for players whose file a second element cannot open. */
  frames?: (time: number) => Promise<CanvasImageSource | null>;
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
   * "MP4 · 360p", "HLS · 1080p". Empty when there is nothing to copy.
   */
  modeDetail: string;
  /** True while "Play selection" is playing: the control shows Pause and stops it. */
  playingSelection?: boolean;
  marks: TimelineMarks;
  /** Variant heights; the quality control shows only when length > 1. */
  heights: number[];
  /** Selected height, or null for "best". */
  height: number | null;
  /** Longest range allowed, seconds. */
  maxClip: number;
  /** Saves of this page that wait or run, whichever bar asked for them; -1 when only failed ones are left. */
  waiting?: number;
  /** "Work on all sites" is on: the Clip button on videos exists, so its settings mean something. */
  allSites?: boolean;
  /** Whether a Tiltup address is set (builds with the hand-off only). */
  handoff?: boolean;
}

export type RangeEdge = 'start' | 'end' | 'both';

export interface BarCallbacks {
  /** Attribute a temporary thumbnail seek to the bar, without changing the selection. */
  onFrameSeek?(time: number): void;
  /**
   * The user moved the range. `phase: 'drag'` fires continuously (use it for
   * the live seek preview); `'commit'` fires once when the gesture ends.
   */
  onRangeChange(range: ClipRange, edge: RangeEdge, phase: 'drag' | 'commit'): void;
  onSave(): void;
  /** Cancel a running save. */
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
// webRequest is required, so its listener can be attached as soon as <all_urls> is granted, without a restart
// (attachRequestListener in background/power.ts); it adds no install warning.
export const POWER: chrome.permissions.Permissions = { origins: ['<all_urls>'], permissions: ['downloads'] };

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
  | { type: 'pc/open-settings' }
  /** The sending frame, in a tab of its own: a player the page around it keeps from saving. */
  | { type: 'pc/open-player' }
  /** Did Chrome take this download? Only a build with all sites on may ask; without it the answer is yes. */
  | { type: 'pc/landed'; url: string }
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
  | { type: 'pc/picked' }
  /** Content only: how many saves this page still has. The toolbar button shows it, and opens the list while there are any. */
  | { type: 'pc/queue'; n: number };

export interface WorkerReplies {
  'pc/inject-engine': { ok: true } | { ok: false; error: string };
  'pc/registry-get': { candidates: SourceCandidate[] };
  'pc/open-settings': { ok: boolean };
  'pc/open-player': { ok: boolean };
  'pc/landed': { ok: boolean };
  'pc/status': { allSites: boolean; settings: Settings; target: string };
  'pc/activate-frame': { ok: boolean; error?: string };
  'pc/queue': { ok: true };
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
  | { type: 'pc/notice'; reason: 'no-video'; targeted?: boolean; /** Videos found in any frame that were too small to clip. */ tooSmall?: number }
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
      /** Asked for in a private window: nothing about it is noted. */
      quiet?: boolean;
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
 * that is about to read media checks the media URL with this, not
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
 * True for a literal loopback, private, shared (100.64/10, as Tailscale uses), link-local or unspecified
 * IP address, and for names only a local network has: no dot, .localhost, .local, .lan, .internal, .home.arpa.
 * A public name that resolves to such an address is not caught.
 */
export function isLocalHost(hostname: string): boolean {
  return LOCAL_HOST.test(hostname.toLowerCase().replace(/\.+$|[[\]]/g, ''));
}
// In order: IPv4; the same ranges in hex, inside IPv6 (mapped, or behind NAT64); IPv6; a name without a dot;
// a name under a local ending.
const LOCAL_HOST = /^((0|10|127|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168)\.[\d.]+|(::ffff|64:ff9b:):(..?|a..|7f..|64[4-7].|a9fe|ac1.|c0a8):.*|::1?|f(c|d|e[89ab]).*:.*|[^.:]+|(.+\.)?(localhost|local|lan|internal|home\.arpa))$/;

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
