import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipError } from '../../src/shared/contracts';

vi.mock('../../src/shared/i18n', () => ({ t: (key: string) => key }));

const { createRecorder, pickBitrate, pickMime, progressFraction, MIME_PREFERENCE } = await import('../../src/record/recorder');

class FakeTrack {
  stopped = false;
  frameRate: number | undefined = undefined;
  constructor(readonly kind: string) {}
  stop(): void { this.stopped = true; }
  getSettings(): { frameRate?: number } { return this.frameRate === undefined ? {} : { frameRate: this.frameRate }; }
}

class FakeStream {
  constructor(readonly tracks: FakeTrack[]) {}
  getTracks(): FakeTrack[] { return this.tracks; }
  getVideoTracks(): FakeTrack[] { return this.tracks.filter((t) => t.kind === 'video'); }
}

class FakeDoc extends EventTarget {
  hidden = false;
}

class FakeVideo extends EventTarget {
  ownerDocument = new FakeDoc();
  paused = true;
  playbackRate = 1.5;
  volume = 0.3;
  muted = true;
  loop = true;
  currentSrc = 'https://example.test/a.mp4';
  videoWidth = 1280;
  videoHeight = 720;
  mediaKeys: unknown = null;
  playCalls = 0;
  playResult: () => Promise<void> = () => Promise.resolve();
  stream = new FakeStream([new FakeTrack('video'), new FakeTrack('audio')]);
  captureStream: (() => FakeStream) | undefined = () => this.stream;
  autoSeeked = true;
  private time = 7;
  get currentTime(): number { return this.time; }
  set currentTime(v: number) {
    this.time = v;
    this.dispatchEvent(new Event('seeking'));
    if (this.autoSeeked) queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
  }
  /** Advance playback without a seek. */
  playTo(v: number): void {
    this.time = v;
    this.dispatchEvent(new Event('timeupdate'));
  }
  play(): Promise<void> {
    this.playCalls++;
    const p = this.playResult();
    p.then(() => { this.paused = false; this.dispatchEvent(new Event('playing')); }, () => {});
    return p;
  }
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
}

class FakeMediaRecorder extends EventTarget {
  static supported = new Set<string>(MIME_PREFERENCE);
  static last: FakeMediaRecorder | null = null;
  static isTypeSupported(m: string): boolean { return FakeMediaRecorder.supported.has(m); }
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  readonly mimeType: string;
  constructor(readonly stream: FakeStream, readonly opts: { mimeType: string; videoBitsPerSecond?: number; audioBitsPerSecond?: number }) {
    super();
    this.mimeType = opts.mimeType;
    FakeMediaRecorder.last = this;
  }
  start(): void { this.state = 'recording'; }
  pause(): void { this.state = 'paused'; }
  resume(): void { this.state = 'recording'; }
  stop(): void {
    this.state = 'inactive';
    queueMicrotask(() => {
      const e = new Event('dataavailable') as Event & { data: Blob };
      e.data = new Blob(['abc']);
      this.dispatchEvent(e);
      this.dispatchEvent(new Event('stop'));
    });
  }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const range = { start: 20, end: 25 };

function expectRestored(v: FakeVideo): void {
  expect(v.currentTime).toBe(7);
  expect(v.playbackRate).toBe(1.5);
  expect(v.volume).toBe(0.3);
  expect(v.muted).toBe(true);
  expect(v.loop).toBe(true);
  expect(v.stream.tracks.every((t) => t.stopped)).toBe(true);
}

async function expectCode(p: Promise<unknown>, code: string, message?: string): Promise<void> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ClipError);
  expect((err as ClipError).code).toBe(code);
  if (message) expect((err as ClipError).message).toBe(message);
}

/** Start a recording and wait until playback has begun. */
async function started(v: FakeVideo, opts: Parameters<ReturnType<typeof createRecorder>['record']>[2] = {}) {
  const p = createRecorder().record(v as unknown as HTMLVideoElement, range, opts);
  p.catch(() => {});
  await tick();
  return { p };
}

