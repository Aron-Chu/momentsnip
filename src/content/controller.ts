/**
 * The content-side state machine: one clip bar on one video, from detection to a
 * saved file. Follows ARCHITECTURE "Bar ready" and the Save flows, REQUIREMENTS
 * §4-6. Everything it adds (the bar, listeners, a rAF loop while the bar moves)
 * is removed by close().
 */
import { createClipBar } from '../ui/bar';
import {
  ClipError,
  DEFAULT_SETTINGS,
  ENGINE_MSG,
  LIMITS,
  LIVE_SLACK,
  isBlockedHost,
  isBlockedUrl,
  toClipError,
  type BarAction,
  type BarActionId,
  type BarModel,
  type ClipBar,
  type ClipMode,
  type ClipRange,
  type EngineRequest,
  type RangeEdge,
  type Settings,
  type SourceCandidate,
  type StopReason,
  type TimeSpan,
  type TimelineMarks,
} from '../shared/contracts';
import { t } from '../shared/i18n';
import { clipFilename } from '../shared/filename';
import { defaultRange, formatDuration, normalizeRange } from '../shared/time';
import { detectDrm, watchDrm } from '../detect/drm';
import { probeHls } from '../detect/hls-probe';
import { classifyUrl, fastSource, findSources, fromRequests, type FastSource, type SourceDeps } from '../detect/sources';
import { bufferedSpans, chapterMarks, readVideoFacts } from '../detect/video-facts';
import { STALE_EN, type ControllerDeps } from './deps';
import { sharesRequests, trackRect } from './videos';

export interface ControllerHandle {
  readonly video: HTMLVideoElement;
  /** Move keyboard focus into the bar (a second invoke while it is open). */
  focus(): void;
  close(): void;
  readonly closed: Promise<void>;
  /** True while a save or recording runs (another video must not silently replace it). */
  readonly busy: boolean;
}

let current: ControllerHandle | null = null;

/** The open controller in this frame, if any. */
export function currentController(): ControllerHandle | null {
  return current;
}

/**
 * Media events that arrive this soon after Momentsnip itself played, paused or
 * seeked the video are Momentsnip's; later ones are the user's (through the page's
 * own player), and close() then leaves the user's state alone.
 */
const OWN_EVENT_MS = 250;
/** A playlist server that holds the connection open must not hold Save with it. */
const PROBE_TIMEOUT_MS = 10_000;

/** One read of a live playlist (see `liveRead` in the controller). */
type LiveRead = { offset: number; end: number; anchor: NonNullable<EngineRequest['anchor']>; height: number | undefined };

/** A read whose last segment ends at `end` in playlist time while the player's window ends at `edge`. */
function liveReadOf(edge: number, end: number, sequence: number, height: number | undefined): LiveRead {
  return { offset: edge - end, end, anchor: { sequence, time: end }, height };
}
/** A playlist this close to the video's length is taken as the one it plays (an MSE player sets its duration from it). */
const SAME_LENGTH_S = 1;

const STOP_KEYS: Record<StopReason, string> = {
  drm: 'stopDrm',
  'blocked-host': 'stopBlockedHost',
  'no-video': 'stopNoVideo',
  'too-small': 'stopTooSmall',
  'needs-all-sites': 'stopNeedsAllSites',
};

export function stopMessage(reason: StopReason): string {
  return t(STOP_KEYS[reason]);
}

interface SaveOptions {
  allowFullDownload?: boolean;
}

const spans = (r: TimeRanges | null | undefined): TimeSpan[] => (r ? bufferedSpans({ buffered: r }) : []);

const action = (id: BarActionId, key: string, primary = false): BarAction =>
  primary ? { id, label: t(key), primary } : { id, label: t(key) };

/** A localized sentence from the module that threw, or the fallback (a bare code is not a sentence). */
function sentence(err: ClipError, fallbackKey: string): string {
  return err.message && err.message !== err.code ? err.message : t(fallbackKey);
}

/**
 * Content types learned by probing an extension-less currentSrc, per URL in
 * this frame (null: the probe failed). One answer per source: a probe that was
 * cut off (detection restarted, bar closed, timeout) is not an answer, so the
 * next detection asks again. `signal` is the probe's own until it answers, then null.
 */
const probedTypes = new Map<string, { type: Promise<string | null>; signal: AbortSignal | null }>();

/**
 * One request the page itself could make (HEAD, or a 1-byte Range GET when the
 * server refuses HEAD), for the Content-Type of a media URL with no extension.
 */
function probeContentType(url: string, fetchFn: typeof fetch, signal: AbortSignal): Promise<string | null> {
  const known = probedTypes.get(url);
  // A probe that was cut off is replaced even before its request settles.
  if (known && !known.signal?.aborted) return known.type;
  const entry: { type: Promise<string | null>; signal: AbortSignal | null } = { type: Promise.resolve(null), signal };
  entry.type = (async () => {
    try {
      let res = await fetchFn(url, { method: 'HEAD', signal });
      if (!res.ok) {
        res = await fetchFn(url, { headers: { Range: 'bytes=0-0' }, signal });
        void res.body?.cancel().catch(() => undefined);
      }
      entry.signal = null;
      return res.ok ? res.headers.get('content-type') : null;
    } catch {
      // A failed request is an answer; a cut-off one leaves the URL to the next probe, never removing a newer one.
      if (!signal.aborted) entry.signal = null;
      else if (probedTypes.get(url) === entry) probedTypes.delete(url);
      return null;
    }
  })();
  probedTypes.set(url, entry);
  return entry.type;
}

