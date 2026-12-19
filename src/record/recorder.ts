/**
 * Real-time recording fallback: play the range once and record the element's
 * own output with captureStream() + MediaRecorder.
 *
 * Audio: measured in Chromium 151 (tests/record/verify-recorder.mjs), the
 * captured audio track is taken before the element's volume and mute, so a
 * muted or volume-0 video still records audio at full level. We therefore
 * never touch volume or muted: the user hears exactly what they chose, and the
 * file keeps its sound.
 */
import { ClipError, clamp } from '../shared/contracts';
import type { ClipRange, EngineRunOptions, Recorder, RecordResult } from '../shared/contracts';
import { t } from '../shared/i18n';

/**
 * Direct media, best first. MP4 is first because the verify script showed Chromium 151 writes
 * a fragmented MP4 (H.264 + AAC, starts on a keyframe, correct duration) that
 * ffprobe/ffmpeg read without errors; WebM has no duration or seek index.
 */
export const MIME_PREFERENCE: readonly string[] = [
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

const SEEK_TIMEOUT_MS = 10_000;
const STALL_LIMIT_MS = 10_000;
const PROGRESS_INTERVAL_MS = 100;
// MediaRecorder offers no flush acknowledgement. On 4K DASH, immediate
// stop() lost about half a second of queued video while audio finished.
const ENCODER_DRAIN_MS = 850;
const TIMESLICE_MS = 1000;

interface RecorderOptions {
  /** Override the mime preference (the verify script forces each one). */
  mimeTypes?: readonly string[];
}

export function pickMime(isSupported: (mime: string) => boolean, prefs: readonly string[] = MIME_PREFERENCE): string | null {
  for (const m of prefs) if (isSupported(m)) return m;
  return null;
}

/**
 * Bitrates for MediaRecorder. Chrome's default is a flat 2.5 Mbit/s at every size,
 * too much for 360p and too little for 1080p. 0.08 bits per pixel per frame suits
 * re-encoding a web video. The bitrate is set once from the starting rendition and
 * cannot change mid-recording, so the floor is Chrome's own 2.5 Mbit/s: an adaptive
 * player that starts small and switches up is never encoded worse than the default.
 */
export function pickBitrate(
  width: number,
  height: number,
  fps?: number,
): { videoBitsPerSecond: number; audioBitsPerSecond: number } {
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const h = Number.isFinite(height) && height > 0 ? height : 0;
  const rate = fps !== undefined && Number.isFinite(fps) ? clamp(fps, 24, 60) : 30;
  return {
    videoBitsPerSecond: clamp(Math.round(w * h * rate * 0.08), 2_500_000, 8_000_000),
    audioBitsPerSecond: 128_000,
  };
}

export function progressFraction(time: number, range: ClipRange): number {
  const length = range.end - range.start;
  return length > 0 ? clamp((time - range.start) / length, 0, 1) : 1;
}

type CapturableVideo = HTMLVideoElement & { captureStream?: () => MediaStream };

/** What recording changes and puts back. Volume and mute are not in it: recording never sets them, so a change the user makes meanwhile stays. */
interface PlayerState {
  time: number;
  paused: boolean;
  rate: number;
  loop: boolean;
  src: string;
}

export function createRecorder(options: RecorderOptions = {}): Recorder {
  return { record: (video, range, opts) => record(video, range, opts ?? {}, options.mimeTypes ?? MIME_PREFERENCE) };
}

/** Map a captureStream / MediaRecorder exception to a ClipError. */
function mapStreamError(video: HTMLVideoElement, err: unknown): ClipError {
  if (err instanceof ClipError) return err;
  const e = err as { name?: string; message?: string } | null;
  if (video.mediaKeys || /\b(EME|encrypt\w*|protected|DRM)\b/i.test(e?.message ?? '')) return new ClipError('drm');
  if (e?.name === 'SecurityError') return new ClipError('cors', t('recordCors'));
  return new ClipError('unknown', t('recordFailed'));
}

async function record(
  video: CapturableVideo,
  range: ClipRange,
  { onProgress, signal }: EngineRunOptions,
  prefs: readonly string[],
): Promise<RecordResult> {
  const Rec = globalThis.MediaRecorder;
  if (typeof video.captureStream !== 'function' || typeof Rec !== 'function') {
    throw new ClipError('unsupported', t('recordUnsupported'));
  }
  // Adaptive blob players can change resolution mid-take. Chromium can
  // then write H.264 frames the initial MP4 decoder config cannot decode.
  const adaptive = video.currentSrc.startsWith('blob:') && prefs === MIME_PREFERENCE;
  const mime = pickMime((m) => Rec.isTypeSupported(m), adaptive ? prefs.slice(1) : prefs);
  if (!mime) throw new ClipError('unsupported', t('recordUnsupported'));
  if (signal?.aborted) throw new ClipError('cancelled', t('recordCancelled'));

  const doc = video.ownerDocument;
  const saved: PlayerState = {
    time: video.currentTime,
    paused: video.paused,
    rate: video.playbackRate,
    loop: video.loop,
    src: video.currentSrc,
  };
  const off: (() => void)[] = [];
  const listen = (target: EventTarget, type: string, fn: (e: Event) => void): void => {
    target.addEventListener(type, fn);
    off.push(() => target.removeEventListener(type, fn));
  };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, fn: () => void): ReturnType<typeof setTimeout> => {
    const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
    return id;
  };

  // Every interruption rejects this one promise; each await below races it.
  let fail: (e: ClipError) => void = () => {};
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  failed.catch(() => {});
  const interrupted = (key: string) => () => fail(new ClipError('interrupted', t(key)));

  let stream: MediaStream | null = null;
  let rec: MediaRecorder | null = null;
  let frameId: number | null = null;

  try {
    if (signal) listen(signal, 'abort', () => fail(new ClipError('cancelled', t('recordCancelled'))));
    listen(doc, 'visibilitychange', () => { if (doc.hidden) interrupted('recordTabHidden')(); });
    listen(video, 'emptied', interrupted('recordSourceChanged'));
    listen(video, 'loadstart', interrupted('recordSourceChanged'));
    if (doc.hidden) throw new ClipError('interrupted', t('recordTabHidden'));

    video.loop = false;
    video.playbackRate = 1;
    video.pause();
    await Promise.race([seek(video, range.start, later, listen), failed]);

    // From here on, any seek is the user's.
    listen(video, 'seeking', interrupted('recordUserSeeked'));

    try {
      stream = video.captureStream();
    } catch (err) {
      throw mapStreamError(video, err);
    }
    if (stream.getTracks().length === 0) throw new ClipError('cors', t('recordCors'));
    try {
      const fps = stream.getVideoTracks()[0]?.getSettings().frameRate;
      rec = new Rec(stream, { mimeType: mime, ...pickBitrate(video.videoWidth, video.videoHeight, fps) });
    } catch (err) {
      throw mapStreamError(video, err);
    }
    const recorder = rec;
    const chunks: Blob[] = [];
    listen(recorder, 'dataavailable', (e) => { const d = (e as BlobEvent).data; if (d.size) chunks.push(d); });
    listen(recorder, 'error', (e) => fail(mapStreamError(video, (e as ErrorEvent).error)));

    // Buffering or a user pause must not record frozen time.
    const hold = (): void => { if (recorder.state === 'recording') recorder.pause(); };
    let stall: ReturnType<typeof setTimeout> | null = null;
    const clearStall = (): void => { if (stall !== null) { clearTimeout(stall); timers.delete(stall); stall = null; } };
    const armStall = (): void => { stall ??= later(STALL_LIMIT_MS, interrupted('recordStalled')); };
    // MSE players (the main recording case) never fire 'stalled': a player that stops
    // appending only fires 'waiting', so waiting too long is a stall as well.
    let waiting = false;
    let finishing = false;
    listen(video, 'waiting', () => { waiting = true; hold(); armStall(); });
    listen(video, 'pause', hold);
    listen(video, 'stalled', armStall);
    // New data ends a network stall. While playback waits it only restarts the deadline: no second
    // 'waiting' follows, so a player that buffers a little and then stops appending must still time out.
    listen(video, 'progress', () => { clearStall(); if (waiting) armStall(); });
    listen(video, 'playing', () => {
      waiting = false;
      clearStall();
      if (!finishing && recorder.state === 'paused') recorder.resume();
    });

    let lastReport = 0;
    const report = (time: number): void => {
      const now = Date.now();
      if (onProgress && now - lastReport >= PROGRESS_INTERVAL_MS) {
        lastReport = now;
        onProgress(progressFraction(time, range));
      }
    };
    // The player can downshift just before the cut. A lower final rendition
    // does not mean earlier 4K frames have finished encoding.
    const highResolution = () => video.videoWidth * video.videoHeight > 1920 * 1080;
    let lastLargeFrame = adaptive && highResolution() ? performance.now() : -Infinity;
    const reachedEnd = new Promise<number>((resolve) => {
      listen(video, 'ended', () => resolve(video.currentTime));
      const check = (): boolean => {
        if (adaptive && highResolution()) lastLargeFrame = performance.now();
        const time = video.currentTime;
        if (time >= range.end) { resolve(time); return true; }
        report(time);
        return false;
      };
      if (typeof video.requestVideoFrameCallback === 'function') {
        const tick = (): void => { if (!check()) frameId = video.requestVideoFrameCallback(tick); };
        frameId = video.requestVideoFrameCallback(tick);
      } else {
        listen(video, 'timeupdate', () => { check(); });
      }
    });

    try {
      recorder.start(TIMESLICE_MS);
    } catch (err) {
      throw mapStreamError(video, err);
    }
    try {
      await Promise.race([video.play(), failed]);
    } catch (err) {
      if (err instanceof ClipError) throw err;
      throw new ClipError('interrupted', t((err as { name?: string })?.name === 'NotAllowedError' ? 'recordNeedsPlay' : 'recordFailed'));
    }
    const endTime = await Promise.race([reachedEnd, failed]);
    const stopped = new Promise<void>((resolve) => recorder.addEventListener('stop', () => resolve(), { once: true }));
    const drainMs = ENCODER_DRAIN_MS - (performance.now() - lastLargeFrame);
    if (drainMs > 0) {
      // Stop playback at the selection boundary, then let pending frames
      // finish encoding. Cancel, tab hiding and source changes still win.
      finishing = true;
      video.pause();
      await Promise.race([new Promise<void>((resolve) => later(drainMs, resolve)), failed]);
    }
    recorder.stop();
    if (!finishing) video.pause();
    await Promise.race([stopped, failed]);
    // Chrome 120 can stop normally without emitting data on a muted MSE player.
    if (!chunks.length) throw new ClipError('interrupted', t(video.muted || video.volume === 0 ? 'recordEmptyMuted' : 'recordEmpty'));
    onProgress?.(1);
    return {
      blob: new Blob(chunks, { type: recorder.mimeType || mime }),
      mime: recorder.mimeType || mime,
      duration: clamp(endTime - range.start, 0, range.end - range.start),
    };
  } finally {
    for (const f of off) f();
    for (const id of timers) clearTimeout(id);
    if (frameId !== null && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(frameId);
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch { /* already stopping */ }
    }
    stream?.getTracks().forEach((track) => track.stop());
    restore(video, saved);
  }
}

/**
 * The listener goes through the recording's `listen`, so the cleanup removes it on every way out,
 * a cancel while this seek is pending included. A later 'seeked' only calls a settled resolve.
 */
function seek(
  video: HTMLVideoElement,
  time: number,
  later: (ms: number, fn: () => void) => ReturnType<typeof setTimeout>,
  listen: (target: EventTarget, type: string, fn: () => void) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = later(SEEK_TIMEOUT_MS, () => reject(new ClipError('interrupted', t('recordSeekFailed'))));
    listen(video, 'seeked', () => { clearTimeout(timer); resolve(); });
    video.currentTime = time;
  });
}

function restore(video: HTMLVideoElement, s: PlayerState): void {
  video.loop = s.loop;
  video.playbackRate = s.rate;
  // A new source (the next episode, an ad) has its own timeline and play state; leave both to the page.
  if (video.currentSrc !== s.src) return;
  video.currentTime = s.time;
  if (s.paused) video.pause();
  else video.play().catch(() => {});
}
