/**
 * The content-side state machine: one clip bar on one video, from detection to a
 * saved file. Follows ARCHITECTURE "Bar ready" and the Save flows, REQUIREMENTS
 * §4-6. Everything it adds (the bar, listeners, a rAF loop while the bar moves)
 * is removed by close().
 */
import { createClipBar } from '../ui/bar';
import { twitchInterrupted } from '../detect/twitch';
import {
  ClipError,
  DEFAULT_SETTINGS,
  ENGINE_MSG,
  LIMITS,
  LIVE_SLACK,
  isBlockedHost,
  isBlockedUrl,
  isHttpUrl,
  toClipError,
  type BarAction,
  type BarActionId,
  type BarModel,
  type ClipBar,
  type ClipMode,
  type ClipRange,
  type EngineInfo,
  type EngineRequest,
  type FileMarks,
  type FrameReader,
  type HlsProbe,
  type Look,
  type MomentsnipEngine,
  type RangeEdge,
  type Saved,
  type SaveQueue,
  type Settings,
  type SourceCandidate,
  type StopReason,
  type TimelineMarks,
  type VideoFacts,
} from '../shared/contracts';
import { keepWords, t } from '../shared/i18n';
import { clipFilename } from '../shared/filename';
import { defaultRange, formatDuration, normalizeRange } from '../shared/time';
import { detectDrm, watchDrm } from '../detect/drm';
import { segmentStart, type ParsedHls } from '../detect/hls-probe';
import { bare, chooseHls, classifyUrl, fastSource, findSources, fits, plays, type FastSource, type SourceDeps } from '../detect/sources';
import { spans, chapterMarks, readVideoFacts } from '../detect/video-facts';
import { STALE_EN, type ControllerDeps } from './deps';
import { allVideos, replaced, sharesRequests, trackRect } from './videos';

export interface ControllerHandle {
  readonly video: HTMLVideoElement;
  /** Move keyboard focus into the bar (a second invoke while it is open). */
  focus(): void;
  close(): void;
  readonly closed: Promise<void>;
  /** True while a save must keep its video. One that can go on by itself is set aside first. */
  readonly busy: boolean;
}

let current: ControllerHandle | null = null;
/** The saves of this frame, from the first one on. They outlive the bar that asked for them. */
let queue: SaveQueue | undefined;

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
const inTime = (signal: AbortSignal): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);

/** One read of a live playlist (see `liveRead` in the controller). */
type LiveRead = { offset: number; joins: number[]; end: number; anchor: NonNullable<EngineRequest['anchor']>; height: number | undefined };

/**
 * A read whose last segment ends where the player's window ends, at `edge`. The playlist can list a segment the player
 * has not heard of yet. Where `prev`, an earlier read, knew one of its segments to lie later than that, the player is
 * behind: going by its edge would save footage one segment too new.
 */
function liveReadOf(edge: number, p: ParsedHls, height: number | undefined, prev: LiveRead | null): LiveRead {
  const end = p.duration;
  const known = prev && prev.height === height && prev.anchor.sequence >= p.firstSequence
    ? prev.offset + prev.end - segmentStart(p, prev.anchor.sequence)! : -Infinity;
  const offset = edge - end;
  return { offset: known > offset + 0.5 ? known : offset, joins: p.joins, end, anchor: { sequence: p.endSequence, time: end }, height };
}
/** A playlist this close to the video's length is taken as the one it plays (an MSE player sets its duration from it). */
const SAME_LENGTH_S = 1;

const STOP_KEYS: Record<StopReason, string> = {
  drm: 'stopDrm',
  'blocked-host': 'stopBlockedHost',
  'blocked-player': 'stopBlockedPlayer',
  offscreen: 'stopOffscreen',
  'interrupted-player': 'stopInterrupted',
  'no-video': 'stopNoVideo',
  'too-small': 'stopTooSmall',
  'needs-all-sites': 'stopNeedsAllSites',
};

/** The page around this player shut it in, on a site where Momentsnip works: not a player it is turned off for. */
const sealed = (): boolean => window !== top && origin === 'null' &&
  ![location.href, ...location.ancestorOrigins].some((url) => url === 'null' || isBlockedUrl(url));

function stopMessage(reason: StopReason): string {
  if (reason === 'blocked-host' && sealed()) return t('stopSealed');
  return t(STOP_KEYS[reason === 'blocked-host' && window !== top ? 'blocked-player' : reason as keyof typeof STOP_KEYS]);
}

/** The section a closed bar was left with, for as long as the page has the video. Gone once it was saved. */
// On the page's isolated world: this script leaves when the bar closes and comes again with the next press.
const kept = ((globalThis as Record<symbol, unknown>)[Symbol.for('momentsnip.kept')] ??= new WeakMap()) as WeakMap<HTMLVideoElement, { src: string; range: ClipRange }>;

interface SaveOptions {
  allowFullDownload?: boolean;
  /** The user saw that this is another video than the one the bar was opened on, and wants it. */
  newOk?: boolean;
  /** The user saw that another player is in front, and still wants this one. */
  behindOk?: boolean;
  /** The user saw that the start may be a little off, and still wants this one. */
  joinOk?: boolean;
  /** The user saw that the file shows another picture, or that nothing ties it to the video, and still wants it. */
  pictureOk?: boolean;
}

const action = (id: BarActionId, key: string, primary?: boolean): BarAction => ({ id, label: t(key), primary });

