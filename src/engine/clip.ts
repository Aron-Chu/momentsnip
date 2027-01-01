// Fetches only the bytes/segments that cover [start, end] and writes them to an MP4 (Mediabunny Conversion with
// trim). What MP4 players can play is copied without decoding. The picture is encoded again when the clip could
// not start on the chosen frame otherwise, or when it is VP8; the sound only when it is Vorbis.
import {
  ADTS,
  CanvasSink,
  Conversion,
  ConversionCanceledError,
  EncodedPacketSink,
  HLS_FORMATS,
  Input,
  InputDisposedError,
  MP3,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  Quality,
  StreamTarget,
  UnsupportedInputFormatError,
  UrlSource,
  WEBM,
  asc,
  canEncodeAudio,
  desc,
  prefer,
  type ConversionAudioOptions,
  type ConversionVideoOptions,
  type EncodedPacket,
  type InputFormat,
  type InputAudioTrack,
  type InputVideoTrack,
  type StreamTargetChunk,
} from 'mediabunny';
import {
  ClipError,
  ENGINE_MSG,
  LIVE_SLACK,
  type ClipErrorCode,
  type EngineRequest,
  type FileMarks,
  type FrameReader,
  type EngineResult,
  type ExtEngineRunOptions,
  isBlockedUrl,
  isLocalUrl,
} from '../shared/contracts';
import { dashReader } from '../detect/dash';
import { keyIsProtected, parseAttributes, parseHls, pickVariant, segmentStart } from '../detect/hls-probe';
import { cutToParts, type HlsCut } from './hls-parts';
import { endMovieAt } from './mp4-end';

export type ClipSectionOptions = ExtEngineRunOptions;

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
/**
 * Share of the progress for reading the index, which comes before the first frame and can be most of a save out of
 * a long file. Its length is not known, so the share fills ever slower: half of it at INDEX_HALF_BYTES.
 */
const INDEX_SHARE = 0.2;
const INDEX_HALF_BYTES = 4 * 1024 * 1024;
/** Answers in a row that broke off, each less than DROP_BYTES further, before the run gives up. */
const MAX_DROPS = 5;
const DROP_BYTES = 64 * 1024;
const FILE_FORMATS: InputFormat[] = [MP4, QTFF, WEBM];
/** A DASH manifest may list WebM. */
const LIST_FORMATS: InputFormat[] = HLS_FORMATS;
/** A key frame this close before the start, seconds, is near enough: the copy starts there. */
export const EXACT_LEAD = 0.1;
/** Seconds the encoded picture and the copied sound may run apart (Mediabunny's own limit in one conversion). */
const STEP = 1;
/** Seconds a file's length may differ from the player's: sound often ends a little after the picture. */
const SAME_LENGTH = 1;

export interface PlaylistRead {
  text: string;
  base: string;
  /** Seconds of it, before its first segment in use, that Mediabunny was not told about (cutToParts). */
  skipped?: number;
}

interface RunState {
  bytes: number;
  /** Called as bytes arrive. */
  onBytes?: () => void;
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
  /** Per URL: answers in a row that broke off with next to nothing gained, and how much the last one held. */
  drops: Map<string, { count: number; got: number }>;
  /** Segments the playlists list: true for a whole file, false for a byte range of a larger one. */
  segments: Map<string, boolean>;
  /** The first read of each playlist URL in this run: its text and the URL its URIs resolve against. */
  playlists: Map<string, PlaylistRead>;
  /** MAX_OUTPUT_BYTES or lower. */
  limit: number;
}

/** Bytes summed together to see whether a file is still the same. */
const PIECE = 1024;

/**
 * Holds the bytes of one answer, which starts at byte `at`, against `marks`. With `grow`, what is new there is noted.
 * Call it with each chunk, and with nothing at the end. True: a piece is not what it was.
 */
export function compareBytes(marks: FileMarks, at: number, grow: boolean): (chunk?: Uint8Array) => boolean {
  const { pieces } = marks;
  let sum = 0, begun = false;
  /** The last piece of a file is seldom a full one: it is known by where it ends. */
  const differs = (key: number): boolean => {
    const was = pieces.get(key);
    if (was === undefined) {
      if (grow) pieces.set(key, sum);
      return false;
    }
    if (was !== sum) return true;
    if (!grow) marks.met = true;
    return false;
  };
  return (chunk) => {
    if (!chunk) return begun && at % PIECE > 0 && differs(-at);
    for (let i = 0; i < chunk.length;) {
      if (at % PIECE === 0) {
        sum = 0;
        begun = true;
      }
      const stop = Math.min(chunk.length, i + PIECE - (at % PIECE));
      at += stop - i;
      for (; i < stop; i++) sum = Math.imul(sum ^ chunk[i]!, 16777619) + 1 | 0;
      if (begun && at % PIECE === 0 && differs(at / PIECE)) return true;
    }
    return false;
  };
}

