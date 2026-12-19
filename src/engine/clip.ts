// Fast copy: fetch only the bytes/segments that cover [start, end] and remux them to MP4
// without decoding (Mediabunny Conversion with trim + forced copy).
import {
  Conversion,
  ConversionCanceledError,
  HLS_FORMATS,
  Input,
  InputDisposedError,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  StreamTarget,
  UnsupportedInputFormatError,
  UrlSource,
  asc,
  desc,
  prefer,
  type InputVideoTrack,
  type StreamTargetChunk,
} from 'mediabunny';
import {
  ClipError,
  ENGINE_MSG,
  LIVE_SLACK,
  type ClipErrorCode,
  type EngineRequest,
  type EngineResult,
  type ExtEngineRunOptions,
  isBlockedUrl,
  isLocalUrl,
} from '../shared/contracts';
import { parseAttributes, parseHls, pickVariant, segmentStart } from '../detect/hls-probe';
import { endMovieAt } from './mp4-end';

export interface ClipSectionOptions extends ExtEngineRunOptions {
  /** Lowers MAX_OUTPUT_BYTES for this run (tests). Never raises it. */
  maxOutputBytes?: number;
}

/** Output, and bytes fetched, larger than this are refused. */
const MAX_OUTPUT_BYTES = 1.5 * 1024 ** 3;
/** Bound each write to the browser-managed output stream. */
const OUTPUT_CHUNK_BYTES = 1024 * 1024;
/** HTTP answers that retrying the same URL cannot fix. */
const REFUSED_STATUS = new Set([401, 403, 404, 410]);
/** Tries of one read, the first included, before the engine gives up on it. */
const TRIES = 3;
/**
 * Longest single range request; requests end on multiples of it (capRange), as on-demand MP4 reads do
 * (onDemandRange). Mediabunny asks for `bytes=N-` and stops reading once it has what it needs, but
 * the browser has already pulled whatever was in flight (megabytes on a fast link), which would break
 * the section-only budget (R1, REQUIREMENTS §10 check 5). Capped responses are continued by Mediabunny.
 */
export const MAX_RANGE_BYTES = 512 * 1024;
const PROGRESS_INTERVAL_MS = 100;

export interface PlaylistRead {
  text: string;
  base: string;
}

interface RunState {
  bytes: number;
  /** First decisive failure seen by the fetch wrapper; wins over whatever Mediabunny reports. */
  code: ClipErrorCode | null;
  message: string;
  /** The most recent fetch failed (rejected or answered 5xx). */
  fetchFailed: boolean;
  /** Origins that already gave this run a readable response, so CORS cannot be what failed. */
  readOrigins: Set<string>;
  /** URLs that already gave this run a readable response. */
  readUrls: Set<string>;
  /** Failed fetches per URL in this run. */
  failures: Map<string, number>;
  /** Segments the playlists list: true for a whole file, false for a byte range of a larger one. */
  segments: Map<string, boolean>;
  /** The first read of each playlist URL in this run: its text and the URL its URIs resolve against. */
  playlists: Map<string, PlaylistRead>;
  /** MAX_OUTPUT_BYTES or lower. */
  limit: number;
}