export function openController(video: HTMLVideoElement, deps: ControllerDeps): ControllerHandle {
  current?.close();

  const doc = video.ownerDocument;
  const win = doc.defaultView ?? window;
  const found = {
    src: video.currentSrc,
    time: video.currentTime,
    paused: video.paused,
    volume: video.volume,
    muted: video.muted,
    rate: video.playbackRate,
  };
  const prevFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const touched = { playback: false, volume: false, rate: false };

  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((r) => (resolveClosed = r));
  const cleanups: (() => void)[] = [];
  const listen = (target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  // --- state ---------------------------------------------------------------------
  let stopped = false;
  /** What Save copies fast; null records. */
  let source: FastSource | null = null;
  /** The best copyable candidate, even one fast copy may not use; R8 checks its host too. */
  let bestSource: FastSource | null = null;
  /** A document request needs to be checked again at Save. Players may appear while the bar is open. */
  let requestSource = false;
  let playlistSeconds = NaN;
  /**
   * The latest read of a live playlist, kept as one: `offset` turns player time into playlist time, `end` is
   * the end of its last segment in playlist time (its first segment starts at 0), `anchor` names that boundary
   * for the engine, and `height` is the height limit it was read with (undefined: none, so the tallest variant).
   * Variants may number their segments differently, so a read holds only for its own height.
   */
  let liveRead: LiveRead | null = null;
  let live = false;
  let heights: number[] = [];
  let allSites = false;
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let forceRecord = false;
  let detectGen = 0;
  let detectAbort = new AbortController();
  let redetectOnDuration = false;
  let detected: Promise<void> = Promise.resolve();
  let detecting = false;
  /** Momentsnip itself moved the playhead (preview seek, Play selection); only then does close() put it back. */
  let movedPlayhead = false;
  let saveGen = 0;
  let work: AbortController | null = null;
  let recordingRun: Promise<unknown> | null = null;
  let lastSave: SaveOptions = {};
  let lastSrc = video.currentSrc;

  let ownUntil = 0;
  const own = (): void => {
    ownUntil = performance.now() + OWN_EVENT_MS;
  };
  let seekInFlight = false;
  /**
   * Where Momentsnip last sent the playhead (a preview seek, Play selection, the recorder putting it back);
   * a 'seeking' elsewhere is the page's or the user's own.
   */
  let seekTarget = NaN;
  let pendingSeek: number | null = null;
  let preview: { paused: boolean } | null = null;
  let playSel: { end: number; frame: number | null } | null = null;

  // --- detection helpers -----------------------------------------------------------
  function sourceDeps(registry: SourceCandidate[]): SourceDeps {
    const perf = win.performance;
    const resources =
      typeof perf?.getEntriesByType === 'function' ? (perf.getEntriesByType('resource') as PerformanceResourceTiming[]) : [];
    return { resources, registry, baseUrl: doc.baseURI };
  }

  function pickSource(cands: SourceCandidate[]): void {
    bestSource = fastSource(cands);
    // When other players here also play from blob:, the document's requests may be theirs. Only a
    // playlist can be tied back to this video, by its length once detect() has read it; anything else is recorded.
    requestSource = !!bestSource && fromRequests(cands[0]);
    playlistSeconds = NaN;
    // DASH segments can have ordinary .mp4 or .m4v names. With a manifest in the
    // same frame, don't treat a request alone as proof of a complete file. Keep
    // bestSource for the blocked-host check even when recording instead.
    const possibleSegment = requestSource && bestSource?.kind === 'mp4' && cands.some((c) => c.kind === 'dash');
    source = possibleSegment || (bestSource?.kind !== 'hls' && ambiguousRequest()) ? null : bestSource;
  }

  function ambiguousRequest(): boolean {
    if (!requestSource) return false;
    const matches = !live && Math.abs(playlistSeconds - video.duration) <= SAME_LENGTH_S;
    return sharesRequests(video, matches ? SAME_LENGTH_S : undefined, playlistSeconds);
  }

  /** R8 covers the media too: a front end on an allowed host may play a blocked host's video. */
  const mediaBlocked = (): boolean => isBlockedUrl(video.currentSrc) || (!!bestSource && isBlockedUrl(bestSource.url));

  /** The element's own output can be recorded: blob:/MSE, same-origin, or loaded with CORS. */
  function capturable(): boolean {
    const src = video.currentSrc;
    if (!src || /^(blob|data):/i.test(src)) return true;
    try {
      // The frame's own origin: a <base> on another host only resolves relative URLs.
      if (new URL(src, doc.baseURI).origin === win.origin) return true;
    } catch {
      /* not a URL: treat as cross-origin */
    }
    return typeof video.crossOrigin === 'string' && video.readyState > 0;
  }

  function fetchFn(): typeof fetch {
    return deps.fetchText ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  }

  function modeDetail(m: Pick<BarModel, 'mode' | 'height' | 'range'>): string {
    if (m.mode === 'record' || !source) return t('modeRecordDetail', formatDuration(m.range.end - m.range.start));
    const h = m.height ?? heights[0] ?? (video.videoHeight || 0);
    const format = source.kind === 'hls' ? 'HLS' : 'MP4';
    return h ? t('modeDetailJoin', [format, t('qualityHeight', String(h))]) : format;
  }

  /** One patch for both the initial model and later changes. Keep an overlong range until the user edits it. */
  function modePatch(keepRange = false): Partial<BarModel> {
    const mode: ClipMode = forceRecord || !source ? 'record' : 'fast';
    const maxClip = mode === 'fast' ? LIMITS.maxFastClip : LIMITS.maxRecordClip;
    const options = mode === 'fast' ? heights : [];
    const height = options.includes(model.height ?? -1) ? model.height : null;
    const range = keepRange ? model.range :
      normalizeRange(model.range, model.windowStart, model.windowEnd, { min: LIMITS.minClip, max: maxClip }, 'end');
    return { mode, maxClip, heights: options, height, range, modeDetail: modeDetail({ mode, height, range }) };
  }

  // --- model -----------------------------------------------------------------------
  function timeline() {
    const facts = readVideoFacts(video);
    live = facts.live;
    const { windowStart, windowEnd, currentTime } = facts;
    return {
      windowStart, windowEnd, playhead: currentTime,
      range: defaultRange(currentTime, windowStart, windowEnd, LIMITS.defaultClip),
      buffered: bufferedSpans(video),
      played: spans(video.played),
    };
  }
  const highResolution = () => video.videoWidth * video.videoHeight > 1920 * 1080;
  const model: BarModel = {
    highResolution: highResolution(),
    ...timeline(),
    mode: 'fast',
    state: { kind: 'ready' },
    modeDetail: '',
    marks: {},
    heights: [],
    height: null,
    maxClip: LIMITS.maxFastClip,
  };
  // Page-only sources give the first mode at once; detect() refines it.
  pickSource(findSources(video, sourceDeps([])));
  const blocked = isBlockedHost(deps.hostname()) || mediaBlocked();
  if (blocked || detectDrm(video)) {
    stopped = true;
    const reason: StopReason = blocked ? 'blocked-host' : 'drm';
    model.state = { kind: 'stop', reason, message: stopMessage(reason) };
  } else {
    Object.assign(model, modePatch());
  }

  let bar: ClipBar | null = null;
  const set = (patch: Partial<BarModel>): void => {
    if (closed) return;
    Object.assign(model, patch);
    bar?.update(patch);
  };
  const setState = (state: BarModel['state']): void => {
    if (!stopped) set({ state });
  };
  const notice = (tone: 'info' | 'warn' | 'error', message: string, actions: BarAction[] = []): void =>
    setState({ kind: 'notice', tone, message, actions });

  function stop(reason: StopReason): void {
    if (closed) return;
    stopped = true;
    work?.abort();
    detectAbort.abort();
    cancelPlaySelection();
    set({ state: { kind: 'stop', reason, message: stopMessage(reason) } });
  }

  async function detect(): Promise<void> {
    const gen = ++detectGen;
    detectAbort.abort();
    const abort = (detectAbort = new AbortController());
    set(timeline());
    const [status, registry] = await Promise.all([
      deps.status().catch(() => ({ allSites: false, settings: { ...DEFAULT_SETTINGS } })),
      deps.registry().catch((): SourceCandidate[] => []),
    ]);
    if (gen !== detectGen || closed || stopped) return;
    allSites = status.allSites;
    if (__PC_HANDOFF__) {
      settings = status.settings;
      set({ handoff: !!settings.handoffUrl });
    }
    let cands = findSources(video, sourceDeps(registry));
    const best = cands[0];
    // An extension-less currentSrc (no registry entry in the default install): ask the server what it is.
    if (best && best.kind === 'unknown' && best.from === 'currentSrc' && !isBlockedUrl(best.url)) {
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
      const type = await probeContentType(best.url, fetchFn(), signal);
      if (gen !== detectGen || closed || stopped) return;
      const kind = type ? classifyUrl(best.url, type, true) : 'unknown';
      if (kind === 'hls' || kind === 'mp4') {
        cands = findSources(video, sourceDeps([...registry, { url: best.url, kind, from: 'registry', contentType: type!, score: 0 }]));
      }
    }
    pickSource(cands);
    if (mediaBlocked()) return stop('blocked-host');
    heights = [];
    liveRead = null;
    const marks: TimelineMarks = {};
    const chapters = chapterMarks(video);
    if (chapters.length) marks.chapters = chapters;

    if (source?.kind === 'hls') {
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
        const probe = await probeHls(source.url, fetchFn(), signal);
        if (gen !== detectGen || closed || stopped) return;
        playlistSeconds = probe.duration;
        if (ambiguousRequest()) {
          // Another player could be using this playlist. Record the selected element instead.
          source = null;
        } else {
          if (probe.protected) return stop('drm');
          heights = probe.heights;
          let segs = probe.segments;
          const last = segs[segs.length - 1];
          if (live && last !== undefined) {
            // A live playlist counts from its first listed segment; the player's seekable
            // window ends at the same live edge, so line the two ends up.
            const read = liveReadOf(model.windowEnd, last, probe.endSequence, undefined);
            liveRead = read;
            segs = segs.map((s) => s + read.offset);
          }
          segs = segs.filter((s) => s >= model.windowStart - 0.001 && s <= model.windowEnd + 0.001);
          if (segs.length) marks.segments = segs;
        }
      } catch (e) {
        if (gen !== detectGen || closed) return;
        // Not fatal: fast copy stays, without marks. A real problem resurfaces on Save.
        // A playlist that could not be read cannot be tied to this video.
        if (ambiguousRequest()) source = null;
        else if (toClipError(e).code === 'drm') return stop('drm');
      }
    }
    set({ marks });
    set(modePatch());
  }

  /** detect(), with `detecting` true until it settles (Save waits on it, visibly). */
  function runDetect(): void {
    const p = detect();
    detected = p;
    detecting = true;
    p.catch(() => undefined).finally(() => {
      if (detected === p) detecting = false;
    });
  }

  // --- video events ----------------------------------------------------------------
  const isUserEvent = (): boolean => !recordingRun && !seekInFlight && performance.now() > ownUntil;

  function refreshWindow(): void {
    const f = readVideoFacts(video);
    live = f.live;
    if (f.windowStart === model.windowStart && f.windowEnd === model.windowEnd) return;
    const range = normalizeRange(model.range, f.windowStart, f.windowEnd, { min: LIMITS.minClip, max: model.maxClip }, 'both');
    // A live window slides often; send the range only when it really moved.
    const moved = range.start !== model.range.start || range.end !== model.range.end;
    set(moved ? { windowStart: f.windowStart, windowEnd: f.windowEnd, range } : { windowStart: f.windowStart, windowEnd: f.windowEnd });
  }

  function sourceChanged(): void {
    if (stopped) return;
    lastSrc = video.currentSrc;
    seekInFlight = false;
    pendingSeek = null;
    preview = null;
    cancelPlaySelection();
    // A recording interrupts itself and says why; a fast copy of the old source is dropped.
    if (!recordingRun) {
      saveGen++;
      work?.abort();
      work = null;
    }
    // A new source gets its own mode: "Record it instead" was a choice for the old one.
    forceRecord = false;
    redetectOnDuration = true;
    runDetect();
    if (!recordingRun) notice('info', t('noticeVideoChanged'));
  }

  function flushSeek(): void {
    if (pendingSeek === null || seekInFlight) return;
    const time = pendingSeek;
    pendingSeek = null;
    // No metadata yet, or nothing seekable yet: the browser drops the seek without a 'seeked',
    // which would hold every later preview, and there is no frame to show.
    if (video.readyState === 0 || video.seekable.length === 0) return;
    seekInFlight = true;
    seekTarget = time;
    movedPlayhead = true;
    own();
    video.currentTime = time;
  }

  /** Live preview: at most one seek in flight; later targets replace the queued one. */
  function seekPreview(time: number): void {
    pendingSeek = time;
    flushSeek();
  }

  function cancelPlaySelection(): void {
    if (!playSel) return;
    if (playSel.frame !== null && typeof video.cancelVideoFrameCallback === 'function') {
      video.cancelVideoFrameCallback(playSel.frame);
    }
    playSel = null;
    // Also while closing: the bar is still there until close() destroys it.
    model.playingSelection = false;
    bar?.update({ playingSelection: false });
  }

  /** Pauses at the end of "Play selection"; true when it is over. */
  function checkPlaySelection(): boolean {
    if (!playSel) return true;
    if (video.currentTime < playSel.end - 0.001) return false;
    cancelPlaySelection();
    own();
    video.pause();
    return true;
  }

  // --- save ------------------------------------------------------------------------
  function title(): string {
    try {
      return deps.pageTitle();
    } catch {
      return '';
    }
  }

  function engineRequest(r: ClipRange, src: FastSource, height: number | null): EngineRequest {
    // A live HLS request is in playlist time (see detect()).
    const liveHls = live && src.kind === 'hls';
    const read = liveHls ? liveRead : null;
    // Never place the range with no read, or with a read of another quality (see liveRead): player time is not
    // playlist time. refreshLiveOffset says why first.
    if (liveHls && (!read || read.height !== (height ?? undefined))) throw new ClipError('unknown', ENGINE_MSG.qualityUnchecked);
    const start = r.start - (read?.offset ?? 0);
    const end = r.end - (read?.offset ?? 0);
    // The chosen span must lie in the playlist as read, before anything rounds it: the player's window can reach
    // further back than the playlist does, and flooring the start would save less than the bar and the file name
    // say. Refuse instead; the live notice lets the user choose again.
    if (read && (start < -LIVE_SLACK || end > read.end + LIVE_SLACK)) throw new ClipError('unknown', ENGINE_MSG.liveMoved);
    const req: EngineRequest = { url: src.url, kind: src.kind, start: Math.max(0, start), end: Math.max(0, end) };
    if (height !== null) req.maxHeight = height;
    if (read) req.anchor = read.anchor;
    return req;
  }

  /**
   * A live playlist slides while the bar is open. Re-read it now so the request lines
   * up with the player's window as it is at this moment; the anchor then carries the
   * range onto whatever later read the engine makes.
   */
  async function refreshLiveOffset(src: FastSource, wanted: number | null, signal: AbortSignal): Promise<void> {
    if (!live || src.kind !== 'hls') return;
    // The same height limit as the engine's request, so the offset is read on the rendition it cuts.
    const height = wanted ?? undefined;
    try {
      const signals = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
      for (let tries = 0; tries < 2; tries++) {
        const edge = readVideoFacts(video).windowEnd;
        const probe = await probeHls(src.url, fetchFn(), signals, height);
        if (probe.protected) throw new ClipError('drm');
        const last = probe.segments[probe.segments.length - 1];
        if (last === undefined) {
          // This quality's playlist lists no segment, so nothing places the range on it. A read of another
          // quality cannot (see liveRead): say this one could not be checked; Try again reads it again.
          if (!liveRead || liveRead.height !== height) throw new ClipError('unknown', ENGINE_MSG.qualityUnchecked);
          return;
        }
        // The player's edge moved while the playlist loaded, so the two may describe different moments:
        // read once more. A second move means it moves on its own; the newer edge is then the nearer one.
        const now = readVideoFacts(video).windowEnd;
        if (now !== edge && tries === 0) continue;
        liveRead = liveReadOf(now, last, probe.endSequence, height);
        return;
      }
    } catch (e) {
      if (signal.aborted) throw new ClipError('cancelled');
      const err = toClipError(e);
      if (err.code === 'drm' || err.message === ENGINE_MSG.qualityUnchecked) throw err;
      // With no read, or only one kept from detection with no height limit, nothing can place the range on
      // this variant (see engineRequest), so this read's own failure is the answer: a network error stays one.
      if (!liveRead || liveRead.height !== height) throw err;
      // Otherwise the read of this variant still places the range, and the engine reports a real problem.
    }
  }

  /** What a save produced: the file name, and whether Chrome reported the download complete. */
  type Saved = { filename: string; confirmed?: true };

  async function fastCopy(src: FastSource, r: ClipRange, height: number | null, ctrl: AbortController, opts: SaveOptions): Promise<Saved> {
    await refreshLiveOffset(src, height, ctrl.signal);
    if (ctrl.signal.aborted) throw new ClipError('cancelled');
    const req = engineRequest(r, src, height);
    const onProgress = (fraction: number): void => {
      if (work === ctrl) setState({ kind: 'saving', fraction });
    };
    const runOpts = { onProgress, signal: ctrl.signal, ...(opts.allowFullDownload ? { allowFullDownload: true } : {}) };
    try {
      const engine = await deps.getEngine();
      const res = await engine.clip(req, runOpts);
      if (ctrl.signal.aborted) throw new ClipError('cancelled');
      const ext = /webm/i.test(res.mime) ? 'webm' : 'mp4';
      const filename = clipFilename({ title: title(), start: r.start, end: r.end, ext });
      await deps.saveBlob(res.blob, filename);
      return { filename };
    } catch (e) {
      const err = toClipError(e);
      if (err.code !== 'cors' || ctrl.signal.aborted) throw err;
      // "Work on all sites" may have been turned on while the bar was open.
      allSites = (await deps.status().catch(() => ({ allSites: false }))).allSites;
      // The page may not read this URL; the extension context may ("Work on all sites").
      if (!allSites || ctrl.signal.aborted) throw err;
      setState({ kind: 'saving', fraction: 0 });
      const filename = clipFilename({ title: title(), start: r.start, end: r.end, ext: 'mp4' });
      // The extension context saves through chrome.downloads, which reports when the file is complete.
      return { filename: (await deps.extClip(req, filename, runOpts)).filename, confirmed: true };
    }
  }

  async function record(r: ClipRange, ctrl: AbortController): Promise<Saved> {
    const onProgress = (fraction: number): void => {
      if (work === ctrl) setState({ kind: 'recording', fraction });
    };
    const res = await deps.recorder.record(video, r, { onProgress, signal: ctrl.signal });
    if (ctrl.signal.aborted) throw new ClipError('cancelled');
    const ext = /mp4/i.test(res.mime) ? 'mp4' : 'webm';
    const filename = clipFilename({ title: title(), start: r.start, end: r.end, ext });
    await deps.saveBlob(res.blob, filename);
    return { filename };
  }

  /** Resolves when `signal` aborts. */
  const whenAborted = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));

  async function save(opts: SaveOptions = {}): Promise<void> {
    if (stopped || closed || work) return;
    // What the user chose, as it is at this click: a live window that slides while detection finishes must
    // not move it, and the quality cannot change under the save.
    const r: ClipRange = { start: model.range.start, end: model.range.end };
    const height = model.height;
    const ctrl = new AbortController();
    const gen = saveGen;
    // Taken at once, so Cancel works and more clicks are ignored while detection finishes.
    work = ctrl;
    const release = (): void => {
      if (work === ctrl) work = null;
    };
    if (detecting) {
      setState({ kind: 'saving', fraction: 0 });
      // A detection started meanwhile (the new source's durationchange) replaces the one waited on, which
      // then ends without picking a source: wait for the latest, or Save copies the previous video.
      let waited: Promise<void>;
      do {
        waited = detected;
        await Promise.race([waited.catch(() => undefined), whenAborted(ctrl.signal)]);
      } while (waited !== detected && !ctrl.signal.aborted);
      if (ctrl.signal.aborted) {
        // Cancel says so; a source change or a stop has already said what happened.
        if (work === ctrl) {
          release();
          notice('info', t('noticeCancelled'));
        }
        return;
      }
    }
    if (stopped || closed || gen !== saveGen) return release();
    // Checked at the moment of Save, not only at open: protection or a blocked media host may have appeared.
    if (detectDrm(video)) {
      release();
      return stop('drm');
    }
    if (mediaBlocked()) {
      release();
      return stop('blocked-host');
    }
    // Feeds can add a second player or finish loading its metadata while the bar is open.
    if (model.mode === 'fast' && source && ambiguousRequest()) {
      release();
      return notice('warn', t('noticeAmbiguousSource'),
        capturable() ? [action('record-instead', 'actionRecordInstead', true)] : []);
    }
    const len = r.end - r.start;
    if (len < LIMITS.minClip - 0.001) {
      release();
      return notice('warn', t('noticeTooShort', formatDuration(LIMITS.minClip)));
    }
    if (len > model.maxClip + 0.001) {
      release();
      return notice('warn', t('noticeTooLong', formatDuration(model.maxClip)));
    }

    lastSave = opts;
    cancelPlaySelection();
    const fast = model.mode === 'fast' ? source : null;
    setState(fast ? { kind: 'saving', fraction: 0 } : { kind: 'recording', fraction: 0 });

    let run: Promise<Saved>;
    if (fast) {
      run = fastCopy(fast, r, height, ctrl, opts);
    } else {
      // Preview seeks would fight the recording; the recorder owns the player until it ends.
      seekInFlight = false;
      pendingSeek = null;
      preview = null;
      run = record(r, ctrl);
      recordingRun = run;
    }
    try {
      const { filename, confirmed } = await run;
      if (gen !== saveGen || stopped || closed) return;
      const actions = __PC_HANDOFF__ && settings.handoffUrl ? [action('open-handoff', 'actionOpenHandoff')] : [];
      setState(confirmed ? { kind: 'saved', filename, actions, confirmed } : { kind: 'saved', filename, actions });
    } catch (e) {
      if (gen !== saveGen || stopped || closed) return;
      showError(toClipError(e), fast ? 'fast' : 'record');
    } finally {
      release();
      if (recordingRun === run) {
        recordingRun = null;
        // The recorder restores the player as it ends; those events, its seek back included, are not the user's.
        seekTarget = video.currentTime;
        own();
      }
    }
  }

  /** Fast copy may not read the media: say what can still be done, and offer a recording only if one can work. */
  function corsNotice(): void {
    const canRecord = capturable();
    const key = allSites
      ? canRecord
        ? 'noticeCors'
        : 'noticeCorsNone'
      : canRecord
        ? 'noticeCorsAllSites'
        : 'noticeCorsAllSitesOnly';
    notice('warn', t(key), canRecord ? [action('record-instead', 'actionRecordInstead', true)] : []);
  }

  function showError(err: ClipError, mode: ClipMode): void {
    if (err.message === ENGINE_MSG.qualityUnchecked) return notice('warn', t('noticeQualityUnchecked'), [action('retry', 'actionRetry', true)]);
    const fast = mode === 'fast';
    switch (err.code) {
      case 'drm':
        return stop('drm');
      case 'blocked':
        // The extension path refuses local media with its own sentence; that is not a blocked site.
        if (err.message === ENGINE_MSG.localAddress) {
          return notice('error', t('noticeLocalAddress'), fast && capturable() ? [action('record-instead', 'actionRecordInstead', true)] : []);
        }
        return stop('blocked-host');
      case 'cors':
        if (fast) return corsNotice();
        // The element cannot be captured either: stop promising a recording.
        forceRecord = false;
        set(modePatch());
        return notice('error', sentence(err, 'recordCors'));
      case 'refused':
        return notice('error', t('noticeRefused'), fast && capturable() ? [action('record-instead', 'actionRecordInstead', true)] : []);
      case 'stale':
        return notice('error', t('noticeStale', undefined, STALE_EN));
      case 'no-range':
        return notice('warn', t('noticeNoRange'), [
          action('continue-full-download', 'actionContinueFull', true),
          action('dismiss', 'actionDismiss'),
        ]);
      case 'network':
        return notice('error', t('noticeNetwork'), [action('retry', 'actionRetry', true)]);
      case 'unsupported':
        return fast
          ? notice('warn', t('noticeUnsupported'), [action('record-instead', 'actionRecordInstead', true)])
          : notice('error', sentence(err, 'recordUnsupported'));
      case 'too-large':
        // The limit was on the whole file ("download the whole file"): no shorter range can help.
        if (err.message === ENGINE_MSG.wholeFileTooLarge) {
          return notice('error', t('noticeFileTooLarge'), capturable() ? [action('record-instead', 'actionRecordInstead', true)] : []);
        }
        return notice('error', t('noticeTooLarge'));
      case 'cancelled':
        return notice('info', t('noticeCancelled'));
      case 'interrupted':
        return notice('error', sentence(err, 'noticeInterrupted'), [action('retry', 'actionRetry', true)]);
      default: {
        // The bar follows the live window as it moves, so the range it shows now can be saved.
        if (err.message === ENGINE_MSG.liveMoved) return notice('warn', t('noticeLiveMoved'), [action('retry', 'actionRetry', true)]);
        // Only our own sentences reach the user; raw engine text does not.
        const known = err.message === t('noticeSaveBlocked') || err.message === t('noticeSaveInterrupted');
        return notice('error', known ? err.message : t('noticeUnknown'), [action('retry', 'actionRetry', true)]);
      }
    }
  }

  function recordInstead(): void {
    forceRecord = true;
    if (model.range.end - model.range.start > LIMITS.maxRecordClip + 0.001) {
      // Never shorten the range silently: switch the mode, keep the range and say the limit.
      // The bar keeps Save disabled until the user brings the range within it.
      set(modePatch(true));
      return notice('warn', t('noticeTooLong', formatDuration(LIMITS.maxRecordClip)));
    }
    set(modePatch());
    void save();
  }

  function playSelection(): void {
    if (stopped || recordingRun) return;
    // The control shows Pause while the selection plays: pressing it stops the playback.
    if (playSel) {
      cancelPlaySelection();
      own();
      video.pause();
      return;
    }
    const { start, end } = model.range;
    const sel: { end: number; frame: number | null } = { end, frame: null };
    playSel = sel;
    set({ playingSelection: true });
    pendingSeek = null;
    movedPlayhead = true;
    seekTarget = start;
    own();
    video.currentTime = start;
    video.play().catch(() => {
      if (playSel === sel) cancelPlaySelection();
    });
    // Frame callbacks stop within a frame of the end; timeupdate (4 Hz) is the fallback.
    if (typeof video.requestVideoFrameCallback === 'function') {
      const tick = (): void => {
        if (playSel === sel && !checkPlaySelection()) sel.frame = video.requestVideoFrameCallback(tick);
      };
      sel.frame = video.requestVideoFrameCallback(tick);
    }
  }

  // --- bar -------------------------------------------------------------------------
  const ui = createClipBar(model, {
    onRangeChange(range: ClipRange, edge: RangeEdge, phase: 'drag' | 'commit') {
      if (stopped) return;
      const edgeTime = (r: ClipRange): number => (edge === 'end' ? r.end : r.start);
      if (phase === 'drag') {
        model.range = range;
        if (recordingRun) return;
        if (!preview) {
          preview = { paused: video.paused };
          cancelPlaySelection();
          if (!video.paused) {
            own();
            video.pause();
          }
        }
        seekPreview(edgeTime(range));
        return;
      }
      const r = normalizeRange(range, model.windowStart, model.windowEnd, { min: LIMITS.minClip, max: model.maxClip }, edge);
      const patch: Partial<BarModel> = { range: r };
      if (model.mode === 'record') patch.modeDetail = modeDetail({ ...model, range: r });
      set(patch);
      if (!work && (model.state.kind === 'notice' || model.state.kind === 'saved')) setState({ kind: 'ready' });
      if (recordingRun) return;
      seekPreview(edgeTime(r));
      if (preview && !preview.paused) {
        own();
        video.play().catch(() => undefined);
      }
      preview = null;
    },
    onSave() {
      void save();
    },
    onCancel() {
      work?.abort();
    },
    onClose() {
      close();
    },
    onAction(id: BarActionId) {
      if (stopped) return;
      switch (id) {
        case 'record-instead':
          return recordInstead();
        case 'retry':
          return void save(lastSave);
        case 'continue-full-download':
          return void save({ allowFullDownload: true });
        case 'open-handoff':
          return deps.openHandoff();
        case 'dismiss':
          return setState({ kind: 'ready' });
      }
    },
    onPlaySelection: playSelection,
    onSeek(time: number) {
      if (stopped || recordingRun) return;
      cancelPlaySelection();
      seekPreview(time);
    },
    onHeight(height: number | null) {
      if (stopped || work) return;
      set({ height, modeDetail: modeDetail({ ...model, height }) });
    },
  });
  bar = ui;
  if (!ui.el.isConnected) doc.documentElement.appendChild(ui.el);

  const handle: ControllerHandle = {
    video,
    focus: () => ui.focus(),
    close,
    closed: closedPromise,
    get busy() {
      return work !== null;
    },
  };
  current = handle;

  // --- wiring ----------------------------------------------------------------------
  if (!blocked) cleanups.push(watchDrm(video, () => stop('drm')));
  cleanups.push(
    trackRect(video, (rect) => {
      // The page removed the video (SPA navigation, a replaced player): the bar has nothing left to clip.
      if (!video.isConnected) return queueMicrotask(close);
      ui.place(rect, { width: win.innerWidth, height: win.innerHeight });
    }),
  );

  const passive: AddEventListenerOptions = { passive: true };
  listen(video, 'timeupdate', () => {
    set({ playhead: video.currentTime, played: spans(video.played) });
    checkPlaySelection();
  }, passive);
  listen(video, 'resize', () => {
    const high = highResolution();
    if (model.highResolution !== high) set({ highResolution: high });
  }, passive);
  listen(video, 'progress', () => {
    set({ buffered: bufferedSpans(video) });
    if (live && !stopped) refreshWindow();
  }, passive);
  listen(video, 'durationchange', () => {
    if (stopped) return;
    if (redetectOnDuration && video.duration > 0) {
      redetectOnDuration = false;
      runDetect();
    } else refreshWindow();
  }, passive);
  listen(video, 'seeking', () => {
    set({ playhead: video.currentTime });
    // Momentsnip's own seek lands where Momentsnip sent it (the end clamps a target past it). A seek anywhere
    // else is the page's or the user's, even while or just after Momentsnip's: their position wins over a
    // queued preview target, and close() keeps it.
    const atTarget = Math.abs(video.currentTime - Math.min(seekTarget, video.duration || Infinity)) <= 0.01;
    if (recordingRun || (atTarget && (seekInFlight || performance.now() <= ownUntil))) return;
    pendingSeek = null;
    touched.playback = true;
    cancelPlaySelection();
  }, passive);
  listen(video, 'seeked', () => {
    set({ playhead: video.currentTime });
    if (!seekInFlight) return;
    seekInFlight = false;
    // The page or the user can seek after the preview seek finished and before this event: their
    // 'seeking' comes after it, so the check above has not seen their seek. The video is seeking
    // again, or already somewhere else, and their position wins over a queued preview target.
    // Playback carries the position a little past the target, so only a paused video is held to it.
    const drift = video.currentTime - Math.min(seekTarget, video.duration || Infinity);
    if (video.seeking || drift < -0.01 || (video.paused && drift > 0.01)) pendingSeek = null;
    flushSeek();
  }, passive);
  const playPause = (): void => {
    if (!isUserEvent()) return;
    touched.playback = true;
    cancelPlaySelection();
  };
  listen(video, 'play', playPause, passive);
  listen(video, 'pause', playPause, passive);
  listen(video, 'volumechange', () => {
    if (isUserEvent()) touched.volume = true;
  }, passive);
  listen(video, 'ratechange', () => {
    if (isUserEvent()) touched.rate = true;
  }, passive);
  listen(video, 'emptied', sourceChanged, passive);
  listen(video, 'loadstart', () => {
    if (video.currentSrc !== lastSrc) sourceChanged();
  }, passive);

  if (!stopped) runDetect();
  ui.focus();

  // --- close -----------------------------------------------------------------------
  function restorePlayer(): void {
    // A new source is not the video the user opened the bar on: leave its time and play state alone.
    if (!touched.playback && video.currentSrc === found.src) {
      // Natural playback while the bar was open is the user's progress, not something to undo.
      if (movedPlayhead && Math.abs(video.currentTime - found.time) > 0.001) video.currentTime = found.time;
      if (found.paused && !video.paused) video.pause();
      else if (!found.paused && video.paused) video.play().catch(() => undefined);
    }
    if (!touched.volume) {
      if (video.volume !== found.volume) video.volume = found.volume;
      if (video.muted !== found.muted) video.muted = found.muted;
    }
    if (!touched.rate && video.playbackRate !== found.rate) video.playbackRate = found.rate;
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (current === handle) current = null;
    work?.abort();
    detectAbort.abort();
    cancelPlaySelection();
    for (const off of cleanups.splice(0)) off();
    ui.destroy();
    const active = doc.activeElement;
    if (prevFocus?.isConnected && (!active || active === doc.body || active === ui.el)) {
      prevFocus.focus({ preventScroll: true });
    }
    // A recording restores the player as it unwinds; the state found at open is restored after that.
    const finish = (): void => {
      restorePlayer();
      resolveClosed();
    };
    if (recordingRun) recordingRun.then(finish, finish);
    else finish();
  }

  return handle;
}