const retryActions = () => [action('retry', 'actionRetry', true)];
const reloadAction = () => action('reload', 'actionReload', true);
/** Where settings can help, it is the bright button: trying again changes nothing before that. */
const settingsAction = () => action('open-settings', 'actionSettings', true);
/** The page around a player can refuse its downloads. In a tab of its own nothing is around it. */
const playerActions = () => window === top ? retryActions() : [action('open-player', 'actionOpenPlayer', true)];
export const stopState = (reason: StopReason): Extract<BarModel['state'], { kind: 'stop' }> =>
  ({ kind: 'stop', reason, message: stopMessage(reason), ...(reason === 'blocked-host' && sealed() && { actions: playerActions() }) });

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
  const feed = /(^|\.)(x|twitter|instagram|tiktok|reddit)\.com$/i.test(deps.hostname());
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
  let rangeEdited = false;

  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((r) => (resolveClosed = r));
  const cleanups: (() => void)[] = [];
  const listen = (target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  const requested = (): string[] => win.performance.getEntriesByType('resource').map((r) => r.name);
  const readHls: NonNullable<MomentsnipEngine['readHls']> = async (...args) => (await deps.getEngine()).readHls!(...args);

  // --- state ---------------------------------------------------------------------
  let stopped = false;
  /** What Save copies; null when nothing here can be copied. */
  let source: FastSource | null = null;
  /** The best copyable candidate, even one fast copy may not use; R8 checks its host too. */
  let bestSource: FastSource | null = null;
  /** A document request needs to be checked again at Save. Players may appear while the bar is open. */
  let requestSource = false;
  /** The page also asked a blocked host for media, which may be this video's. */
  let blockedRequest = false;
  let playlistSeconds = NaN;
  /** Playlists and manifests the page had asked for at the last look, and those the found one leads to. */
  let known = new Set<string>();
  /** How many requests the page's list held when the bar opened, and how lately the found playlist was used since. */
  const asked = requested().length;
  let uses: ParsedHls['uses'] | undefined;
  /** Files that turned out to show another film (src/engine/same.ts). */
  const wrong = new Set<string>();
  /** The page's list of requests does not hold all of them (src/engine/requests.ts). */
  let gaps = false;
  /** What a live player showed since it was found: its past cannot be shown again. */
  let looked: Look | undefined;
  /**
   * The latest read of the playlist, kept as one: `offset` turns player time into playlist time, `end` is
   * the end of its last segment in playlist time (its first segment starts at 0), `anchor` names that boundary
   * for the engine, and `height` is the height limit it was read with (undefined: none, so the tallest variant).
   * Variants may number their segments differently, so a read holds only for its own height.
   */
  let liveRead: LiveRead | null = null;
  /** The height limit (null: none) read just after the player's edge moved on, when the playlist and the player agree. */
  let edgeRead: number | null | undefined;
  let live = false;
  /** Seconds a live playlist reaches back when its player gives a length, which then grows (hls.js does); else 0. */
  let liveSpan = 0;
  let heights: number[] = [];
  let allSites = false;
  let settings: Settings = { ...DEFAULT_SETTINGS };
  /** Detection saw that the page may not read the media, and "Work on all sites" is off. */
  let corsBlocked = false;
  /** The file of an <audio> element seen in step with this video. */
  let sound: string | undefined;
  let detectGen = 0;
  let detectAbort = new AbortController();
  let redetectOnDuration = false, keepOnDuration = false;
  let detected: Promise<void> = Promise.resolve();
  let detecting = false;
  /** Momentsnip itself moved the playhead (preview seek, Play selection); only then does close() put it back. */
  let movedPlayhead = false;
  let saveGen = 0;
  let changedAt = -1000;
  let work: AbortController | null = null;
  /** A fast copy of a finished video runs. It reads the file's own address, so it can outlive the player. */
  let copying = false;
  /** The player took another source, or left the page, while that copy ran. */
  let swapped = false, orphan = false;
  let lastSave: SaveOptions = {};
  let lastSrc = video.currentSrc;
  /** The player went on to another video, and the user has neither chosen a section of it nor said it is the one. */
  let unasked = false;

  let ownUntil = 0;
  const own = (): void => {
    ownUntil = performance.now() + OWN_EVENT_MS;
  };
  let seekInFlight = false;
  /**
   * Where Momentsnip last sent the playhead (a preview seek, Play selection); a 'seeking' elsewhere is the
   * page's or the user's own.
   */
  let seekTarget = NaN;
  let pendingSeek: number | null = null;
  /** When the last preview seek began, when the next one of a drag may, and the timer that waits for it. */
  let seekBegan = 0, seekNext = 0, seekTimer = 0;
  let preview: { paused: boolean } | null = null;
  let playSel: { end: number; frame: number | null } | null = null;

  const readFacts = (): VideoFacts => {
    const f = readVideoFacts(video);
    return liveSpan ? { ...f, live: true, windowStart: Math.max(0, f.windowEnd - liveSpan) } : f;
  };

  // --- detection helpers -----------------------------------------------------------
  function sourceDeps(registry: SourceCandidate[]): SourceDeps {
    const perf = win.performance;
    const resources =
      typeof perf?.getEntriesByType === 'function' ? (perf.getEntriesByType('resource') as PerformanceResourceTiming[]) : [];
    const taken = allVideos(doc).filter((v) => v !== video).map((v) => v.currentSrc);
    return { resources, registry, baseUrl: doc.baseURI, taken };
  }

  function pickSource(cands: SourceCandidate[]): void {
    bestSource = fastSource(cands);
    // When other players here also play from blob:, the document's requests may be theirs. Only a
    // playlist can be tied back to this video, by its length once detect() has read it; anything else is refused.
    // The <source> of a player that is fed may be an older video's, so it is measured too.
    requestSource = !!bestSource && cands[0]!.from !== 'currentSrc';
    blockedRequest = requestSource && cands.some((c) => isBlockedUrl(c.url));
    playlistSeconds = NaN;
    uses = undefined;
    // DASH segments can have ordinary .mp4 or .m4v names. With a manifest in the
    // same frame, don't treat a request alone as proof of a complete file. Keep
    // bestSource for the blocked-host check even when it is not copied.
    // detect() reads the manifest itself before it is used.
    // Of two files nothing says which one the player holds.
    const possibleSegment = bestSource?.kind === 'dash' ||
      (requestSource && bestSource?.kind === 'mp4' && cands.some((c, i) => c.kind === 'dash' || (i && c.kind === 'mp4')));
    // Feed players can recycle a single blob element. A recent tab request,
    // even with the same duration, does not identify the selected post.
    source = (feed && cands[0]?.from !== 'currentSrc') || possibleSegment || (bestSource?.kind !== 'hls' && ambiguousRequest()) ? null : bestSource;
  }

  function ambiguousRequest(): boolean {
    if (!requestSource) return false;
    const matches = !live && Math.abs(playlistSeconds - video.duration) <= SAME_LENGTH_S;
    if (!live && Number.isFinite(playlistSeconds) && !matches) return true;
    // Named by this player's own <source>: no other player's.
    if ([...video.querySelectorAll('source')].some((s) => s.src === source?.url)) return false;
    return sharesRequests(video, matches ? SAME_LENGTH_S : undefined, playlistSeconds);
  }

  /** The page asked for a list the found one does not lead to: the player may hold another film now, under the same address. */
  const strangers = (): boolean => requestSource && requested().some((u) => !known.has(bare(u)) && /hls|dash/.test(classifyUrl(u)));

  /** What a list leads to belongs to it. */
  function learn(p: Partial<ParsedHls> | null): void {
    for (const u of [...(p?.parts ?? []), ...(p?.variants ?? []).map((v) => v.url)]) known.add(bare(u));
  }

  /** R8 covers the media too: a front end on an allowed host may play a blocked host's video. */
  const mediaBlocked = (): boolean => blockedRequest || isBlockedUrl(video.currentSrc) || (!!bestSource && isBlockedUrl(bestSource.url));

  /**
   * The page plays this video's sound from an <audio> of its own. Only one of the same length that was seen in
   * step with the video counts: anything less would be a guess at which soundtrack belongs to it.
   */
  function findSound(): void {
    for (const a of doc.querySelectorAll('audio')) {
      const apart = Math.abs(a.currentTime - video.currentTime);
      if (
        isHttpUrl(a.currentSrc) && !isBlockedUrl(a.currentSrc) && Math.abs(a.duration - video.duration) <= SAME_LENGTH_S &&
        a.paused === video.paused && video.currentTime > 0 && apart <= (video.paused ? 0.1 : 0.3)
      ) sound = a.currentSrc;
    }
  }

  /** What detection reads through: never from a blocked host, nor what a redirect to one answers. */
  function fetchFn(): typeof fetch {
    const allow = (url: string): void => {
      if (isBlockedUrl(url)) throw new ClipError('blocked');
    };
    return async (input, init) => {
      allow(input instanceof Request ? input.url : String(input));
      const res = await (deps.fetchText ?? fetch)(input, init);
      try {
        allow(res.url);
      } catch (e) {
        void res.body?.cancel().catch(() => undefined);
        throw e;
      }
      return res;
    };
  }

  function modeDetail(height: number | null): string {
    if (!source) return '';
    const h = height ?? heights[0] ?? (video.videoHeight || 0);
    const format = source.kind.toUpperCase();
    return h ? t('modeDetailJoin', [format, t('qualityHeight', String(h))]) : format;
  }

  /** One patch for both the initial model and later changes. */
  function modePatch(): Partial<BarModel> {
    const mode: ClipMode = source ? 'fast' : 'none';
    const options = source ? heights : [];
    const height = options.includes(model.height ?? -1) ? model.height : null;
    return { mode, heights: options, height, modeDetail: modeDetail(height) };
  }

  // --- model -----------------------------------------------------------------------
  function timeline() {
    const facts = readFacts();
    live = facts.live;
    const { windowStart, windowEnd, currentTime } = facts;
    // Closed by mistake: the section comes back, unless the video has moved on from it.
    const last = kept.get(video), near = LIMITS.defaultClip;
    const again = !live && last?.src === video.currentSrc && last.range.end <= windowEnd &&
      currentTime > last.range.start - near && currentTime < last.range.end + near;
    if (again) rangeEdited = true;
    return {
      windowStart, windowEnd, playhead: currentTime,
      range: again ? { ...last.range } : defaultRange(currentTime, windowStart, windowEnd, LIMITS.defaultClip),
      buffered: spans(video.buffered),
      played: spans(video.played),
    };
  }

  const interrupted = () => twitchInterrupted(video);
  const ready: BarModel['state'] = { kind: 'ready' };
  const model: BarModel = {
    ...timeline(),
    mode: 'fast',
    state: ready,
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
    model.state = stopState(reason);
  } else {
    Object.assign(model, modePatch());
  }

  let bar: ClipBar | null = null;
  /** Hands what the bar said about a saved file to the page's card. Only its first call counts (src/engine/queue.ts). */
  const keep = (byUser?: boolean): void => (model.state as Partial<Saved>).keep?.(byUser);
  const set = (patch: Partial<BarModel>): void => {
    if (closed) return;
    if (patch.state) keep();
    Object.assign(model, patch);
    bar?.update(patch);
  };
  const setState = (state: BarModel['state']): void => {
    if (!stopped) set({ state });
  };
  const notice = (tone: 'info' | 'warn' | 'error', message: string, actions: BarAction[] = []): void =>
    setState({ kind: 'notice', tone, message, actions });

  let waiting: BarModel['state'] | undefined;
  const waitForMain = () => {
    notice('info', t('noticeWaitForMain'));
    waiting = model.state;
  };

  /** The browser shows a video file on this computer. Only the extension's own context can read one, on all sites. */
  const isFile = (): boolean => video.currentSrc.startsWith('file:');
  /** The notice that says why this video cannot be copied. */
  let refused: BarModel['state'] | undefined;
  function noCopy(): void {
    if (corsBlocked) corsNotice();
    else if (isFile()) notice('warn', t('popupFileAccess'));
    else {
      // A file was found, but nothing ties it to this video.
      const help = !bestSource && !allSites;
      notice('warn', t(gaps ? 'noticeReloadFirst' : bestSource ? 'noticeAmbiguousSource' : help ? 'noticeNoSourceSettings' : 'noticeNoSource'),
        gaps ? [reloadAction()] : help ? [settingsAction(), action('retry', 'actionRetry')] : retryActions());
    }
    refused = model.state;
  }

  /** The bar with nothing going on: ready to save, or the reason why this video cannot be. */
  function rest(): void {
    if ((source && !corsBlocked) || detecting) setState(ready);
    // Said once: moving a handle does not announce it again.
    else if (model.state !== refused) noCopy();
  }

  function stop(reason: StopReason): void {
    if (closed) return;
    stopped = true;
    work?.abort();
    detectAbort.abort();
    cancelPlaySelection();
    set({ state: stopState(reason) });
  }

  /** `keep`: the video is the same one, so the chosen range stays. */
  async function detect(keep: boolean): Promise<void> {
    const gen = ++detectGen;
    /** A later look, or the end of the bar, has taken this one's place. */
    const over = (): boolean => gen !== detectGen || closed || stopped;
    /** A playlist that cannot be read tells nothing, but one that leads to a blocked host ends it. */
    const unread = (e: unknown): null => {
      if (gen === detectGen && toClipError(e).code === 'blocked') stop('blocked-host');
      return null;
    };
    detectAbort.abort();
    const abort = (detectAbort = new AbortController());
    liveSpan = 0;
    if (keep) refreshWindow();
    else set(timeline());
    const [status, registry, engine] = await Promise.all([
      deps.status().catch(() => ({ allSites: false, settings: { ...DEFAULT_SETTINGS } })),
      deps.registry().catch((): SourceCandidate[] => []),
      deps.getEngine().catch(() => null),
    ]);
    if (over()) return;
    gaps = !!engine?.gaps?.();
    known = new Set(requested().map(bare));
    allSites = status.allSites;
    set({ allSites });
    if (__PC_HANDOFF__) {
      settings = status.settings;
      set({ handoff: !!settings.handoffUrl });
    }
    let cands = findSources(video, sourceDeps(registry));
    const best = cands[0];
    // An extension-less currentSrc (no registry entry in the default install): ask the server what it is.
    if (best && best.kind === 'unknown' && best.from === 'currentSrc' && !isBlockedUrl(best.url)) {
      const signal = inTime(abort.signal);
      const type = await probeContentType(best.url, fetchFn(), signal);
      if (over()) return;
      const kind = type ? classifyUrl(best.url, type, true) : 'unknown';
      if (kind === 'hls' || kind === 'mp4') {
        cands = findSources(video, sourceDeps([...registry, { url: best.url, kind, from: 'registry', contentType: type!, score: 0 }]));
      }
    }
    pickSource(cands);
    // The page may have made the file itself. Nothing is surer than the one the player holds; a MediaSource
    // cannot be read this way.
    if (!live && video.currentSrc.startsWith('blob:') && !cands.some((c) => c.kind === 'hls' || c.kind === 'dash')) {
      const res = await fetch(video.currentSrc, { headers: { Range: 'bytes=0-0' }, signal: abort.signal }).catch(() => null);
      if (over()) return;
      if (res?.ok) {
        source = { kind: 'mp4', url: video.currentSrc };
        requestSource = false;
      }
    }
    // Several playlists in the requests: read them rather than trust names or order.
    let found: HlsProbe | null = null;
    const urls = source?.kind === 'hls' && requestSource ? cands.filter((c) => c.kind === 'hls').slice(0, 12).map((c) => c.url) : [];
    if (urls.length > 1) {
      const signal = inTime(abort.signal);
      const read = await Promise.all(urls.map((u) => readHls(u, fetchFn(), signal).then((p) => (wrong.has(u) ? { ...p, uses: () => -2 } : p), unread)));
      if (over()) return;
      read.forEach(learn);
      const facts = { live, duration: video.duration };
      // An encrypted playlist that could be this video's is never copied (R3). A protected master tells no length.
      if (read.some((p) => p?.protected && (!p.duration || fits(p, facts)))) return stop('drm');
      const seen = requested();
      let i = chooseHls(urls, read, facts, seen);
      if (i < 0 && !live && read.every(Boolean)) i = chooseHls(urls, read, { ...facts, live: true }, seen);
      source = i < 0 ? null : { kind: 'hls', url: urls[i]! };
      found = read[i] ?? null;
    }
    if (wrong.has(source?.url ?? '')) source = null;
    if (mediaBlocked()) return stop('blocked-host');
    heights = [];
    liveRead = null;
    edgeRead = undefined;
    let blocked = false;
    const marks: TimelineMarks = {};
    const chapters = chapterMarks(video);
    if (chapters.length) marks.chapters = chapters;

    // A player fed by a DASH manifest. Its segments make no clip one by one; the manifest says how they join.
    if (!source && !live && !feed && cands.some((c) => c.kind === 'dash')) {
      const dash = found = await deps.getEngine().then((e) => e.findDash!(cands.filter((c) => !wrong.has(c.url)), video, fetchFn(), abort.signal)).catch((e) => {
        return unread(e);
      });
      if (over()) return;
      if (dash) {
        source = { kind: 'dash', url: dash.url };
        requestSource = true;
      }
    }

    if (source && source.kind !== 'mp4') {
      try {
        const signal = inTime(abort.signal);
        const probe = found ?? await readHls(source.url, fetchFn(), signal);
        if (over()) return;
        playlistSeconds = probe.duration;
        learn(probe);
        ({ uses } = probe as ParsedHls);
        if (!live && plays(probe, video)) {
          liveSpan = probe.duration;
          if (keep || rangeEdited) refreshWindow();
          else set(timeline());
        }
        if (ambiguousRequest()) {
          // Another player could be using this playlist.
          source = null;
        } else {
          if (probe.protected) return stop('drm');
          heights = probe.heights;
          let segs = probe.segments;
          const last = segs[segs.length - 1];
          if (live && !atLiveEdge(model.windowEnd)) {
            // An older, disjoint island does not end at the playlist edge.
            source = null;
            segs = [];
          } else if (last && source.kind !== 'dash') {
            // A live playlist counts from its first listed segment; the player's seekable
            // window ends at the same live edge, so line the two ends up. So too for a window that does not move, whose
            // player gives it a length: hls.js puts the moment decoding starts at 0, not the first frame, which comes a
            // little later. A recording starts at 0 on both clocks.
            const still = probe.live && (probe as ParsedHls).firstSequence && Math.abs(model.windowEnd - last) < 0.5;
            const read = liveReadOf(live || still ? model.windowEnd : last, probe as ParsedHls, undefined, null);
            liveRead = read;
            segs = segs.map((s) => s + read.offset);
          }
          segs = segs.filter((s) => s >= model.windowStart - 0.001 && s <= model.windowEnd + 0.001);
          if (segs.length) marks.segments = segs;
        }
      } catch (e) {
        if (over()) return;
        // Not fatal: fast copy stays, without marks. A real problem resurfaces on Save.
        // A playlist that could not be read cannot be tied to this video.
        const code = toClipError(e).code;
        if (code === 'blocked') return stop('blocked-host');
        if (ambiguousRequest()) source = null;
        else if (code === 'drm') return stop('drm');
        else blocked = code === 'cors' && !allSites;
      }
    }
    corsBlocked = blocked;
    looked = live && requestSource && source ? (await deps.getEngine().catch(() => null))?.look?.(video, abort.signal) : undefined;
    findSound();
    set({ marks });
    set(modePatch());
  }

  let film: { url: string; stop: AbortController; marks?: Promise<FileMarks | undefined> } | undefined;
  /** Pictures for the strip, read from the file Save would copy, once the bar asks for one. */
  function offerFrames(): void {
    const src = live || corsBlocked || stopped || closed ? null : source;
    if (film?.url === src?.url) return;
    film?.stop.abort();
    film = undefined;
    let frames: BarModel['frames'];
    if (src) {
      const { signal } = (film = { url: src.url, stop: new AbortController() }).stop;
      const shown = video.currentSrc;
      const req = { url: src.url, kind: src.kind, ...(requestSource && Number.isNaN(playlistSeconds) && { length: video.duration }) };
      let read: Promise<FrameReader> | undefined;
      const open = () => (read ??= deps.getEngine().then((e) => e.frames!(req, { signal })));
      frames = async (time) => (signal.aborted || video.currentSrc !== shown ? null : (await open())(time));
      // Now, while it is still the file the player opened: Save holds its own read against this.
      if (src.kind === 'mp4' && isHttpUrl(src.url)) film.marks = open().then((r) => r.marks?.()).catch(() => undefined);
    }
    set({ frames });
  }

  /** detect(), with `detecting` true until it settles (Save waits on it, visibly). */
  function runDetect(keep = false): void {
    // Say that the search is still on before saying that nothing was found.
    if (!source) set({ checkingSource: true });
    const p = detect(keep);
    detected = p;
    detecting = true;
    p.catch(() => undefined).finally(() => {
      if (detected !== p) return;
      detecting = false;
      if (model.checkingSource) set({ checkingSource: false });
      offerFrames();
      // Say now what Save would only learn later.
      if (model.state === ready) rest();
    });
  }

  // --- video events ----------------------------------------------------------------
  const isUserEvent = (): boolean => !seekInFlight && performance.now() > ownUntil;

  function refreshWindow(): void {
    const { windowStart, windowEnd, currentTime, live: isLive } = readFacts();
    // MSE can briefly report no seekable ranges during a reconnect, and a player that loads its file again
    // no length. Keep both handles where the user left them. Save and playback recheck availability.
    if (windowEnd <= windowStart) return;
    live = isLive;
    if (windowStart === model.windowStart && windowEnd === model.windowEnd) return;
    const initial = model.windowEnd <= model.windowStart;
    const range = initial ? defaultRange(currentTime, windowStart, windowEnd, LIMITS.defaultClip)
      : normalizeRange(model.range, windowStart, windowEnd, { min: LIMITS.minClip, max: model.maxClip }, 'both');
    if (live && source && liveRead && !work && !initial && windowEnd > model.windowEnd && edgeRead !== model.height) {
      edgeRead = model.height;
      void refreshLiveOffset(source, edgeRead, detectAbort.signal).catch(() => undefined);
    }
    // A live window slides often; send the range only when it really moved.
    const moved = range.start !== model.range.start || range.end !== model.range.end;
    set(moved ? { windowStart, windowEnd, range } : { windowStart, windowEnd });
    if (moved && !initial && live && !work && (model.state === ready || model.state === refused)) liveMoved(false);
  }

  function liveMoved(retry = true): void {
    notice('warn', t('noticeLiveMoved'), retry ? retryActions() : []);
  }

  function atLiveEdge(end: number): boolean {
    const ranges = video.seekable;
    return ranges.length > 0 && Math.abs(ranges.end(ranges.length - 1) - end) <= LIVE_SLACK;
  }

  function stillAvailable(r: ClipRange, copy: boolean): boolean {
    if (!live) return true;
    const f = readFacts();
    return f.live && f.windowEnd > f.windowStart && r.start >= f.windowStart - LIVE_SLACK &&
      r.end <= f.windowEnd + LIVE_SLACK && (!copy || atLiveEdge(f.windowEnd));
  }

  function sourceChanged(message = t(work ? 'stopInterrupted' : 'noticeVideoChanged')): void {
    if (stopped) return;
    // Finish that copy first: save() comes back here when it is done.
    if (copying) {
      swapped = true;
      return;
    }
    // The player loaded the same file again: what was chosen on it still holds.
    const same = !!lastSrc && !live && !work && video.currentSrc === lastSrc;
    unasked ||= !same && !!lastSrc;
    lastSrc = video.currentSrc;
    seekInFlight = false;
    pendingSeek = null;
    seekNext = 0;
    preview = null;
    cancelPlaySelection();
    saveGen++;
    work?.abort();
    work = null;
    if (!same) {
      source = null;
      sound = undefined;
      offerFrames();
    } else {
      // It may have changed on the way: what the bar read of it before says nothing now.
      film?.stop.abort();
      film = undefined;
    }
    redetectOnDuration = true;
    keepOnDuration = same;
    runDetect(same);
    if (message && !same) {
      changedAt = performance.now();
      notice('info', message);
    }
  }

  /** The player holds another file now. A busy page can say so ('loadstart') long after it is true. */
  function checkFile(): void {
    if (video.currentSrc !== lastSrc) sourceChanged();
  }

  function flushSeek(): void {
    win.clearTimeout(seekTimer);
    if (pendingSeek === null || seekInFlight) return;
    const time = pendingSeek;
    // Every seek decodes from the last whole picture on: over a second of film for one frame. Back to back they
    // keep the graphics card and the site's own loading busy for as long as the pointer moves.
    const wait = preview ? seekNext - performance.now() : 0;
    if (wait > 0) {
      seekTimer = win.setTimeout(flushSeek, wait);
      return;
    }
    pendingSeek = null;
    // No metadata yet, or nothing seekable yet: the browser drops the seek without a 'seeked',
    // which would hold every later preview, and there is no frame to show.
    if (video.readyState === 0 || video.seekable.length === 0 || interrupted()) return;
    seekInFlight = true;
    seekTarget = time;
    movedPlayhead = true;
    own();
    seekBegan = performance.now();
    video.currentTime = time;
  }

  /** Live preview: at most one seek in flight; later targets replace the queued one. */
  function seekPreview(time: number): void {
    pendingSeek = time;
    flushSeek();
  }

  function cancelPlaySelection(): void {
    if (!playSel) return;
    // A frame is only ever asked for where the browser has these calls.
    if (playSel.frame !== null) video.cancelVideoFrameCallback(playSel.frame);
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
    if (!stillAvailable(r, true)) throw new ClipError('unknown', ENGINE_MSG.liveMoved);
    // A live HLS request is in playlist time (see detect()).
    const liveHls = live && src.kind === 'hls';
    const read = liveRead;
    // Never place the range with no read, or with a read of another quality (see liveRead): player time is not
    // playlist time. refreshLiveOffset says why first.
    if (liveHls && (!read || read.height !== (height ?? undefined))) throw new ClipError('unknown', ENGINE_MSG.qualityUnchecked);
    const start = r.start - (read?.offset ?? 0);
    const end = r.end - (read?.offset ?? 0);
    // The chosen span must lie in the playlist as read, before anything rounds it: the player's window can reach
    // further back than the playlist does, and flooring the start would save less than the bar and the file name
    // say. Refuse instead; the live notice lets the user choose again.
    if (live && read && (start < -LIVE_SLACK || end > read.end + LIVE_SLACK)) throw new ClipError('unknown', ENGINE_MSG.liveMoved);
    const req: EngineRequest = { url: src.url, kind: src.kind, start: Math.max(0, start), end: Math.max(0, end) };
    findSound();
    if (sound) req.soundUrl = sound;
    if ((video as unknown as { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount) req.heard = true;
    // Only this ties a file, or a playlist this page may not read, to the player.
    if (requestSource && Number.isNaN(playlistSeconds)) req.length = video.duration;
    if (height !== null) req.maxHeight = height;
    if (read && live) req.anchor = read.anchor;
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
      const signals = inTime(signal);
      for (let tries = 0; tries < 2; tries++) {
        const edge = readVideoFacts(video).windowEnd;
        const probe = await readHls(src.url, fetchFn(), signals, height);
        if (probe.protected) throw new ClipError('drm');
        if (!probe.duration) {
          // This quality's playlist lists no segment, so nothing places the range on it. A read of another
          // quality cannot (see liveRead): say this one could not be checked; Try again reads it again.
          if (!liveRead || liveRead.height !== height) throw new ClipError('unknown', ENGINE_MSG.qualityUnchecked);
          return;
        }
        // The player's edge moved while the playlist loaded, so the two may describe different moments:
        // read once more. A second move means it moves on its own; the newer edge is then the nearer one.
        const now = readVideoFacts(video).windowEnd;
        if (now !== edge && tries === 0) continue;
        // Until its edge was seen to move, a player that holds everything up to its edge, but has not asked for the
        // newest part listed, has not heard of that part.
        const names = edgeRead === undefined ? requested() : [];
        const { buffered } = video, n = buffered.length;
        const behind = n > 0 && buffered.end(n - 1) > now - 1 && names.includes(probe.tail[0]!) && !names.includes(probe.tail[1]!);
        liveRead = liveReadOf(behind ? now + probe.duration - probe.bounds.at(-2)! : now, probe, height, liveRead);
        if (liveSpan) liveSpan = probe.duration;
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

  /** What the file holds that the bar did not say before Save. */
  const noteOn = (info: EngineInfo): { note?: string } => {
    // This browser could not encode the picture again, so the copy starts at the key frame before the choice.
    const lead = info.exact || !info.lead ? '' : t('savedLead', String(Math.ceil(info.lead * 10) / 10));
    const note = [info.audioCodec === null ? t('sourceSilent') : '', lead].join(' ').trim();
    return note ? { note } : {};
  };

  async function fastCopy(src: FastSource, r: ClipRange, height: number | null, name: string, ctrl: AbortController, opts: SaveOptions): Promise<Saved> {
    await refreshLiveOffset(src, height, ctrl.signal);
    if (ctrl.signal.aborted) throw new ClipError('cancelled');
    // Everything the copy needs is fixed here: it may wait for others, and the bar may be on another section by then.
    const req = engineRequest(r, src, height);
    const filename = clipFilename({ title: name, start: r.start, end: r.end, ext: 'mp4' });
    const engine = await deps.getEngine();
    if (ctrl.signal.aborted) throw new ClipError('cancelled');
    // Taken now: by the time the copy runs, the player may show something else.
    const direct = !requestSource && !live && src.kind === 'mp4' && isHttpUrl(src.url) && !opts.pictureOk;
    if (direct && warned !== src.url) req.direct = true;
    const look = (requestSource || direct) && !opts.pictureOk ? (live ? looked : engine.look?.(video)) : undefined;
    const check = look && {
      look, frames: model.frames, start: r.start, direct,
      marks: film?.url === src.url ? film.marks : undefined,
      sure: direct ? warned === src.url : !gaps || uses?.(requested().slice(asked))! >= 0,
    };
    const run = async (onProgress: (fraction: number) => void, signal: AbortSignal): Promise<Saved> => {
      const runOpts = { onProgress, signal, check, ...(opts.allowFullDownload ? { allowFullDownload: true } : {}) };
      try {
        const res = await engine.clip(req, runOpts);
        if (signal.aborted) throw new ClipError('cancelled');
        await deps.saveBlob(res.blob, filename);
        return { filename, ...noteOn(res.info) };
      } catch (e) {
        const err = toClipError(e);
        // Only the page can read a file it made.
        if (err.code !== 'cors' || signal.aborted || !isHttpUrl(src.url)) throw err;
        // "Work on all sites" may have been turned on while the bar was open.
        allSites = (await deps.status().catch(() => ({ allSites: false }))).allSites;
        // The page may not read this URL; the extension context may ("Work on all sites").
        if (!allSites || signal.aborted) throw err;
        onProgress(0);
        // The extension context saves through chrome.downloads, which reports when the file is complete.
        const done = await deps.extClip(req, filename, runOpts);
        return { filename: done.filename, confirmed: true, ...noteOn(done.info) };
      }
    };
    const onProgress = (fraction: number): void => {
      if (work === ctrl) setState({ kind: 'saving', fraction, free: !!queue && copying && !swapped && !orphan });
    };
    queue = engine.queue;
    if (!queue) return run(onProgress, ctrl.signal);
    watchQueue();
    return queue.add({ name: filename, seconds: r.end - r.start, now: live, run, ctrl, onProgress, shown: () => work === ctrl, onFail: (hold) => (failed = hold) });
  }

  /** Leaves the save that just failed to the list under the toolbar button. */
  let failed: (() => void) | undefined;

  function watchQueue(): void {
    if (queue) queue.onSize = (n) => set({ waiting: n });
  }

  /** The copy goes on by itself, and the bar is free for the next section. The toolbar button lists it. */
  function aside(): boolean {
    if (!work || !copying || swapped || orphan || !queue) return !work;
    work = null;
    copying = false;
    setState(ready);
    return true;
  }

  /** Resolves when `signal` aborts. */
  const whenAborted = (signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => signal.addEventListener('abort', resolve as () => void));

  /** `again`: the file found before shows another film, and the page may hold the right one. */
  async function save(opts: SaveOptions = {}, again = false): Promise<void> {
    // A click in the first second after the page changed the video was meant for the one before.
    if (stopped || closed || work || performance.now() - changedAt < 1000) return;
    if (!again) wrong.clear();
    const askFirst = (ok: SaveOptions, why: string): void => {
      lastSave = { ...opts, ...ok };
      notice('warn', t(why), [action('retry', 'actionSaveAnyway')]);
    };
    if (unasked && !opts.newOk) {
      return askFirst({ newOk: true }, 'noticeVideoChanged');
    }
    // The page can lay another player over this one, or fade to another, while the bar is open.
    if (!opts.behindOk && replaced(video)) {
      return askFirst({ behindOk: true }, 'noticeBehind');
    }
    // The page can rename itself while the clip is made: the name goes with the video as it is now.
    const name = title();
    // What the user chose, as it is at this click: a live window that slides while detection finishes must
    // not move it, and the quality cannot change under the save.
    const r: ClipRange = { start: model.range.start, end: model.range.end };
    const height = model.height;
    const ctrl = new AbortController();
    const gen = saveGen;
    // Taken at once, so Cancel works and more clicks are ignored while detection finishes.
    work = ctrl;
    // The player may have loaded something since nothing was found: look once more before refusing.
    if (!detecting && (!source || again || strangers())) runDetect(true);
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
          work = null;
          notice('info', t('noticeCancelled'));
        }
        return;
      }
    }
    // Pressed on the last video, or while it left: the range belongs to that one, so nothing of the next is copied.
    checkFile();
    // Every refusal below leaves the bar free. Nothing here waits, so no second Save can come between.
    if (work === ctrl) work = null;
    if (stopped || closed || gen !== saveGen) return;
    // Checked at the moment of Save, not only at open: protection or a blocked media host may have appeared.
    if (detectDrm(video)) return stop('drm');
    if (mediaBlocked()) return stop('blocked-host');
    if (interrupted()) return waitForMain();
    if (!source && again) {
      wrong.clear();
      runDetect(true);
      return askPicture('noticeOtherPicture');
    }
    if (!source) return noCopy();
    if (!stillAvailable(r, true)) {
      refreshWindow();
      return liveMoved();
    }
    // Feeds can add a second player or finish loading its metadata while the bar is open.
    if (ambiguousRequest()) return notice('warn', t('noticeAmbiguousSource'), retryActions());
    const len = r.end - r.start;
    if (len < LIMITS.minClip - 0.001) return notice('warn', t('noticeTooShort', formatDuration(LIMITS.minClip)));
    if (len > model.maxClip + 0.001) return notice('warn', t('noticeTooLong', formatDuration(model.maxClip)));
    // After a join a player goes on from how long the parts before it really were, and the list says only about how
    // long. A live list is lined up at its newest end, a recording at its start: past a join from there, the start of the
    // clip can be off by a few frames, and nothing tells by how many.
    if (!opts.joinOk && liveRead?.joins.some((at) => at + liveRead!.offset > r.start === live)) {
      return askFirst({ joinOk: true }, 'noticeJoined');
    }

    work = ctrl;
    const copied = source, byRequest = requestSource;
    lastSave = opts;
    unasked = false;
    failed = undefined;
    cancelPlaySelection();
    copying = !live;
    setState({ kind: 'saving', fraction: 0 });
    /** The bar still follows this save. */
    const followed = (): boolean => work === ctrl && gen === saveGen && !stopped && !closed;
    let other = false;
    try {
      const saved = await fastCopy(copied, r, height, name, ctrl, opts);
      if (!followed()) return saved.keep?.();
      const actions = __PC_HANDOFF__ && settings.handoffUrl ? [action('open-handoff', 'actionOpenHandoff')] : [];
      setState({ kind: 'saved', ...saved, actions });
    } catch (e) {
      const err = toClipError(e);
      // The player named this address itself: no other file of the page is a better guess.
      other = byRequest && err.message === ENGINE_MSG.otherPicture && followed() && !swapped && !orphan;
      if (err.message === ENGINE_MSG.unchecked) warned = copied.url;
      if (!other && followed()) showError(err);
    } finally {
      if (work === ctrl) {
        work = null;
        copying = false;
        if (orphan) leaveLater();
        else if (swapped) sourceChanged(model.state.kind === 'saved' ? '' : t('stopInterrupted'));
        swapped = false;
      }
    }
    if (!other) return;
    // Look among the page's other files: one of them is this video, or none is.
    wrong.add(copied.url);
    return save(opts, true);
  }

  /** The file the user was told cannot be compared with the player. Once is enough. */
  let warned = '';

  function askPicture(key: string): void {
    lastSave = { ...lastSave, pictureOk: true };
    notice('warn', t(key), [reloadAction(), action('retry', 'actionSaveAnyway')]);
  }

  /** The player is gone and its clip is saved: say so for a while, then go too. */
  function leaveLater(): void {
    const timer = win.setInterval(() => {
      if (!video.isConnected && model.state.kind === 'saved' && !bar?.el.matches(':hover')) close();
    }, 6000);
    cleanups.push(() => win.clearInterval(timer));
  }

  /** The page may not read the media: say what can still be done. */
  function corsNotice(): void {
    notice('warn', t(allSites ? 'noticeCorsNone' : 'noticeCorsAllSitesOnly'), allSites ? [] : [settingsAction()]);
  }

  function showError(err: ClipError): void {
    if (err.message === ENGINE_MSG.qualityUnchecked) return notice('warn', t('noticeQualityUnchecked'), retryActions());
    switch (err.code) {
      case 'drm':
        return stop('drm');
      case 'blocked':
        // The extension path refuses local media with its own sentence; that is not a blocked site.
        if (err.message === ENGINE_MSG.localAddress) {
          return notice('error', t('noticeLocalAddress'));
        }
        return stop('blocked-host');
      case 'cors':
        return corsNotice();
      case 'refused':
        // The link may have run out. Try again looks for the player's file afresh, never for one that only looks alike.
        source = null;
        return notice('error', t('noticeRefused'), retryActions());
      case 'stale':
        return notice('error', t('noticeStale', undefined, STALE_EN), [reloadAction()]);
      case 'no-range':
        return notice('warn', t('noticeNoRange'), [
          action('continue-full-download', 'actionContinueFull', true),
          action('dismiss', 'actionDismiss'),
        ]);
      case 'network':
        return notice('error', t('noticeNetwork'), retryActions());
      case 'unsupported':
        const doubt = ({
          [ENGINE_MSG.unsure]: 'noticeUnsure',
          [ENGINE_MSG.otherPicture]: 'noticeOtherPicture',
          [ENGINE_MSG.changed]: 'noticeFileChanged',
          [ENGINE_MSG.unchecked]: 'noticeUnchecked',
        } as Record<string, string>)[err.message];
        if (doubt) return askPicture(doubt);
        return notice('warn', t(
          err.message === ENGINE_MSG.mixedParts ? 'noticeMixedParts'
          : err.message === ENGINE_MSG.noSound ? 'noticeNoSound'
          : err.message === ENGINE_MSG.otherLength ? 'noticeAmbiguousSource'
          : 'noticeUnsupported'), err.message === ENGINE_MSG.noSound ? retryActions() : []);
      case 'too-large':
        // The limit was on the whole file ("download the whole file"): no shorter range can help.
        return notice('error', t(err.message === ENGINE_MSG.wholeFileTooLarge ? 'noticeFileTooLarge' : 'noticeTooLarge'));
      case 'cancelled':
        return notice('info', t('noticeCancelled'));
      default: {
        // The bar follows the live window as it moves, so the range it shows now can be saved.
        if (err.message === ENGINE_MSG.liveMoved) return liveMoved();
        // The file may be in Downloads already: a retry could save it twice.
        if (err.message === t('noticeSaveUnconfirmed')) return notice('error', err.message);
        // Only our own sentences reach the user; raw engine text does not.
        if (err.message === t('noticeSaveBlocked')) return notice('error', err.message, playerActions());
        const known = err.message === t('noticeSaveInterrupted');
        return notice('error', known ? err.message : t('noticeUnknown'), retryActions());
      }
    }
  }

  function playSelection(): void {
    if (stopped) return;
    // The control shows Pause while the selection plays: pressing it stops the playback.
    if (playSel) {
      cancelPlaySelection();
      own();
      video.pause();
      return;
    }
    if (!stillAvailable(model.range, false)) return liveMoved(false);
    if (interrupted()) return waitForMain();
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
      // A player can pause and resume during the seek. The first play() then rejects
      // even though playback resumed, so keep the end stop while it is playing.
      if (playSel === sel && video.paused) cancelPlaySelection();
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
  // What the bar may still have to say after an update has taken the messages away.
  keepWords('toastStarted', 'ariaStarted', 'savingProgress', 'savingStart', 'noticeStale', 'actionReload', 'noticeCancelled', 'noticeUnknown', 'actionRetry');
  const ui = createClipBar(model, {
    onFrameSeek(time: number) { seekTarget = time; own(); },
    onRangeChange(range: ClipRange, edge: RangeEdge, phase: 'drag' | 'commit') {
      if (stopped) return;
      aside();
      rangeEdited = true;
      const edgeTime = (r: ClipRange): number => (edge === 'end' ? r.end : r.start);
      if (phase === 'drag') {
        model.range = range;
        if (interrupted()) return;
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
      set({ range: r });
      // Let go in the first second, it was still about the video before.
      unasked &&= performance.now() - changedAt < 1000;
      if (!work && (model.state.kind === 'notice' || model.state.kind === 'saved')) rest();
      if (interrupted()) {
        preview = null;
        return waitForMain();
      }
      seekPreview(edgeTime(r));
      if (preview && !preview.paused) {
        own();
        video.play().catch(() => undefined);
      }
      preview = null;
      // Let go: the frame that was chosen comes now.
      flushSeek();
    },
    onSave() {
      void save();
    },
    onCancel() {
      work?.abort();
    },
    onClose() {
      // A copy that can go on by itself does. close() alone ends what the bar still holds.
      aside();
      close(true);
    },
    onAction(id: BarActionId) {
      if (id === 'open-settings') return void chrome.runtime.sendMessage({ type: 'pc/open-settings' }).catch(() => {});
      if (id === 'open-player') return void chrome.runtime.sendMessage({ type: 'pc/open-player' }).catch(() => {});
      if (id === 'reload') return location.reload();
      if (stopped) return;
      if (__PC_HANDOFF__ && id === 'open-handoff') return deps.openHandoff();
      switch (id) {
        case 'retry':
          return void save(lastSave);
        case 'continue-full-download':
          return void save({ allowFullDownload: true });

        case 'dismiss':
          return rest();
      }
    },
    onPlaySelection: playSelection,
    onSeek(time: number) {
      if (stopped) return;
      cancelPlaySelection();
      seekPreview(time);
    },
    onHeight(height: number | null) {
      if (stopped || !aside()) return;
      set({ height, modeDetail: modeDetail(height) });
    },
  }, !stopped ? video : undefined, video);
  bar = ui;
  if (!ui.el.isConnected) doc.documentElement.appendChild(ui.el);

  const handle: ControllerHandle = {
    video,
    focus: () => ui.focus(),
    close,
    closed: closedPromise,
    get busy() {
      return !aside();
    },
  };
  current = handle;

  // --- wiring ----------------------------------------------------------------------
  cleanups.push(() => win.clearTimeout(seekTimer));
  if (!blocked) cleanups.push(watchDrm(video, () => stop('drm')));
  cleanups.push(
    trackRect(video, (rect) => {
      // The page removed the video (SPA navigation, a replaced player): the bar has nothing left to clip.
      if (!video.isConnected) {
        if (copying) orphan = true;
        else if (!work && !stopped && !orphan) return queueMicrotask(close);
        else if (!stopped && !orphan) {
          saveGen++;
          stop('interrupted-player');
        }
      }
      // Do not leave an idle bar docked over the next post. Preserve active work and a section the user
      // picked but has not saved, and never restart the departed player on dismissal.
      if (feed && !work && !stopped && !(rangeEdited && model.state.kind !== 'saved') && (rect.bottom <= 0 || rect.top >= win.innerHeight)) {
        touched.playback = true;
        return queueMicrotask(close);
      }
      ui.place(rect, { width: win.innerWidth, height: win.innerHeight });
    }),
  );

  const passive: AddEventListenerOptions = { passive: true };
  listen(video, 'timeupdate', () => {
    // Clear only our own wait notice when the archive clock starts again.
    // Leave a new error or a pending action alone. Never auto-resume a save.
    if (model.state === waiting && !interrupted()) rest();
    if (!sound) findSound();
    set({ playhead: video.currentTime, played: spans(video.played) });
    checkPlaySelection();
  }, passive);

  listen(video, 'progress', () => {
    set({ buffered: spans(video.buffered) });
    if (stopped) return;
    if (live) refreshWindow();
    // Another film in the same player: the strip and Save follow it.
    else if (!work && !detecting && strangers()) runDetect(true);
  }, passive);
  listen(video, 'durationchange', () => {
    if (stopped || swapped) return;
    if (redetectOnDuration && video.duration > 0) {
      redetectOnDuration = false;
      runDetect(keepOnDuration);
      return;
    }
    refreshWindow();
    // A length that grows past the playlist it was matched to is a live stream's.
    if (!live && !work && source?.kind === 'hls' && ambiguousRequest()) runDetect(true);
  }, passive);
  listen(video, 'seeking', () => {
    set({ playhead: video.currentTime });
    if (live && !stopped) refreshWindow();
    // Momentsnip's own seek lands where Momentsnip sent it (the end clamps a target past it). A seek anywhere
    // else is the page's or the user's, even while or just after Momentsnip's: their position wins over a
    // queued preview target, and close() keeps it.
    const atTarget = Math.abs(video.currentTime - Math.min(seekTarget, video.duration || Infinity)) <= 0.01;
    if (atTarget && (seekInFlight || performance.now() <= ownUntil)) return;
    // A looping player starts over before the end can be seen: that is the end of Play selection too.
    if (playSel && video.loop && video.currentTime < 0.1 && playSel.end >= video.duration - 0.25) {
      cancelPlaySelection();
      own();
      return video.pause();
    }
    pendingSeek = null;
    touched.playback = true;
    cancelPlaySelection();
  }, passive);
  listen(video, 'seeked', () => {
    set({ playhead: video.currentTime });
    if (!seekInFlight) return;
    seekInFlight = false;
    // A drag rests longer than its last seek took, and longer still where the player has to load.
    const now = performance.now(), at = video.currentTime;
    const loaded = spans(video.buffered).some(([from, to]) => at >= from && at <= to - 1);
    seekNext = now + Math.max(loaded ? 100 : 200, Math.min(700, (now - seekBegan) * 1.5));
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
  listen(video, 'emptied', () => sourceChanged(), passive);
  listen(video, 'loadstart', checkFile, passive);

  watchQueue();
  if (!stopped) runDetect();
  ui.focus();

  // --- close -----------------------------------------------------------------------
  function restorePlayer(): void {
    // A new source is not the video the user opened the bar on: leave its time and play state alone.
    if (!touched.playback && video.currentSrc === found.src && !interrupted()) {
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

  function close(byUser?: boolean): void {
    if (closed) return;
    closed = true;
    keep(byUser);
    if (model.state.kind === 'notice') failed?.();
    if (rangeEdited && !live && !stopped && model.state.kind !== 'saved') kept.set(video, { src: video.currentSrc, range: model.range });
    else kept.delete(video);
    if (current === handle) current = null;
    work?.abort();
    detectAbort.abort();
    film?.stop.abort();
    cancelPlaySelection();
    for (const off of cleanups.splice(0)) off();
    ui.destroy();
    const active = doc.activeElement;
    if (prevFocus?.isConnected && (!active || active === doc.body || active === ui.el)) {
      prevFocus.focus({ preventScroll: true });
    }
    restorePlayer();
    resolveClosed();
  }

  return handle;
}