export async function clipSection(req: EngineRequest, opts: ClipSectionOptions = {}): Promise<EngineResult> {
  const { signal, onProgress } = opts;
  if (signal?.aborted) throw new ClipError('cancelled');
  if (!(req.end > req.start) || req.start < 0) throw new ClipError('unknown', 'invalid range');

  const limit = Math.min(opts.maxOutputBytes ?? MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
  const state: RunState = {
    bytes: 0,
    code: null,
    message: '',
    fetchFailed: false,
    readOrigins: new Set(),
    readUrls: new Set(),
    failures: new Map(),
    segments: new Map(),
    playlists: new Map(),
    limit,
  };
  const fail = (code: ClipErrorCode, message: string): ClipError => {
    if (!state.code) {
      state.code = code;
      state.message = message;
    }
    return new ClipError(state.code, state.message);
  };
  const isHls = req.kind === 'hls';
  const allowFullDownload = opts.allowFullDownload === true;

  // A speculative read can fail while the requested bytes are already in cache.
  // Mediabunny has no awaiting caller then. Report that failure through this save.
  let readAheadError: ClipError | undefined;
  const source = new UrlSource(req.url, {
    handleUnhandledError(error) {
      readAheadError ??= toClipError(error, state, signal);
    },
    fetchFn: wrapFetch(opts.fetchFn ?? globalThis.fetch.bind(globalThis), state, fail, {
      cutEnd: isHls && !req.anchor ? req.end : undefined,
      allowFullDownload,
      signal,
      refuseLocal: opts.refuseLocal === true,
    }),
    // TRIES in all, then give up (the default policy retries forever outside a window).
    getRetryDelay: (attempts, error) =>
      error instanceof ClipError || state.code || attempts >= TRIES ? null : 0.25 * 2 ** (attempts - 1),
    // A server without Range support sends the whole file once, as a stream. A moov-at-end file is
    // read at its tail first and then back near the start, so nothing may be evicted. The fetch
    // wrapper bounds the size by `limit`.
    // Ranged reads can re-fetch evicted data. Keep the active window small during long saves.
    maxCacheSize: allowFullDownload ? Infinity : 2 * 1024 * 1024,
  });
  // HLS keeps Mediabunny's read-ahead: Mediabunny creates its segment sources. Their requests are still
  // capped to the same blocks (capRange).
  if (!isHls) readOnDemand(source);
  const input = new Input({
    source,
    formats: isHls ? HLS_FORMATS : [MP4, QTFF],
    formatOptions: { hls: { offsetTimestampsByDateTime: false } },
  });
  let conversion: Conversion | null = null;
  let sink: BlobSink | undefined;
  const onAbort = (): void => {
    if (conversion) void conversion.cancel();
    else input.dispose();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    // The tallest (with maxHeight, the tallest at or under it), then the highest bitrate. A key-frame-only
    // (I-frame) rendition only when there is nothing else. hls-probe.ts pickVariant follows the same rule.
    const rank = async (t: InputVideoTrack, shortest: boolean) => {
      const height = await t.getDisplayHeight();
      const keyOnly = await t.hasOnlyKeyPackets();
      return [prefer(!keyOnly), shortest ? asc(height) : desc(height), desc((await t.getBitrate()) ?? 0)];
    };
    const maxHeight = req.maxHeight;
    let video =
      maxHeight !== undefined
        ? await input.getPrimaryVideoTrack({
            filter: async (t) => (await t.getDisplayHeight()) <= maxHeight,
            sortBy: (t) => rank(t, false),
          })
        : null;
    // None at or under the limit: the shortest, the nearest to what was asked.
    video ??= await input.getPrimaryVideoTrack({ sortBy: (t) => rank(t, maxHeight !== undefined) });
    const audio = video ? await video.getPrimaryPairableAudioTrack() : await input.getPrimaryAudioTrack();
    if (!video && !audio) throw new ClipError('unsupported', 'no audio or video track');

    let { start, end } = req;
    if (isHls && req.anchor && video) {
      // Mediabunny counts from the first segment of its own first read of the playlist, which may list later
      // segments than the read the range was measured on. Both name the anchor segment, so move the range
      // by the difference. Reading the track's first timestamp reads that playlist first.
      const first = await video.getFirstTimestamp();
      const at = anchorTime(state.playlists, req.url, req.maxHeight, req.anchor.sequence);
      // The anchor is not in this read, so its place would be a guess: refuse rather than cut other frames.
      if (at === OUTSIDE) throw new ClipError('unknown', ENGINE_MSG.liveMoved);
      // This run did not read the playlist the anchor was measured on (the video comes from another one, such
      // as an EXT-X-MEDIA rendition): the range cannot be lined up, and copying it unmoved could cut other
      // frames. Saving again would not help; recording can.
      if (at === null) throw new ClipError('unsupported', 'live HLS: the anchor playlist was not read');
      const shift = first + at - req.anchor.time;
      start += shift;
      end += shift;
      // The first listed segment starts at `first` on this timeline (media timestamps, not 0). A start
      // before it has left the window: refuse rather than save less than was chosen. The range keeps its
      // length otherwise, so it still meets the minimum the bar enforced.
      if (start < first - LIVE_SLACK) throw new ClipError('unknown', ENGINE_MSG.liveMoved);
      start = Math.max(first, start);
    }

    const estimate = await estimateOutputBytes(input, video, end - start, isHls);
    if (estimate !== null && estimate > limit) throw new ClipError('too-large');

    // Write media sequentially, then let the muxer patch the header and append the index.
    sink = new BlobSink(limit, () => fail('too-large', 'the clip is larger than the limit'));
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: false }),
      target: new StreamTarget(sink.writable()),
    });
    conversion = await Conversion.init({
      input,
      output,
      tracks: 'all',
      video: (t) => (t === video ? {} : { discard: true }),
      audio: (t) => (t === audio ? {} : { discard: true }),
      trim: { start, end },
      // The source's tags (title, cover art, comments) describe the whole file, not this section.
      tags: {},
      copy: { mode: 'forced', boundaryPolicy: 'expand', shiftTolerance: 0 },
      showWarnings: false,
    });
    if (signal?.aborted) throw new ClipError('cancelled');
    if (!conversion.isValid) {
      throw new ClipError('unsupported', conversion.discardedTracks.map((d) => d.reason).join(', '));
    }

    let last = 0;
    if (onProgress) {
      conversion.onProgress = (p) => {
        const now = Date.now();
        if (now - last < PROGRESS_INTERVAL_MS || p >= 1) return;
        last = now;
        onProgress(Math.max(0, p));
      };
    }
    // Read before the copy: once it ends the source is closed at once (below).
    const info = {
      container: (await input.getFormat()).name,
      videoCodec: video ? ((await video.getCodecParameterString()) ?? (await video.getCodec())) : null,
      audioCodec: audio ? ((await audio.getCodecParameterString()) ?? (await audio.getCodec())) : null,
      height: video ? await video.getDisplayHeight() : null,
    };
    await conversion.execute();
    if (readAheadError) throw readAheadError;
    // Mediabunny's packet reader reads up to about a second of media (at least 8 packets a track) past
    // the cut, the copy reads six frames past it, and HLS segments are read ahead. Closing the source now
    // stops a request still in flight before the work below.
    input.dispose();

    if (sink.size === 0) throw new ClipError('unknown', 'empty output');
    await endTracksAt(sink, end - start);
    if (readAheadError) throw readAheadError;
    // The copy is over, so the abort listener has nothing left to cancel.
    if (signal?.aborted) throw new ClipError('cancelled');
    onProgress?.(1);
    return { blob: sink.blob('video/mp4'), mime: 'video/mp4', info: { ...info, bytesFetched: state.bytes } };
  } catch (e) {
    throw toClipError(e, state, signal);
  } finally {
    // Conversion can fail before Mediabunny closes its destination.
    sink?.abort();
    signal?.removeEventListener('abort', onAbort);
    input.dispose();
  }
}