beforeEach(() => {
  FakeMediaRecorder.last = null;
  FakeMediaRecorder.supported = new Set(MIME_PREFERENCE);
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('pickMime', () => {
  it('takes the first supported type in preference order', () => {
    expect(pickMime(() => true)).toBe('video/mp4;codecs=avc1,mp4a.40.2');
    expect(pickMime((m) => m.startsWith('video/webm'))).toBe('video/webm;codecs=vp9,opus');
    expect(pickMime((m) => m === 'video/webm;codecs=vp8,opus' || m === 'video/webm')).toBe('video/webm;codecs=vp8,opus');
    expect(pickMime((m) => m === 'video/webm')).toBe('video/webm');
    expect(pickMime(() => false)).toBeNull();
  });
});

describe('progressFraction', () => {
  it('is (time - start) / length, clamped to 0..1', () => {
    expect(progressFraction(20, range)).toBe(0);
    expect(progressFraction(22.5, range)).toBe(0.5);
    expect(progressFraction(26, range)).toBe(1);
    expect(progressFraction(10, range)).toBe(0);
    expect(progressFraction(5, { start: 5, end: 5 })).toBe(1);
  });
});

describe('pickBitrate', () => {
  const video = (w: number, h: number, fps?: number) => pickBitrate(w, h, fps).videoBitsPerSecond;
  it('scales with pixels and frame rate at 0.08 bits per pixel per frame', () => {
    expect(video(1280, 720, 60)).toBe(4_423_680);
    expect(video(1920, 1080, 30)).toBe(4_976_640);
  });
  it("never goes under Chrome's default 2.5 Mbit/s (a switch-up keeps the start bitrate) or over 8 Mbit/s", () => {
    expect(video(640, 360, 30)).toBe(2_500_000);
    expect(video(1280, 720, 30)).toBe(2_500_000);
    expect(video(1920, 1080, 60)).toBe(8_000_000);
    expect(video(3840, 2160, 30)).toBe(8_000_000);
  });
  it('takes 30 fps when the frame rate is missing, and keeps it within 24..60', () => {
    expect(video(1280, 720)).toBe(video(1280, 720, 30));
    expect(video(1280, 720, Number.NaN)).toBe(video(1280, 720, 30));
    expect(video(1280, 720, 10)).toBe(video(1280, 720, 24));
    expect(video(1280, 720, 144)).toBe(video(1280, 720, 60));
  });
  it('falls back to the floor when the size is unknown, and sets audio to 128 kbit/s', () => {
    expect(pickBitrate(0, 0, 30)).toEqual({ videoBitsPerSecond: 2_500_000, audioBitsPerSecond: 128_000 });
    expect(pickBitrate(Number.NaN, 720).videoBitsPerSecond).toBe(2_500_000);
  });
});

describe('record', () => {
  it('records the range, reports throttled progress, and restores a paused player', async () => {
    let now = 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const v = new FakeVideo();
    const progress: number[] = [];
    v.stream.tracks[0]!.frameRate = 60;
    const { p } = await started(v, { onProgress: (f) => progress.push(f) });
    expect(FakeMediaRecorder.last?.state).toBe('recording');
    // Bitrate from the video's own size and the track's frame rate.
    expect(FakeMediaRecorder.last?.opts).toEqual({
      mimeType: 'video/mp4;codecs=avc1,mp4a.40.2',
      videoBitsPerSecond: 4_423_680,
      audioBitsPerSecond: 128_000,
    });
    expect(v.playbackRate).toBe(1);
    expect(v.loop).toBe(false);
    // Volume and mute are left alone: Chromium records pre-volume audio.
    expect(v.muted).toBe(true);
    expect(v.volume).toBe(0.3);
    v.playTo(21);
    v.playTo(21.5); // within 100 ms of the last report: dropped
    now += 150;
    v.playTo(22.5);
    v.playTo(25.04);
    const result = await p;
    expect(progress).toEqual([0.2, 0.5, 1]);
    expect(result.mime).toBe('video/mp4;codecs=avc1,mp4a.40.2');
    expect(result.blob.size).toBe(3);
    expect(result.duration).toBe(5);
    expectRestored(v);
    expect(v.paused).toBe(true);
    vi.restoreAllMocks();
  });

  it.each([true, false])('rejects an empty recording and restores playback (muted %s)', async (muted) => {
    const v = new FakeVideo();
    v.muted = muted;
    const { p } = await started(v);
    const recorder = FakeMediaRecorder.last!;
    recorder.stop = () => {
      recorder.state = 'inactive';
      recorder.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob([]) }));
      recorder.dispatchEvent(new Event('stop'));
    };
    v.playTo(25);
    await expect(p).rejects.toMatchObject({ code: 'interrupted' });
    expect(v.muted).toBe(muted);
    expect(v.stream.tracks.every((track) => track.stopped)).toBe(true);
  });

  it('resumes playback when the player was playing, and uses requestVideoFrameCallback when present', async () => {
    const v = new FakeVideo();
    v.paused = false;
    const callbacks: (() => void)[] = [];
    const cancel = vi.fn();
    Object.assign(v, {
      requestVideoFrameCallback: (cb: () => void) => callbacks.push(cb),
      cancelVideoFrameCallback: cancel,
    });
    const { p } = await started(v);
    v.playTo(23); // timeupdate is ignored on this path
    expect(callbacks).toHaveLength(1);
    callbacks.shift()!();
    expect(callbacks).toHaveLength(1);
    v.playTo(25.01);
    callbacks.shift()!();
    const result = await p;
    expect(result.duration).toBe(5);
    expect(cancel).toHaveBeenCalled();
    expectRestored(v);
    expect(v.playCalls).toBe(2); // record + restore
  });

  it("stops on 'ended' before range.end", async () => {
    const v = new FakeVideo();
    const { p } = await started(v);
    v.playTo(24);
    v.dispatchEvent(new Event('ended'));
    expect((await p).duration).toBe(4);
  });

  it('pauses the recorder while buffering and resumes on playing', async () => {
    const v = new FakeVideo();
    const { p } = await started(v);
    v.dispatchEvent(new Event('waiting'));
    expect(FakeMediaRecorder.last?.state).toBe('paused');
    v.dispatchEvent(new Event('playing'));
    expect(FakeMediaRecorder.last?.state).toBe('recording');
    v.playTo(25);
    await p;
  });

  it('a mute or volume change made during the recording is kept afterwards', async () => {
    const v = new FakeVideo();
    const { p } = await started(v);
    v.muted = false;
    v.volume = 1;
    v.playTo(25);
    await p;
    expect(v.muted).toBe(false);
    expect(v.volume).toBe(1);
    expect(v.playbackRate).toBe(1.5);
  });

  it('uses WebM on blob players that may switch resolution during capture', async () => {
    const v = new FakeVideo();
    v.currentSrc = 'blob:https://example.test/stream';
    const { p } = await started(v);
    v.playTo(25);
    expect((await p).mime).toBe('video/webm;codecs=vp9,opus');
    expectRestored(v);
  });

  it('picks the next mime when MP4 is not supported', async () => {
    FakeMediaRecorder.supported = new Set(['video/webm;codecs=vp8,opus', 'video/webm']);
    const v = new FakeVideo();
    const { p } = await started(v);
    v.playTo(25);
    expect((await p).mime).toBe('video/webm;codecs=vp8,opus');
  });
});