function newRun(limit: number) {
  const state: RunState = {
    bytes: 0,
    code: null,
    message: '',
    fetchFailed: false,
    readOrigins: new Set(),
    readUrls: new Set(),
    failures: new Map(),
    drops: new Map(),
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
  return { state, fail };
}

/** The strip's reads end on a multiple of this: a picture is small, and a file is opened for it with every bar. */
const FRAME_BLOCK = 128 * 1024;
/** Bytes all pictures of one strip may take: a strip is a help, not a download. */
const MAX_FRAME_BYTES = 96 * 1024 * 1024;

/** Largest playlist a copy reads, unpacked, and the most text its addresses may come to once they are written out. */
const MAX_LIST_BYTES = 8 * 1024 * 1024, MAX_LIST_TEXT = 64 * 1024 * 1024;
/** Most setups one section may use, and the size of each: a real one is a few KB. */
const MAX_SETUPS = 32, MAX_SETUP_BYTES = 1024 * 1024;

/**
 * Reads pictures for the strip through the same guards as a copy, from the smallest rendition that
 * still fills a cell. For players whose file a second element cannot open. Encrypted media, a blocked host or a
 * server without ranges give no picture, and nothing is tried twice.
 */
export function openFrames(
  req: Pick<EngineRequest, 'url' | 'kind' | 'length'>,
  opts: ExtEngineRunOptions = {},
): FrameReader {
  const { signal } = opts;
  const { state, fail } = newRun(MAX_FRAME_BYTES);
  const isHls = req.kind !== 'mp4';
  const pageFetch = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const dash = req.kind === 'dash' ? dashReader(req.url, pageFetch, (url, init) => fetchFn(url, init)) : null;
  const marks: FileMarks = { pieces: new Map() };
  const fetchFn = wrapFetch(dash?.fetch ?? pageFetch, state, fail, {
    section: isHls ? { start: 0, end: Infinity } : undefined,
    allowFullDownload: false,
    refuseLocal: false,
    main: req.url,
    made: (url) => !!dash?.dash?.tracks.has(absoluteUrl(url)),
    signal,
    ...(!isHls && { marks, grow: true, block: FRAME_BLOCK }),
  });
  const source = new UrlSource(req.url, {
    handleUnhandledError() { /* The read that needs the bytes reports it. */ },
    fetchFn,
    getRetryDelay: (attempts, error) => (error instanceof ClipError || state.code || attempts >= TRIES ? null : 0.5),
    maxCacheSize: 2 * 1024 * 1024,
  });
  if (!isHls) readOnDemand(source, FRAME_BLOCK);
  const input = new Input({ source, formats: isHls ? LIST_FORMATS : FILE_FORMATS, formatOptions: { hls: { offsetTimestampsByDateTime: false } } });
  signal?.addEventListener('abort', () => input.dispose(), { once: true });
  const open = async () => {
    const track = await input.getPrimaryVideoTrack({
      sortBy: async (t) => {
        const height = await t.getDisplayHeight();
        const fills = height >= 160;
        return [prefer(!(await t.hasOnlyKeyPackets())), prefer(fills), fills ? asc(height) : desc(height), asc((await t.getBitrate()) ?? 0)];
      },
    });
    if (!track) throw new ClipError('unsupported', 'no video track');
    if (req.length !== undefined) {
      const length = await input.getDurationFromMetadata();
      if (length && Math.abs(length - req.length) > SAME_LENGTH) throw new ClipError('unsupported', ENGINE_MSG.otherLength);
    }
    const first = await track.getFirstTimestamp();
    const wide = (await track.getDisplayWidth()) >= (await track.getDisplayHeight());
    const shift = await clockShift(input, dash, pickedRead(state.playlists, req.url, undefined));
    return { sink: new CanvasSink(track, wide ? { width: 192 } : { height: 192 }), first, shift };
  };
  let opened: ReturnType<typeof open> | undefined;
  const read: FrameReader = async (time) => {
    if (signal?.aborted) return null;
    const { sink, first, shift } = await (opened ??= open());
    return (await sink.getCanvas(Math.max(first, time + shift)))?.canvas ?? null;
  };
  // A file that has no picture this browser can show still has an index.
  read.marks = () => (opened ??= open()).then(() => marks, () => marks);
  return read;
}

export async function clipSection(req: EngineRequest, opts: ClipSectionOptions = {}): Promise<EngineResult> {
  const { signal, onProgress } = opts;
  if (signal?.aborted) throw new ClipError('cancelled');
  if (!(req.end > req.start) || req.start < 0) throw new ClipError('unknown', 'invalid range');

  const limit = Math.min(opts.maxOutputBytes ?? MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
  const { state, fail } = newRun(limit);
  // DASH is read as the HLS playlists dash.ts makes of it.
  const isHls = req.kind !== 'mp4';
  const allowFullDownload = opts.allowFullDownload === true;

  // A speculative read can fail while the requested bytes are already in cache.
  // Mediabunny has no awaiting caller then. Report that failure through this save.
  let readAheadError: ClipError | undefined;
  const pageFetch = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  // An index in a media file is a media request like the others, so it goes through the same checks.
  const dash = req.kind === 'dash' ? dashReader(req.url, pageFetch, (url, init) => fetchFn(url, init)) : null;
  const fetchFn = wrapFetch(dash?.fetch ?? pageFetch, state, fail, {
    section: isHls ? req : undefined,
    allowFullDownload,
    signal,
    refuseLocal: opts.refuseLocal === true,
    main: req.url,
    made: (url) => !!dash?.dash?.tracks.has(absoluteUrl(url)),
    marks: isHls ? undefined : opts.marks,
    file: req.url,
  });
  const inputs: Input[] = [];
  const open = (url: string, formats: InputFormat[]): Input => {
    const source = new UrlSource(url, {
      handleUnhandledError(error) {
        readAheadError ??= toClipError(error, state, signal);
      },
      fetchFn,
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
    if (formats !== LIST_FORMATS) readOnDemand(source);
    const opened = new Input({ source, formats, formatOptions: { hls: { offsetTimestampsByDateTime: false } } });
    inputs.push(opened);
    return opened;
  };
  const close = (): void => inputs.forEach((i) => i.dispose());
  const input = open(req.url, isHls ? LIST_FORMATS : FILE_FORMATS);
  let last = 0;
  let shown = 0;
  /** Throttled, and never backwards: a copy after a failed encode starts over. */
  const report = (p: number): void => {
    const now = Date.now();
    if (now - last < PROGRESS_INTERVAL_MS || p < shown || p >= 1) return;
    last = now;
    onProgress?.((shown = p));
  };
  state.onBytes = () => report((INDEX_SHARE * state.bytes) / (state.bytes + INDEX_HALF_BYTES));
  let sink: BlobSink | undefined;
  let stop = close;
  const onAbort = (): void => stop();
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
    let audio = video ? await video.getPrimaryPairableAudioTrack() : await input.getPrimaryAudioTrack();
    if (!video && !audio) throw new ClipError('unsupported', 'no audio or video track');
    // A file the page asked for that no element names: an advert, a preview or one track of the video must not pass
    // for the video itself.
    if (req.length !== undefined) {
      const length = await input.getDurationFromMetadata();
      if (!video || (length && Math.abs(length - req.length) > SAME_LENGTH)) {
        throw new ClipError('unsupported', ENGINE_MSG.otherLength);
      }
    }
    // The page plays the sound from a file of its own.
    let soundInput = input;
    if (video && !audio && req.soundUrl) {
      soundInput = open(req.soundUrl, [...FILE_FORMATS, MP3, ADTS]);
      audio = await soundInput.getPrimaryAudioTrack();
    }
    // The player was heard, and nothing here has its sound: a silent clip is not what the user saw.
    if (video && !audio && req.heard) throw new ClipError('unsupported', ENGINE_MSG.noSound);

    let { start, end } = req;
    // Reads the playlist, if nothing has yet: it may be cut down to the part that holds the section.
    if (isHls && !req.anchor) await (video ?? audio)!.getDecoderConfig();
    const skipped = (): number => pickedRead(state.playlists, req.url, req.maxHeight)?.skipped ?? 0;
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
      // frames. Saving again would not help.
      if (at === null) throw new ClipError('unsupported', 'live HLS: the anchor playlist was not read');
      const shift = first + at - skipped() - req.anchor.time;
      start += shift;
      end += shift;
      // The first listed segment starts at `first` on this timeline (media timestamps, not 0). A start
      // before it has left the window: refuse rather than save less than was chosen. The range keeps its
      // length otherwise, so it still meets the minimum the bar enforced.
      if (start < first - LIVE_SLACK) throw new ClipError('unknown', ENGINE_MSG.liveMoved);
      start = Math.max(first, start);
    } else {
      const shift = (await clockShift(input, dash, pickedRead(state.playlists, req.url, req.maxHeight))) - skipped();
      start = Math.max(0, start + shift);
      end += shift;
    }

    const estimate = await estimateOutputBytes(input, video, end - start, isHls);
    if (estimate !== null && estimate > limit) throw new ClipError('too-large');

    // The verified key packet a copy starts at (Conversion's forced expand path). What lies between it
    // and the start stays in a copied file, hidden by the edit list.
    const packets = video && new EncodedPacketSink(video);
    const key = packets && (await packets.getKeyPacket(start, { verifyKeyPackets: true }));
    const lead = key ? Math.max(0, start - key.timestamp) : 0;

    // Few players and editors open VP8 or Vorbis in an MP4.
    const vp8 = !!video && (await video.getCodec()) === 'vp8';
    const encoding = video && key && (vp8 || lead > EXACT_LEAD) ? await encodingFor(video, key, start, end, vp8) : null;
    if (vp8 && !encoding) throw new ClipError('unsupported', 'VP8 without WebCodecs');
    const vorbis = !!audio && (await audio.getCodec()) === 'vorbis';
    const newSound = vorbis ? await soundEncodingFor(audio!) : null;

    // Read before the copy: once it ends the source is closed at once (below).
    const info = {
      container: dash ? 'DASH' : (await input.getFormat()).name,
      videoCodec: video ? ((await video.getCodecParameterString()) ?? (await video.getCodec())) : null,
      audioCodec: audio ? ((await audio.getCodecParameterString()) ?? (await audio.getCodec())) : null,
      height: video ? await video.getDisplayHeight() : null,
    };
    state.onBytes = undefined;
    const read = shown;
    /** Writes the section into a new sink. `encoding` makes the first frame the chosen one; without it both tracks are copied. */
    const write = async (encoding: ConversionVideoOptions | null): Promise<void> => {
      // Write media sequentially, then let the muxer patch the header and append the index.
      sink = new BlobSink(limit, () => fail('too-large', 'the clip is larger than the limit'));
      const output = new Output({
        format: new Mp4OutputFormat({ fastStart: false }),
        target: new StreamTarget(sink.writable()),
      });
      const convert = async (from: Input, v: ConversionVideoOptions | null, a: ConversionAudioOptions | null): Promise<Conversion> => {
        const conversion = await Conversion.init({
          input: from,
          output,
          tracks: 'all',
          video: (t) => (v && t === video ? v : { discard: true }),
          audio: (t) => (a && t === audio ? a : { discard: true }),
          trim: { start, end },
          copy: v?.forceTranscode || a?.forceTranscode ? false : { mode: 'forced', boundaryPolicy: 'expand', shiftTolerance: 0 },
          composable: true,
          showWarnings: false,
        });
        const lost = conversion.discardedTracks.filter((d) => d.reason !== 'discarded_by_user');
        if (lost.length) throw new ClipError('unsupported', lost.map((d) => d.reason).join(', '));
        return conversion;
      };
      // One conversion either copies both tracks or may encode both, and reads one file. Anything else takes two
      // conversions into one output.
      const parts =
        video && audio && (encoding || newSound || soundInput !== input)
          ? [await convert(input, encoding ?? {}, null), await convert(soundInput, null, newSound ?? {})]
          : [await convert(input, video && (encoding ?? {}), audio && (newSound ?? {}))];
      stop = () => {
        for (const part of parts) void part.cancel();
        void output.cancel();
      };
      if (signal?.aborted) throw new ClipError('cancelled');
      if (onProgress) parts[0]!.onProgress = (p) => report(read + (1 - read) * p);
      await output.start();
      if (parts[1]) {
        // In step, so neither runs ahead and pushes media the other still needs out of the read cache.
        for (let until = STEP; until < end - start; until += STEP) await Promise.all(parts.map((c) => c.execute({ until })));
      }
      await Promise.all(parts.map((c) => c.execute()));
      await output.finalize();
    };
    let encoded = !!encoding;
    try {
      await write(encoding);
    } catch (e) {
      // A decoder or encoder that failed after it said it could: copy instead. A failed read, a cancel or a
      // size limit would only fail again.
      if (!encoding || vp8 || state.code || state.fetchFailed || readAheadError || signal?.aborted) throw e;
      stop();
      sink?.abort();
      encoded = false;
      await write(null);
    }
    if (readAheadError) throw readAheadError;
    // Mediabunny's packet reader reads up to about a second of media (at least 8 packets a track) past
    // the cut, the copy reads six frames past it, and HLS segments are read ahead. Closing the source now
    // stops a request still in flight before the work below.
    close();

    if (!sink?.size) throw new ClipError('unknown', 'empty output');
    await endTracksAt(sink, end - start);
    const blob = sink.blob('video/mp4');
    if (readAheadError) throw readAheadError;
    // The copy is over, so the abort listener has nothing left to cancel.
    if (signal?.aborted) throw new ClipError('cancelled');
    onProgress?.(1);
    return {
      blob,
      mime: 'video/mp4',
      info: {
        ...info,
        ...(newSound && { audioCodec: newSound.codec! }),
        ...(encoded ? { videoCodec: 'avc', exact: 'encoded' } : { lead, ...(lead <= EXACT_LEAD && { exact: 'copy' }) }),
        bytesFetched: state.bytes,
      },
    };
  } catch (e) {
    throw toClipError(e, state, signal);
  } finally {
    // Conversion can fail before Mediabunny closes its destination.
    sink?.abort();
    signal?.removeEventListener('abort', onAbort);
    close();
  }
}

/**
 * Largest section encoded again for an exact start: seconds, and pixels in all (a minute of 1080p at 60 frames a
 * second, half a minute of 4K at 30). Measured in Chromium with its software H.264 encoder on a fast desktop:
 * 31 s for a minute of 1080p60, 16 s for 1080p30, 26 s for half a minute of 4K. A computer four times slower
 * still needs no more than about two minutes.
 */
export const MAX_ENCODE_SECONDS = 120;
export const MAX_ENCODE_PIXELS = 1920 * 1080 * 60 * 60;
/** H.264 bits for one bit of the source's codec: the picture must keep its detail through one more encode. */
const BITRATE_FACTOR: Partial<Record<string, number>> = { avc: 2, vp8: 2 };
/** Fewest bits per pixel and frame: a section measured on a still part must not starve the rest. */
const MIN_BITS_PER_PIXEL = 0.1;
/** Codec strings of 8-bit 4:2:0 pictures. H.264 as WebCodecs encodes it keeps nothing deeper. */
const EIGHT_BIT = /^(avc[13]\.(42|4d|58|64)|h(vc|ev)1\.1\.|vp8|vp09\.00|av01\.0\..*\.08)/i;

/**
 * How to encode the section again so that it starts on the chosen frame, or null when this browser has no
 * WebCodecs (a page without https), it would take too long, or the picture would lose something (HDR, 10 bits,
 * pixels that are not square). Conversion still checks that this browser can decode and encode it.
 * `must`: it cannot be copied at all, so it may take as long as it needs.
 */
export async function encodingFor(video: InputVideoTrack, key: EncodedPacket, start: number, end: number, must = false): Promise<ConversionVideoOptions | null> {
  const seconds = end - start;
  if (!('VideoEncoder' in globalThis) || (!must && seconds > MAX_ENCODE_SECONDS)) return null;
  const width = await video.getCodedWidth();
  const height = await video.getCodedHeight();
  if (
    !EIGHT_BIT.test((await video.getCodecParameterString()) ?? '') ||
    (await video.hasHighDynamicRange()) ||
    width !== (await video.getSquarePixelWidth()) ||
    height !== (await video.getSquarePixelHeight())
  ) return null;
  const codec = (await video.getCodec()) ?? '';
  // Chrome shows a small picture that names no colours as BT.601 (VP9 and AV1 excepted), but its encoder would
  // name them BT.709, and the greens would shift. The decoder passes on what is written here.
  const colors = (await video.getDecoderConfig())?.colorSpace;
  if (colors && !colors.matrix && (await video.getDisplayHeight()) < 720 && !/^(vp9|av1)$/.test(codec)) {
    colors.primaries = colors.transfer = colors.matrix = 'smpte170m';
  }
  // Measured on the first seconds that have to be read anyway.
  const until = Math.min(key.timestamp + 4, end);
  let bytes = 0;
  let frames = 0;
  let span = 0;
  for await (const p of new EncodedPacketSink(video).packets(key, undefined, { metadataOnly: true })) {
    if (p.timestamp >= until) break;
    span = Math.max(span, p.timestamp + p.duration - key.timestamp);
    bytes += p.byteLength;
    frames++;
  }
  if (!span || (!must && (frames / span) * seconds * width * height > MAX_ENCODE_PIXELS)) return null;
  // Bits a frame, times the 30 frames a second Chrome's encoder budgets for when it is told no frame rate
  // (Mediabunny passes one only to resample): at the real rate, 60 a second came out twice as large as asked.
  const bitrate = Math.round(30 * Math.max(((bytes * 8) / frames) * (BITRATE_FACTOR[codec] ?? 3), width * height * MIN_BITS_PER_PIXEL));
  return { codec: 'avc', quality: new Quality({ bitrate }), forceTranscode: true };
}

/** AAC, which everything plays, or Opus in a browser that has no AAC encoder. */
async function soundEncodingFor(audio: InputAudioTrack): Promise<ConversionAudioOptions> {
  const numberOfChannels = await audio.getNumberOfChannels();
  const sampleRate = await audio.getSampleRate();
  const quality = new Quality({ bitrate: 96_000 * Math.min(2, numberOfChannels) });
  const aac = await canEncodeAudio('aac', { numberOfChannels, sampleRate, quality });
  return { codec: aac ? 'aac' : 'opus', quality, forceTranscode: true };
}

interface HlsReader {
  _getDemuxer?(): Promise<{ getMediaOffsetForDiscontinuity?(discontinuity: number): Promise<number> }>;
}

/** What Mediabunny adds to a media timestamp of an HLS input so that its first frame is at 0. It has no option that tells. */
export async function mediaOffset(input: Input): Promise<number> {
  const demuxer = await (input as unknown as HlsReader)._getDemuxer?.();
  return (await demuxer?.getMediaOffsetForDiscontinuity?.(0)) ?? 0;
}

/**
 * Seconds from the player's clock to Mediabunny's, which starts at the first frame. A DASH player shows the media's
 * own timestamps, less an offset of the manifest's. So does an HLS player of MP4 parts that start at 0, where the
 * first frame shows a little later when frames are stored out of order. Players of TS parts differ by a frame or two
 * in where they put the first one, and the file does not tell, so those times stay as they are.
 */
async function clockShift(input: Input, dash: ReturnType<typeof dashReader> | null, read: PlaylistRead | undefined): Promise<number> {
  if (dash?.dash) return dash.dash.offset + (await mediaOffset(input));
  if (!read || read.skipped || !/^#EXT-X-MAP:/m.test(read.text)) return 0;
  const own = await mediaOffset(input);
  return Math.abs(own) < 0.5 ? own : 0;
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

/** True when a playlist encrypts its media in any way, AES-128 included: the engine never decrypts. */
export function hasProtectedKey(playlist: string): boolean {
  return playlist.split(/\r\n|\r|\n/).some((raw) => {
    const line = raw.trim();
    // Parsed as an attribute list: a quoted URI may hold a query parameter named METHOD.
    return /^#EXT-X-(SESSION-)?KEY:/i.test(line) && keyIsProtected(parseAttributes(line.slice(line.indexOf(':') + 1)));
  });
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
  try {
    const read = pickedRead(playlists, url, maxHeight);
    const p = read && parseHls(read.text, read.base);
    if (!p || p.isMaster) return null;
    // Only a listed segment, or the boundary after the last one, has an exact start; segmentStart
    // estimates the rest from a neighbour's duration.
    if (p.bounds.length > 1 && (sequence < p.firstSequence || sequence > p.endSequence)) return OUTSIDE;
    return segmentStart(p, sequence);
  } catch {
    return null;
  }
}

/** This run's first read of the playlist it copies: `url` itself, or the variant pickVariant picks from a master. */
function pickedRead(playlists: Map<string, PlaylistRead>, url: string, maxHeight: number | undefined): PlaylistRead | undefined {
  const read = playlists.get(absoluteUrl(url));
  const p = read && parseHls(read.text, read.base);
  if (!p?.isMaster) return read;
  return playlists.get(absoluteUrl(pickVariant(p.variants, maxHeight)?.url ?? ''));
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
  opts: {
    /** What is copied, when it is HLS. */
    section: Pick<EngineRequest, 'start' | 'end' | 'anchor'> | undefined;
    allowFullDownload: boolean;
    refuseLocal: boolean;
    /** The address the run was asked to copy. */
    main: string;
    signal?: AbortSignal | undefined;
    /** What the file was before. Another one stops the run. */
    marks?: FileMarks | undefined;
    /** This run reads it for the first time. */
    grow?: boolean;
    /** Bytes one request asks for at most (MAX_RANGE_BYTES). */
    block?: number;
    /** The file `marks` is about, where a run reads more than one. */
    file?: string;
    /** Whether the playlist at an address was made up from a DASH manifest. */
    made?: (url: string) => boolean;
  },
): typeof fetch {
  const speculative = new Set<string>();
  /**
   * Refuses a request or redirect target on a blocked host (R8) or, when asked, on a local address. A list may name
   * anything: a file of this computer only from a list that is one itself, and nothing unencrypted from an https one.
   */
  const check = (target: string): void => {
    if (isBlockedUrl(target)) throw fail('blocked', 'the media is on a blocked host');
    const file = opts.main.startsWith('file:///') && target.startsWith('file:///');
    if (!(file || /^(https?|blob|data):/i.test(target)) || (opts.refuseLocal && isLocalUrl(target))) throw fail('blocked', ENGINE_MSG.localAddress);
    if (opts.refuseLocal && /^http:/i.test(target) && /^https:/i.test(opts.main)) throw fail('unsupported', 'an unencrypted part of an encrypted list');
  };
  /** The bytes of an EXT-X-MAP, as text to compare. */
  const setupOf = async ({ url, range }: HlsCut['setups'][number]): Promise<string> => {
    const [length, from] = (range ?? '').split('@').map(Number);
    const res = await fetchFn(url, range ? { headers: { range: `bytes=${from}-${from! + length! - 1}` } } : {});
    const bytes = await new Response(res.body && atMost(res.body, MAX_SETUP_BYTES, () => fail('too-large', 'a setup larger than any'))).arrayBuffer();
    // One character for each byte: enough to compare, in no more room.
    return new TextDecoder('latin1').decode(bytes);
  };
  /** Cuts a playlist whose setup changes down to the part that holds the section (hls-parts.ts). */
  const oneSetup = async (url: string, read: PlaylistRead, section: NonNullable<typeof opts.section>): Promise<string> => {
    let { start, end } = section;
    if (section.anchor) {
      const p = parseHls(read.text, read.base);
      const { sequence, time } = section.anchor;
      // Not in this list: the run stops on that once it looks for the anchor.
      if (sequence < p.firstSequence || sequence > p.endSequence) return read.text;
      const shift = segmentStart(p, sequence)! - time;
      start += shift;
      end += shift;
    }
    // A separate sound track changes over a little before or after the picture does.
    const sound = [...state.playlists.values()].some((p) => parseHls(p.text, p.base).parts.includes(url));
    const cut = cutToParts(read.text, read.base, start, end, sound ? EXACT_LEAD : LIVE_SLACK);
    if (!cut) return read.text;
    // The same setup under another name, as some packagers write after every break, joins without harm.
    const setups = [...new Map(cut.setups.map((s) => [s.url + ' ' + s.range, s])).values()];
    if (setups.length > MAX_SETUPS || (setups.length > 1 && new Set(await Promise.all(setups.map(setupOf))).size > 1)) {
      throw fail('unsupported', ENGINE_MSG.mixedParts);
    }
    read.skipped = cut.skipped;
    return cut.text;
  };
  const fetchFn: typeof fetch = async (input, init) => {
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
    // In HLS, whatever no playlist read so far lists as a segment may itself be a playlist, whatever its name
    // and type say. It must be read whole, and its key tags seen, before Mediabunny acts on it.
    const unlisted = opts.section && !state.segments.has(absoluteUrl(url));
    if (!unlisted) init = capRange(url, init, opts.block);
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
      if (e instanceof ClipError) throw fail(e.code, e.message); // a manifest dash.ts cannot use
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
      !unlisted &&
      !isPlaylist(url, res) &&
      state.segments.get(absoluteUrl(url)) !== true;
    // R1: the whole file only when the user said yes, whatever its size. A file no bigger than one read is
    // no exception: the server still ignored the range, so a section copy cannot tell it from a large file
    // before the bytes arrive, and the user chose a section, not the file.
    if (wholeFile) {
      if (!opts.allowFullDownload) {
        // How long the file is can still be noted, to know it by later.
        if (opts.marks && opts.grow && length > 0 && !res.headers.has('content-encoding')) opts.marks.size ??= length;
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

    // Counted as it arrives, so a playlist over the limit is refused before all of it is read.
    const stalled = () => fail('network', 'the media server stopped sending data');
    const overMessage = wholeFile && opts.allowFullDownload ? ENGINE_MSG.wholeFileTooLarge : 'fetched more than the limit';
    /** An answer broke off: the error to pass on. Mediabunny reads on from there, however little came. */
    const broken = (error: unknown, got: number): unknown => {
      if (init?.signal?.aborted) return error;
      state.fetchFailed = true;
      const before = state.drops.get(url) ?? { count: 0, got: 0 };
      // A whole file starts over each time, so only what it holds beyond the last try is new.
      const count = got - (wholeFile ? before.got : 0) < DROP_BYTES ? before.count + 1 : 0;
      state.drops.set(url, { count, got });
      return count < MAX_DROPS ? error : fail('network', 'the connection keeps breaking off');
    };
    let seen: ((chunk?: Uint8Array) => boolean) | undefined;
    const changed = () => fail('unsupported', ENGINE_MSG.changed);
    if (opts.marks && res.ok && (!opts.file || url === opts.file)) {
      const { marks } = opts;
      const part = res.status === 206;
      const range = res.headers.get('content-range');
      // The page may not see how long the file is. A packed answer's length is not the file's.
      const size = part ? Number(range?.split('/')[1]) : res.headers.has('content-encoding') ? NaN : length;
      if (size > 0) {
        if (marks.size === undefined) {
          if (opts.grow) marks.size = size;
        } else if (marks.size !== size) {
          cancel();
          throw changed();
        } else if (!opts.grow) marks.met = true;
      }
      const at = part ? Number(/\d+/.exec(range ?? headers.get('range') ?? '')?.[0]) : 0;
      if (at >= 0) seen = compareBytes(marks, at, !!opts.grow);
    }
    let body = res.body && countBytes(res.body, state, stalled, () => fail('too-large', overMessage), broken, (chunk) => {
      if (seen?.(chunk)) throw changed();
    });
    let listing = isPlaylist(url, res);
    if (unlisted && !listing && body) [listing, body] = await peekPlaylist(body);
    if (listing && res.ok) {
      // A list made here from a manifest was limited as it was written (dash.ts).
      const made = !!opts.made?.(url);
      const over = (): ClipError => fail('too-large', 'a playlist larger than any');
      const text = await new Response(body && !made ? atMost(body, MAX_LIST_BYTES, over) : body).text();
      if (hasProtectedKey(text)) throw fail('drm', 'encrypted HLS');
      // Mediabunny resolves the playlist's URIs against the URL after redirects.
      const base = res.redirected && res.url ? res.url : url;
      // Each line may be an address that is written out with the list's own in front, all but its query.
      if (!made && text.length + base.split(/[?#]/)[0]!.length * (text.match(/[\r\n]/g)?.length ?? 0) > MAX_LIST_TEXT) throw over();
      const next = noteSegments(text, base, state.segments, opts.section?.anchor ? undefined : opts.section?.end);
      if (next) speculative.add(next);
      const key = absoluteUrl(url);
      const read: PlaylistRead = { text, base };
      if (!state.playlists.has(key)) state.playlists.set(key, read);
      return rebuild(res, opts.section ? await oneSetup(key, read, opts.section) : text);
    }
    // Content-Range is not a CORS-safelisted header. When the page may not read it, Mediabunny
    // would take a capped answer's Content-Length for the size of the whole file and stop there.
    // Without a length the size stays unknown and Mediabunny keeps reading until the server says 416.
    const hideLength = capped && res.status === 206 && !/\/\d+/.test(res.headers.get('content-range') ?? '');
    return rebuild(res, body, hideLength);
  };
  return fetchFn;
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
export function readOnDemand(source: UrlSource, block?: number): boolean {
  const options = (source as unknown as OrchestratedSource)._orchestrator?.options;
  if (!options || typeof options.prefetchProfile !== 'function') return false;
  options.prefetchProfile = (start: number, end: number) => onDemandRange(start, end, block);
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

/** Whether `body` starts as a playlist does, and the same body to read from its start. */
async function peekPlaylist(body: ReadableStream<Uint8Array>): Promise<[boolean, ReadableStream<Uint8Array>]> {
  const [head, rest] = body.tee();
  const reader = head.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (text.length < 64) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  void reader.cancel().catch(() => {});
  return [text.trimStart().startsWith('#EXTM3U'), rest];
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
  broken: (error: unknown, got: number) => unknown,
  seen: (chunk?: Uint8Array) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let got = 0;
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
        seen(chunk.value);
        if (chunk.done) return controller.close();
        const value = chunk.value;
        got += value.byteLength;
        state.bytes += value.byteLength;
        state.onBytes?.();
        if (state.bytes > state.limit) {
          void reader.cancel().catch(() => {});
          return controller.error(tooLarge());
        }
        controller.enqueue(value);
      } catch (e) {
        controller.error(broken(e, got));
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** `body`, given up on once more than `max` bytes of it came. */
function atMost(body: ReadableStream<Uint8Array>, max: number, over: () => Error): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let left = max;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      if ((left -= value.byteLength) >= 0) return controller.enqueue(value);
      void reader.cancel().catch(() => {});
      controller.error(over());
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** A new Response with a replaced body that keeps the fields Mediabunny reads (url, redirected, type). */
function rebuild(res: Response, body: BodyInit | null, hideLength = false): Response {
  const headers = new Headers(res.headers);
  // A decoded playlist can be longer than its compressed 206 response.
  // CORS can hide Content-Encoding, so the reader would truncate the last variant.
  if (typeof body === 'string') {
    body = new TextEncoder().encode(body);
    headers.delete('content-range');
    headers.delete('content-encoding');
    headers.set('content-length', String(body.byteLength));
  }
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