async function estimateOutputBytes(
  input: Input,
  video: InputVideoTrack | null,
  seconds: number,
  isHls: boolean,
): Promise<number | null> {
  if (isHls) {
    // HLS BANDWIDTH is the peak for the whole variant (audio included).
    const bps = video ? await video.getBitrate() : null;
    return bps ? (bps * seconds) / 8 : null;
  }
  const size = await input.source.getSizeOrNull();
  const duration = await input.getDurationFromMetadata();
  return size && duration ? (size * Math.min(seconds, duration)) / duration : null;
}

function toClipError(e: unknown, state: RunState, signal: AbortSignal | undefined): ClipError {
  if (state.code) return new ClipError(state.code, state.message);
  if (e instanceof ClipError) return e;
  if (signal?.aborted || e instanceof ConversionCanceledError || e instanceof InputDisposedError) {
    return new ClipError('cancelled');
  }
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof UnsupportedInputFormatError) return new ClipError('unsupported', message);
  if (/SAMPLE-AES|KEYFORMAT|DRM|encrypt/i.test(message)) return new ClipError('drm', message);
  const http = /(?:Error fetching .*: |^HTTP )(\d{3})/.exec(message);
  if (http) return httpError(Number(http[1]));
  if (state.fetchFailed) return new ClipError('network', message);
  if (/unsupported|codec|invalid m3u8|cannot copy/i.test(message)) return new ClipError('unsupported', message);
  return new ClipError('unknown', message);
}