describe('interruptions', () => {
  const cases: [string, (v: FakeVideo) => void, string][] = [
    ['tab hidden', (v) => { v.ownerDocument.hidden = true; v.ownerDocument.dispatchEvent(new Event('visibilitychange')); }, 'recordTabHidden'],
    ['emptied', (v) => v.dispatchEvent(new Event('emptied')), 'recordSourceChanged'],
    ['user seek', (v) => { v.currentTime = 50; }, 'recordUserSeeked'],
  ];
  for (const [name, act, key] of cases) {
    it(`${name} -> interrupted, player restored`, async () => {
      const v = new FakeVideo();
      const { p } = await started(v);
      act(v);
      await expectCode(p, 'interrupted', key);
      if (name !== 'user seek') expect(v.currentTime).toBe(7);
      expectRestored(v);
      expect(FakeMediaRecorder.last?.state).toBe('inactive');
    });
  }

  it('a new src skips the time restore', async () => {
    const v = new FakeVideo();
    const { p } = await started(v);
    v.currentSrc = 'https://example.test/b.mp4';
    v.playTo(3);
    v.dispatchEvent(new Event('emptied'));
    await expectCode(p, 'interrupted', 'recordSourceChanged');
    expect(v.currentTime).toBe(3);
  });

  it('a new src is left alone: no play() or pause() on the next video or an ad (#15)', async () => {
    const v = new FakeVideo();
    v.paused = false;
    const { p } = await started(v);
    const calls = v.playCalls;
    v.currentSrc = 'https://example.test/ad.mp4';
    v.paused = true; // a new load pauses without a 'pause' event
    v.dispatchEvent(new Event('loadstart'));
    await expectCode(p, 'interrupted', 'recordSourceChanged');
    expect(v.playCalls).toBe(calls);
    expect(v.paused).toBe(true);
  });

  it("'waiting' for 10 s -> interrupted: MSE players never fire 'stalled' (#19)", async () => {
    vi.useFakeTimers();
    const v = new FakeVideo();
    const p = createRecorder().record(v as unknown as HTMLVideoElement, range);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    v.dispatchEvent(new Event('waiting'));
    await vi.advanceTimersByTimeAsync(9000);
    v.dispatchEvent(new Event('playing')); // it recovered in time
    v.dispatchEvent(new Event('waiting'));
    await vi.advanceTimersByTimeAsync(9999);
    v.playTo(21);
    await vi.advanceTimersByTimeAsync(1);
    await expectCode(p, 'interrupted', 'recordStalled');
    expectRestored(v);
  });

  it("'waiting': data arriving restarts the deadline, and data that stops still times out", async () => {
    vi.useFakeTimers();
    const v = new FakeVideo();
    const p = createRecorder().record(v as unknown as HTMLVideoElement, range);
    let err: unknown = null;
    p.catch((e: unknown) => { err = e; });
    await vi.advanceTimersByTimeAsync(0);
    v.dispatchEvent(new Event('waiting'));
    // A slow connection: 20 s of buffering, with data every 5 s, is not a stall.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      v.dispatchEvent(new Event('progress'));
    }
    expect(err).toBeNull();
    expect(FakeMediaRecorder.last?.state).toBe('paused');
    // Then the player stops appending: no second 'waiting' and no 'stalled' come.
    await vi.advanceTimersByTimeAsync(9999);
    expect(err).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(err).toBeInstanceOf(ClipError);
    await expectCode(p, 'interrupted', 'recordStalled');
    expectRestored(v);
  });

  it('a cancel while the first seek is pending leaves no seeked listener on the player', async () => {
    const v = new FakeVideo();
    v.autoSeeked = false;
    const seeked = new Set<unknown>();
    const add = v.addEventListener.bind(v);
    const remove = v.removeEventListener.bind(v);
    v.addEventListener = ((type: string, fn: EventListener, o?: AddEventListenerOptions) => {
      if (type === 'seeked') seeked.add(fn);
      add(type, fn, o);
    }) as typeof v.addEventListener;
    v.removeEventListener = ((type: string, fn: EventListener, o?: EventListenerOptions) => {
      if (type === 'seeked') seeked.delete(fn);
      remove(type, fn, o);
    }) as typeof v.removeEventListener;
    const ac = new AbortController();
    const p = createRecorder().record(v as unknown as HTMLVideoElement, range, { signal: ac.signal });
    p.catch(() => {});
    await tick();
    expect(seeked.size).toBe(1);
    ac.abort();
    await expectCode(p, 'cancelled');
    expect(seeked.size).toBe(0);
  });

  it('a hidden tab before starting is interrupted without touching the player', async () => {
    const v = new FakeVideo();
    v.ownerDocument.hidden = true;
    await expectCode(createRecorder().record(v as unknown as HTMLVideoElement, range), 'interrupted', 'recordTabHidden');
    expect(FakeMediaRecorder.last).toBeNull();
    expect(v.currentTime).toBe(7);
  });

  it("'stalled' for 10 s -> interrupted; progress in time clears it", async () => {
    vi.useFakeTimers();
    const v = new FakeVideo();
    const p = createRecorder().record(v as unknown as HTMLVideoElement, range);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    v.dispatchEvent(new Event('stalled'));
    await vi.advanceTimersByTimeAsync(9000);
    v.dispatchEvent(new Event('progress'));
    v.dispatchEvent(new Event('stalled'));
    await vi.advanceTimersByTimeAsync(9999);
    v.playTo(21);
    await vi.advanceTimersByTimeAsync(1);
    await expectCode(p, 'interrupted', 'recordStalled');
    expectRestored(v);
  });

  it('play() rejected by autoplay policy -> interrupted, must be playing', async () => {
    const v = new FakeVideo();
    v.playResult = () => Promise.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    await expectCode(createRecorder().record(v as unknown as HTMLVideoElement, range), 'interrupted', 'recordNeedsPlay');
    expectRestored(v);
  });

  it('holds playback while queued 4K frames finish without extending the selection', async () => {
    const v = new FakeVideo();
    v.currentSrc = 'blob:https://example.test/adaptive';
    const { p } = await started(v);
    // The player can change rendition after capture begins.
    v.videoWidth = 3840;
    v.videoHeight = 2160;
    vi.useFakeTimers();
    v.playTo(25);
    await vi.advanceTimersByTimeAsync(500);
    expect(v.paused).toBe(true);
    expect(v.currentTime).toBe(25);
    v.dispatchEvent(new Event('playing'));
    expect(FakeMediaRecorder.last?.state).toBe('paused');
    await vi.advanceTimersByTimeAsync(500);
    expect((await p).duration).toBe(5);
    expectRestored(v);
  });

  it('still drains queued frames when the player switches back from 4K just before the end', async () => {
    const v = new FakeVideo();
    v.currentSrc = 'blob:https://example.test/adaptive';
    const { p } = await started(v);
    v.videoWidth = 3840;
    v.videoHeight = 2160;
    vi.useFakeTimers();
    v.playTo(24.9);
    await vi.advanceTimersByTimeAsync(100);
    v.videoWidth = 1280;
    v.videoHeight = 720;
    v.playTo(25);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeMediaRecorder.last?.state).toBe('paused');
    await vi.advanceTimersByTimeAsync(800);
    expect((await p).duration).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
    expectRestored(v);
  });

  it('does not delay completion for an earlier 4K rendition that has already drained', async () => {
    const v = new FakeVideo();
    v.currentSrc = 'blob:https://example.test/adaptive';
    const { p } = await started(v);
    vi.useFakeTimers();
    v.videoWidth = 3840;
    v.videoHeight = 2160;
    v.playTo(23);
    v.videoWidth = 1280;
    v.videoHeight = 720;
    await vi.advanceTimersByTimeAsync(2000);
    v.playTo(25);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeMediaRecorder.last?.state).toBe('inactive');
    expect((await p).duration).toBe(5);
    expectRestored(v);
  });

  it('cancels a pending 4K finish without saving or leaking a timer', async () => {
    const v = new FakeVideo();
    v.currentSrc = 'blob:https://example.test/adaptive';
    v.videoWidth = 3840;
    v.videoHeight = 2160;
    const ac = new AbortController();
    const { p } = await started(v, { signal: ac.signal });
    vi.useFakeTimers();
    v.playTo(25);
    await vi.advanceTimersByTimeAsync(100);
    ac.abort();
    await vi.advanceTimersByTimeAsync(1);
    await expectCode(p, 'cancelled');
    expect(vi.getTimerCount()).toBe(0);
    expectRestored(v);
  });

  it('abort -> cancelled, player restored', async () => {
    const v = new FakeVideo();
    const ac = new AbortController();
    const { p } = await started(v, { signal: ac.signal });
    ac.abort();
    await expectCode(p, 'cancelled');
    expectRestored(v);
  });

  it('an already-aborted signal -> cancelled before anything changes', async () => {
    const v = new FakeVideo();
    const ac = new AbortController();
    ac.abort();
    await expectCode(createRecorder().record(v as unknown as HTMLVideoElement, range, { signal: ac.signal }), 'cancelled');
    expect(v.playbackRate).toBe(1.5);
  });

  it('a seek that never completes times out', async () => {
    vi.useFakeTimers();
    const v = new FakeVideo();
    v.autoSeeked = false;
    const p = createRecorder().record(v as unknown as HTMLVideoElement, range);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await expectCode(p, 'interrupted', 'recordSeekFailed');
    expect(v.currentTime).toBe(7);
  });
});