function httpError(status: number): ClipError {
  return REFUSED_STATUS.has(status)
    ? new ClipError('refused', `the server refused the request (HTTP ${status})`)
    : new ClipError('network', `request failed (HTTP ${status})`);
}

/**
 * Streams the sequential payload into a browser-managed Blob. A write at an
 * earlier position (the mdat size, patched at finalize) is spliced in by slicing the Blob,
 * which does not copy the bytes.
 */
export class BlobSink {
  size = 0;
  private parts: Blob[] = [];
  private stopped = false;
  private stream?: { writer: WritableStreamDefaultWriter<Uint8Array>; result: Promise<Blob> };

  constructor(
    readonly limit: number,
    private readonly tooLarge: () => Error,
  ) {}

  write(data: Uint8Array, position: number): void {
    const end = position + data.byteLength;
    if (end > this.limit) throw this.tooLarge();
    if (position > this.size) throw new Error('output write past the end');
    const piece = new Blob([data as Uint8Array<ArrayBuffer>]);
    if (position === this.size) {
      this.parts.push(piece);
    } else {
      const whole = new Blob(this.parts);
      this.parts = [whole.slice(0, position), piece];
      if (end < this.size) this.parts.push(whole.slice(end));
    }
    this.size = Math.max(this.size, end);
  }

  writable(): WritableStream<StreamTargetChunk> {
    // One native Blob consumer lets Chrome choose its backing store. Building
    // hundreds of individual Blobs keeps the whole payload resident instead.
    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    const writer = pipe.writable.getWriter();
    const result = new Response(pipe.readable).blob();
    // Storage can fail before the first pull. Unblock the producer as well
    // as propagating the original failure when we finish the stream.
    void result.catch((error) => writer.abort(error)).catch(() => {});
    this.stream = { writer, result };
    return new WritableStream<StreamTargetChunk>({
      write: async ({ data, position }) => {
        try {
          if (position + data.byteLength > this.limit) throw this.tooLarge();
          if (position > this.size) throw new Error('output write past the end');
          if (position < this.size) await this.finish();
          for (let offset = 0; offset < data.length; offset += OUTPUT_CHUNK_BYTES) {
            await this.writeChunk(data.subarray(offset, offset + OUTPUT_CHUNK_BYTES), position + offset);
          }
        } catch (error) {
          this.abort();
          throw error;
        }
      },
      close: () => this.finish(),
      abort: () => this.abort(),
    });
  }

  /** StreamTarget supplies owned buffers. Await each write for native backpressure. */
  async writeChunk(data: Uint8Array, position: number): Promise<void> {
    if (this.stopped) throw new ClipError('cancelled');
    if (!this.stream) return this.write(data, position);
    await this.stream.writer.write(data);
    this.size += data.byteLength;
  }

  /** A seek ends the sequential pass. Further writes splice the finished Blob. */
  private async finish(): Promise<void> {
    const output = this.stream;
    if (!output) return;
    await output.writer.close();
    const blob = await output.result;
    if (this.stopped) throw new ClipError('cancelled');
    if (blob.size !== this.size) throw new Error('incomplete output stream');
    this.parts.push(blob);
    this.stream = undefined;
  }

  abort(): void {
    this.stopped = true;
    if (!this.stream) return;
    void this.stream.writer.abort().catch(() => {});
    this.stream = undefined;
  }

  blob(type: string): Blob {
    return new Blob(this.parts, { type });
  }
}

/**
 * Cuts the finished file's edit lists at the clip length, so no frame after the end is shown
 * (see mp4-end.ts). The index (moov) is small and written last, so only it is read back.
 */