describe('stream errors', () => {
  it('no captureStream -> unsupported', async () => {
    const v = new FakeVideo();
    v.captureStream = undefined;
    await expectCode(createRecorder().record(v as unknown as HTMLVideoElement, range), 'unsupported');
  });

  it('no MediaRecorder -> unsupported', async () => {
    vi.stubGlobal('MediaRecorder', undefined);
    await expectCode(createRecorder().record(new FakeVideo() as unknown as HTMLVideoElement, range), 'unsupported');
  });

  it('no supported mime -> unsupported', async () => {
    FakeMediaRecorder.supported = new Set();
    await expectCode(createRecorder().record(new FakeVideo() as unknown as HTMLVideoElement, range), 'unsupported');
  });

  it('SecurityError (cross-origin without CORS) -> cors, player restored', async () => {
    const v = new FakeVideo();
    v.captureStream = () => { throw Object.assign(new Error('Cannot capture from element with cross-origin data'), { name: 'SecurityError' }); };
    await expectCode(createRecorder().record(v as unknown as HTMLVideoElement, range), 'cors', 'recordCors');
    expect(v.currentTime).toBe(7);
    expect(v.playbackRate).toBe(1.5);
  });

  it('a stream with no tracks -> cors', async () => {
    const v = new FakeVideo();
    v.stream = new FakeStream([]);
    await expectCode(createRecorder().record(v as unknown as HTMLVideoElement, range), 'cors');
  });

  it('protected media -> drm', async () => {
    const v = new FakeVideo();
    v.captureStream = () => { throw Object.assign(new Error('Stream capture not supported with EME'), { name: 'NotSupportedError' }); };
    await expectCode(createRecorder().record(v as unknown as HTMLVideoElement, range), 'drm');
    const w = new FakeVideo();
    w.mediaKeys = {};
    w.captureStream = () => { throw new Error('x'); };
    await expectCode(createRecorder().record(w as unknown as HTMLVideoElement, range), 'drm');
  });

  it('a MediaRecorder error event -> unknown', async () => {
    const v = new FakeVideo();
    const { p } = await started(v);
    const e = new Event('error') as Event & { error: Error };
    e.error = new Error('encoder died');
    FakeMediaRecorder.last!.dispatchEvent(e);
    await expectCode(p, 'unknown', 'recordFailed');
    expectRestored(v);
  });
});