export async function endTracksAt(sink: BlobSink, seconds: number): Promise<void> {
  const file = sink.blob('');
  let pos = 0;
  while (pos + 8 <= file.size) {
    const head = new Uint8Array(await file.slice(pos, pos + 16).arrayBuffer());
    const size = sizeOf(head, file.size - pos);
    if (!size) return;
    if (String.fromCharCode(...head.subarray(4, 8)) === 'moov') {
      const moov = new Uint8Array(await file.slice(pos, pos + size).arrayBuffer());
      let out = endMovieAt(moov, seconds, pos + size === file.size);
      // An added edit list must not push a finished clip over the cap: cut in place only. When that
      // cannot end every track, the longer index is written anyway and the sink refuses it as too
      // large, because a clip that plays past its end must not be returned.
      if (out && pos + out.length > sink.limit) out = endMovieAt(moov, seconds, false) ?? out;
      if (out) sink.write(out, pos);
      return;
    }
    pos += size;
  }
}

/** Size of the box whose header is in `head`; null when it is not a valid size. */
function sizeOf(head: Uint8Array, left: number): number | null {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (head.length < 8) return null;
  let size = view.getUint32(0);
  if (size === 1) size = head.length >= 16 ? Number(view.getBigUint64(8)) : 0;
  else if (size === 0) size = left;
  return size >= 8 && size <= left ? size : null;
}

/** True when a playlist uses a key method the engine must not handle (SAMPLE-AES, FairPlay, Widevine, ...). */
export function hasProtectedKey(playlist: string): boolean {
  for (const line of playlist.split(/\r?\n/)) {
    if (!/^#EXT-X-(SESSION-)?KEY:/.test(line)) continue;
    // Parsed as an attribute list: a quoted URI may hold a query parameter named METHOD.
    const attrs = parseAttributes(line.slice(line.indexOf(':') + 1));
    const method = attrs.get('METHOD') ?? 'NONE';
    if (method === 'NONE') continue;
    if (method !== 'AES-128') return true;
    const format = attrs.get('KEYFORMAT');
    if (format && format !== 'identity') return true;
  }
  return false;
}

/**
 * Notes in `out` which segments (and init segments) a media playlist lists as whole files and which
 * as a byte range of a larger file. A byte range wins when one URL is listed both ways.
 */
export function noteSegments(playlist: string, base: string, out: Map<string, boolean>, cutEnd = Infinity): string | undefined {
  // A scheduling hint only. The demuxer still decides which segments to request.
  let time = 0;
  let duration = 0;
  let next: string | undefined;
  let segment = false;
  let ranged = false;
  const note = (uri: string, whole: boolean): void => {
    const url = absoluteUrl(uri, base);
    if (!whole || !out.has(url)) out.set(url, whole);
  };
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) {
      segment = true;
      duration = Number.parseFloat(line.slice(8));
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) ranged = true;
    else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice(11));
      const uri = attrs.get('URI');
      if (uri) note(uri, !attrs.has('BYTERANGE'));
    } else if (line && !line.startsWith('#')) {
      // A URI line: a segment after #EXTINF; in a master playlist, a variant, which is not noted.
      if (segment) {
        note(line, !ranged);
        if (!ranged && !next && time >= cutEnd) next = absoluteUrl(line, base);
        time += duration;
      }
      segment = ranged = false;
    }
  }
  return next && playlist.includes('#EXT-X-ENDLIST') && out.get(next) ? next : undefined;
}

/** anchorTime: that read does not list the anchor segment, so its start could only be estimated. */
export const OUTSIDE = 'outside';

/**
 * Start of media segment `sequence` on the timeline of the first read of the playlist the engine copies:
 * `url` itself, or the variant of a master that pickVariant picks for `maxHeight` (as clipSection picks its
 * track). OUTSIDE when that read lists neither the segment nor the boundary after its last one. Null when
 * this run has not read that playlist or it lists no segment.
 */
export function anchorTime(
  playlists: Map<string, PlaylistRead>,
  url: string,
  maxHeight: number | undefined,
  sequence: number,
): number | typeof OUTSIDE | null {
  const parse = (u: string | undefined) => {
    const read = u === undefined ? undefined : playlists.get(absoluteUrl(u));
    return read && parseHls(read.text, read.base);
  };
  try {
    let p = parse(url);
    if (p?.isMaster) p = parse(pickVariant(p.variants, maxHeight)?.url);
    if (!p || p.isMaster) return null;
    // Only a listed segment, or the boundary after the last one, has an exact start; segmentStart
    // estimates the rest from a neighbour's duration.
    if (p.bounds.length > 1 && (sequence < p.firstSequence || sequence > p.endSequence)) return OUTSIDE;
    return segmentStart(p, sequence);
  } catch {
    return null;
  }
}

/** `uri` resolved against `base` and serialized by the URL parser, so two spellings of one URL match. */
function absoluteUrl(uri: string, base?: string): string {
  try {
    return new URL(uri, base).href;
  } catch {
    return uri;
  }
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function pageOrigin(): string | null {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  return origin && origin !== 'null' ? origin : null;
}

function originOf(url: string): string {
  try {
    return new URL(url, pageOrigin() ?? undefined).origin;
  } catch {
    return '';
  }
}

function isCrossOrigin(url: string): boolean {
  const origin = pageOrigin();
  return origin !== null && originOf(url) !== origin;
}

async function reachable(inner: typeof fetch, url: string, signal: AbortSignal | null | undefined): Promise<boolean> {
  try {
    // A diagnostic request must not block the actual retry on an unreachable origin.
    const deadline = AbortSignal.timeout(2500);
    await inner(url, { method: 'HEAD', mode: 'no-cors', signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
    return true;
  } catch {
    return false;
  }
}

const NETWORK_IDLE_MS = 15_000;

function wrapFetch(
  inner: typeof fetch,
  state: RunState,
  fail: (code: ClipErrorCode, message: string) => ClipError,
  opts: { allowFullDownload: boolean; refuseLocal: boolean; cutEnd?: number; signal?: AbortSignal | undefined },
): typeof fetch {
  const speculative = new Set<string>();
  /** Refuses a request or redirect target on a blocked host (R8) or, when asked, on a local address. */
  const check = (target: string): void => {
    if (isBlockedUrl(target)) throw fail('blocked', 'the media is on a blocked host');
    if (opts.refuseLocal && isLocalUrl(target)) throw fail('blocked', ENGINE_MSG.localAddress);
  };
  return async (input, init) => {
    if (state.code) throw new ClipError(state.code, state.message);
    const url = requestUrl(input);
    check(url);
    // Stop an in-flight read immediately, even before the demuxer has
    // finished opening the input. Keep its own per-read cancellation too.
    if (opts.signal) {
      opts.signal.throwIfAborted();
      const read = init?.signal ?? (input instanceof Request ? input.signal : null);
      init = { ...init, signal: read ? AbortSignal.any([opts.signal, read]) : opts.signal };
    }
    const asked = init;
    init = capRange(url, init);
    const capped = init !== asked;
    let res: Response;
    try {
      // Let the copy finish and dispose a queued read before sending a speculative
      // request. If reordered frames require the segment, fetch it as usual.
      if (speculative.delete(url) && init?.signal) {
        await globalThis.scheduler?.yield?.();
        init.signal.throwIfAborted();
      }
      // A connection that disappears before returning headers can leave
      // Chromium waiting indefinitely. Body reads get separate idle deadlines below.
      const deadline = new AbortController();
      const upstream = init?.signal ?? (input instanceof Request ? input.signal : null);
      const signal = upstream ? AbortSignal.any([upstream, deadline.signal]) : deadline.signal;
      const timer = setTimeout(() => deadline.abort(), NETWORK_IDLE_MS);
      try {
        res = await inner(input, { ...init, signal });
      } catch (error) {
        if (deadline.signal.aborted && !upstream?.aborted) {
          throw fail('network', 'the media server did not respond');
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      if (init?.signal?.aborted) throw e;
      state.fetchFailed = true;
      const failures = (state.failures.get(url) ?? 0) + 1;
      state.failures.set(url, failures);
      // fetch() rejects with the same TypeError when CORS refuses and when the server is unreachable.
      // An opaque no-cors HEAD only gets through in the first case. Once this origin has answered
      // readably in this run, a failure is taken for a dropped connection and retried. On a URL never
      // read, one that lasts through the last try while the server still answers is CORS after all:
      // a CDN may let the page read the playlist and not its segments.
      if (
        e instanceof TypeError &&
        isCrossOrigin(url) &&
        // Probe once per URL. After a failed probe, spend the remaining attempts on real reads.
        (state.readOrigins.has(originOf(url)) ? failures === TRIES && !state.readUrls.has(url) : failures === 1) &&
        (await reachable(inner, url, init?.signal))
      ) {
        throw fail('cors', 'the page may not read this media');
      }
      throw e; // retried by getRetryDelay; mapped to 'network' below when it gives up
    }
    const cancel = (): void => void res.body?.cancel().catch(() => {});
    try {
      if (res.url) check(res.url); // the URL after redirects
    } catch (e) {
      cancel();
      throw e;
    }
    if (res.type !== 'opaque') {
      state.readOrigins.add(originOf(url));
      state.readUrls.add(url);
    }
    if (REFUSED_STATUS.has(res.status)) {
      cancel();
      const err = httpError(res.status);
      throw fail(err.code, err.message);
    }
    state.fetchFailed = res.status >= 500;
    if (res.status >= 500) {
      cancel();
      throw new Error(`HTTP ${res.status}`); // a rejection, so Mediabunny retries it
    }

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const length = Number(res.headers.get('content-length') ?? NaN);
    // A segment that its playlist lists as a whole file is needed whole anyway: a full answer to it is
    // read like a ranged one, within the run's byte limit.
    const wholeFile =
      headers.has('range') &&
      res.status === 200 &&
      !res.headers.get('content-range') &&
      !isPlaylist(url, res) &&
      state.segments.get(absoluteUrl(url)) !== true;
    // R1: the whole file only when the user said yes, whatever its size. A file no bigger than one read is
    // no exception: the server still ignored the range, so a section copy cannot tell it from a large file
    // before the bytes arrive, and the user chose a section, not the file.
    if (wholeFile) {
      if (!opts.allowFullDownload) {
        cancel();
        throw fail('no-range', 'the server ignores Range requests');
      }
      // The whole file is about to be kept in memory: refuse before downloading it.
      // Its own message: a shorter range cannot help when the limit applies to the whole file.
      if (opts.allowFullDownload && length > state.limit) {
        cancel();
        throw fail('too-large', ENGINE_MSG.wholeFileTooLarge);
      }
    }

    const stalled = () => fail('network', 'the media server stopped sending data');
    if (isPlaylist(url, res) && res.ok) {
      // Counted as it arrives, so a playlist over the limit is refused before all of it is read.
      const counted = res.body && countBytes(res.body, state, stalled, () => fail('too-large', 'fetched more than the limit'));
      const text = await new Response(counted).text();
      if (hasProtectedKey(text)) throw fail('drm', 'protected HLS key method');
      // Mediabunny resolves the playlist's URIs against the URL after redirects.
      const base = res.redirected && res.url ? res.url : url;
      const next = noteSegments(text, base, state.segments, opts.cutEnd);
      if (next) speculative.add(next);
      const key = absoluteUrl(url);
      if (!state.playlists.has(key)) state.playlists.set(key, { text, base });
      return rebuild(res, text);
    }
    // Content-Range is not a CORS-safelisted header. When the page may not read it, Mediabunny
    // would take a capped answer's Content-Length for the size of the whole file and stop there.
    // Without a length the size stays unknown and Mediabunny keeps reading until the server says 416.
    const hideLength = capped && res.status === 206 && !/\/\d+/.test(res.headers.get('content-range') ?? '');
    const overMessage = wholeFile && opts.allowFullDownload ? ENGINE_MSG.wholeFileTooLarge : 'fetched more than the limit';
    const body = res.body ? countBytes(res.body, state, stalled, () => fail('too-large', overMessage)) : null;
    return rebuild(res, body, hideLength);
  };
}

/** Reads start this many bytes early, on a multiple of it (Mediabunny's own padding for backward reads). */
const READ_GRANULE = 64 * 1024;

/**
 * Prefetch profile for on-demand reads: a read starts one READ_GRANULE early, on a multiple of it, and
 * ends at the end of its MAX_RANGE_BYTES block. Nothing is added for reads that have not happened, so
 * the bytes fetched follow from the bytes the demuxer reads, not from how fast it reads them.
 */
export function onDemandRange(start: number, end: number, block = MAX_RANGE_BYTES): { start: number; end: number } {
  return {
    start: Math.max(0, Math.floor((start - READ_GRANULE) / READ_GRANULE) * READ_GRANULE),
    end: Math.ceil(end / block) * block,
  };
}

interface OrchestratedSource {
  _orchestrator?: { options?: { prefetchProfile?: unknown } };
}

/**
 * Makes a UrlSource read on demand (onDemandRange). Mediabunny's network profile extends a sequential
 * reader's target to the next power of two of its region, so it keeps requesting ranges past the end
 * of the cut until the input is closed, as far as CPU timing lets it. UrlSource has no option for this
 * (CustomSource has), so this replaces its read orchestrator's profile. Returns false and changes
 * nothing when that internal is not there: the library's read-ahead stays.
 */
export function readOnDemand(source: UrlSource): boolean {
  const options = (source as unknown as OrchestratedSource)._orchestrator?.options;
  if (!options || typeof options.prefetchProfile !== 'function') return false;
  options.prefetchProfile = (start: number, end: number) => onDemandRange(start, end);
  return true;
}

/**
 * Ends an open-ended range, or one longer than `cap` bytes, at the end of the `cap`-byte block that holds
 * its start: a request is at most `cap` bytes and ends where an on-demand read ends. Shorter ranges and
 * playlists are left alone.
 */
export function capRange(url: string, init: RequestInit | undefined, cap = MAX_RANGE_BYTES): RequestInit | undefined {
  if (!init?.headers || /\.m3u8?$/i.test(url.split(/[?#]/)[0] ?? '')) return init;
  const headers = new Headers(init.headers);
  const m = /^bytes=(\d+)-(\d*)$/.exec(headers.get('range') ?? '');
  if (!m) return init;
  const start = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) - start < cap) return init;
  const last = (Math.floor(start / cap) + 1) * cap - 1;
  headers.set('range', `bytes=${start}-${last}`);
  return { ...init, headers };
}

function isPlaylist(url: string, res: Response): boolean {
  if (/mpegurl/i.test(res.headers.get('content-type') ?? '')) return true;
  try {
    return /\.m3u8?$/i.test(new URL(url, 'http://x').pathname);
  } catch {
    return false;
  }
}

function countBytes(
  body: ReadableStream<Uint8Array>,
  state: RunState,
  stalled: () => Error,
  tooLarge: () => Error,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      // Only charge time waiting for bytes, never time spent processing a chunk.
      // Cancelling the fetch reader also settles its pending read.
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        void reader.cancel().catch(() => {});
      }, NETWORK_IDLE_MS);
      try {
        let chunk = await reader.read();
        while (!chunk.done && !chunk.value.byteLength) chunk = await reader.read();
        if (expired) return controller.error(stalled());
        if (chunk.done) return controller.close();
        const value = chunk.value;
        state.bytes += value.byteLength;
        if (state.bytes > state.limit) {
          void reader.cancel().catch(() => {});
          return controller.error(tooLarge());
        }
        controller.enqueue(value);
      } catch (e) {
        controller.error(e);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** A new Response with a replaced body that keeps the fields Mediabunny reads (url, redirected, type). */
function rebuild(res: Response, body: BodyInit | null, hideLength = false): Response {
  const headers = new Headers(res.headers);
  if (hideLength) headers.delete('content-length');
  const out = new Response(res.status === 204 || res.status === 304 ? null : body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
  for (const key of ['url', 'redirected', 'type'] as const) {
    Object.defineProperty(out, key, { value: res[key] });
  }
  return out;
}
