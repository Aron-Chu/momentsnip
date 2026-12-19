// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClipError,
  ENGINE_MSG,
  type BarCallbacks,
  type BarModel,
  type ClipErrorCode,
  type EngineRequest,
  type EngineRunOptions,
  type MomentsnipEngine,
  type Recorder,
} from '../../src/shared/contracts';
import type { ControllerDeps } from '../../src/content/deps';

vi.mock('../../src/shared/i18n', () => ({
  t: (key: string, subs?: string | string[]) => (subs === undefined ? key : `${key}:${([] as string[]).concat(subs).join(',')}`),
}));

interface FakeBar {
  model: BarModel;
  cb: BarCallbacks;
  el: HTMLElement;
  states: BarModel['state'][];
  destroyed: boolean;
  focused: number;
}
const bars: FakeBar[] = [];

vi.mock('../../src/ui/bar', () => ({
  createClipBar: (model: BarModel, cb: BarCallbacks) => {
    const bar: FakeBar = {
      model: { ...model },
      cb,
      el: document.createElement('momentsnip-bar'),
      states: [model.state],
      destroyed: false,
      focused: 0,
    };
    document.documentElement.appendChild(bar.el);
    bars.push(bar);
    return {
      el: bar.el,
      update(patch: Partial<BarModel>) {
        Object.assign(bar.model, patch);
        if (patch.state) bar.states.push(patch.state);
      },
      place() {},
      focus() {
        bar.focused++;
      },
      destroy() {
        bar.destroyed = true;
        bar.el.remove();
      },
    };
  },
}));

const { openController, currentController } = await import('../../src/content/controller');

class Ranges {
  constructor(private readonly list: [number, number][] = []) {}
  get length(): number {
    return this.list.length;
  }
  start(i: number): number {
    return this.list[i]![0];
  }
  end(i: number): number {
    return this.list[i]![1];
  }
}

class FakeVideo extends EventTarget {
  ownerDocument = document;
  isConnected = true;
  currentSrc = 'https://cdn.test/show.mp4';
  src = '';
  duration = 120;
  videoWidth = 640;
  videoHeight = 360;
  paused = true;
  volume = 0.4;
  muted = false;
  playbackRate = 1.25;
  readyState = 4;
  crossOrigin: string | null = null;
  mediaKeys: unknown = null;
  seekable = new Ranges([[0, 120]]);
  buffered = new Ranges([[0, 30]]);
  played = new Ranges();
  textTracks = [] as unknown[];
  autoSeeked = true;
  seeking = false;
  seeks: number[] = [];
  /** Active registrations by type, callback and capture, as the DOM keys them: removing another callback leaves one here. */
  private regs: { type: string; fn: unknown; capture: boolean }[] = [];
  get listeners(): number {
    return this.regs.length;
  }
  private time = 60;
  get currentTime(): number {
    return this.time;
  }
  set currentTime(v: number) {
    this.time = v;
    this.seeks.push(v);
    this.dispatchEvent(new Event('seeking'));
    if (this.autoSeeked) queueMicrotask(() => this.dispatchEvent(new Event('seeked')));
  }
  override addEventListener(...args: Parameters<EventTarget['addEventListener']>): void {
    const [type, fn, opts] = args;
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    if (fn && !this.regs.some((r) => r.type === type && r.fn === fn && r.capture === capture)) this.regs.push({ type, fn, capture });
    super.addEventListener(...args);
  }
  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>): void {
    const [type, fn, opts] = args;
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    this.regs = this.regs.filter((r) => !(r.type === type && r.fn === fn && r.capture === capture));
    super.removeEventListener(...args);
  }
  querySelectorAll(): never[] {
    return [];
  }
  width = 640;
  getBoundingClientRect(): DOMRect {
    const w = this.width;
    const h = (w * 9) / 16;
    return { left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  }
  play(): Promise<void> {
    if (this.paused) {
      this.paused = false;
      this.dispatchEvent(new Event('play'));
    }
    return Promise.resolve();
  }
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }
  /** Playback reaching a time, as timeupdate reports it. */
  playTo(v: number): void {
    this.time = v;
    this.dispatchEvent(new Event('timeupdate'));
  }
  /** A seek by the page whose 'seeking' event is still queued, as when it lands between another seek's end and its 'seeked'. */
  queuedSeek(v: number): void {
    this.time = v;
    this.seeks.push(v);
    this.seeking = true;
  }
  /** A seek made through the page's own player, well after any Momentsnip action. */
  userSeek(v: number): void {
    vi.advanceTimersByTime(1000);
    this.currentTime = v;
  }
}

const tick = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

interface Ctx {
  video: FakeVideo;
  deps: ControllerDeps;
  clip: ReturnType<typeof vi.fn<(req: EngineRequest, opts?: EngineRunOptions) => Promise<{ blob: Blob; mime: 'video/mp4'; info: never }>>>;
  record: ReturnType<typeof vi.fn<Recorder['record']>>;
  saveBlob: ReturnType<typeof vi.fn<ControllerDeps['saveBlob']>>;
  extClip: ReturnType<typeof vi.fn<ControllerDeps['extClip']>>;
  openHandoff: ReturnType<typeof vi.fn<() => void>>;
}

function setup(opts: { allSites?: boolean; handoffUrl?: string; host?: string; fetchText?: typeof fetch } = {}): Ctx {
  const video = new FakeVideo();
  const result = { blob: new Blob(['x'], { type: 'video/mp4' }), mime: 'video/mp4' as const, info: {} as never };
  const clip = vi.fn(async (_req: EngineRequest, _opts?: EngineRunOptions) => result);
  const engine: MomentsnipEngine = { clip };
  const record = vi.fn<Recorder['record']>(async () => ({ blob: new Blob(['r']), mime: 'video/webm;codecs=vp9,opus', duration: 30 }));
  const saveBlob = vi.fn<ControllerDeps['saveBlob']>(async () => undefined);
  const extClip = vi.fn<ControllerDeps['extClip']>(async (_r, filename) => ({ filename }));
  const openHandoff = vi.fn<() => void>();
  const deps: ControllerDeps = {
    getEngine: async () => engine,
    registry: async () => [],
    status: async () => ({ allSites: opts.allSites ?? false, settings: { handoffUrl: opts.handoffUrl ?? '' } }),
    extClip,
    openHandoff,
    recorder: { record },
    saveBlob,
    pageTitle: () => 'My Show',
    hostname: () => opts.host ?? 'site.test',
    ...(opts.fetchText ? { fetchText: opts.fetchText } : {}),
  };
  return { video, deps, clip, record, saveBlob, extClip, openHandoff };
}

function open(ctx: Ctx) {
  const handle = openController(ctx.video as unknown as HTMLVideoElement, ctx.deps);
  return { handle, bar: bars[bars.length - 1]! };
}

function playlists(map: Record<string, string>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = map[url];
    return body === undefined ? new Response('nope', { status: 404 }) : new Response(body, { status: 200 });
  }) as typeof fetch;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  bars.length = 0;
});
afterEach(() => {
  currentController()?.close();
  vi.useRealTimers();
});

describe('stops', () => {
  it('stops on a blocked host before any detection', async () => {
    const ctx = setup({ host: 'www.blocked.localhost' });
    const status = vi.spyOn(ctx.deps, 'status');
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.state).toEqual({ kind: 'stop', reason: 'blocked-host', message: 'stopBlockedHost' });
    expect(status).not.toHaveBeenCalled();
  });

  it('stops when the video already uses EME', async () => {
    const ctx = setup();
    ctx.video.mediaKeys = {};
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm', message: 'stopDrm' });
    bar.cb.onSave();
    await tick();
    expect(ctx.clip).not.toHaveBeenCalled();
  });

  it('stops when the HLS probe finds a DRM key', async () => {
    const url = 'https://cdn.test/a/index.m3u8';
    const ctx = setup({
      fetchText: playlists({
        [url]: '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXTINF:4,\ns0.ts\n#EXT-X-ENDLIST\n',
      }),
    });
    ctx.video.currentSrc = url;
    const { bar } = open(ctx);
    await tick(20);
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm' });
  });

  it('flips to the DRM stop when protection appears during a save, and cancels it', async () => {
    const ctx = setup();
    let signal: AbortSignal | undefined;
    ctx.clip.mockImplementation((_r, o) => {
      signal = o?.signal;
      return new Promise((_, reject) => o?.signal?.addEventListener('abort', () => reject(new ClipError('cancelled'))));
    });
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    expect(bar.model.state.kind).toBe('saving');
    ctx.video.dispatchEvent(new Event('encrypted'));
    await tick();
    expect(signal?.aborted).toBe(true);
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm' });
    expect(ctx.saveBlob).not.toHaveBeenCalled();
  });
});

describe('mode and model', () => {
  it('opens in fast copy for an MP4 with a 30 s range centred on the playhead', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    expect(bar.model).toMatchObject({
      mode: 'fast',
      maxClip: 600,
      windowStart: 0,
      windowEnd: 120,
      range: { start: 45, end: 75 },
      modeDetail: 'modeDetailJoin:MP4,qualityHeight:360',
      heights: [],
    });
    expect(bar.focused).toBe(1);
  });

  it.each(['m4v', 'mp4'])('records a DASH player instead of copying an observed .%s fragment', async (suffix) => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.deps.registry = async () => [
      { url: 'https://cdn.test/movie.mpd', kind: 'dash', from: 'registry', score: 1 },
      { url: 'https://cdn.test/rendition_0.' + suffix, kind: 'mp4', from: 'registry', score: 2 },
    ];
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.mode).toBe('record');
    bar.cb.onSave();
    await tick(10);
    expect(ctx.record).toHaveBeenCalledTimes(1);
    expect(ctx.clip).not.toHaveBeenCalled();
  });

  it('keeps a player’s direct MP4 when a DASH manifest was also requested', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'https://site.test/movie.mp4';
    ctx.deps.registry = async () => [{ url: 'https://cdn.test/movie.mpd', kind: 'dash', from: 'registry', score: 1 }];
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.mode).toBe('fast');
  });

  it('still blocks a restricted media URL when a DASH manifest is present', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.deps.registry = async () => [
      { url: 'https://cdn.test/movie.mpd', kind: 'dash', from: 'registry', score: 1 },
      { url: 'https://cdn.blocked.localhost/rendition_0.m4v', kind: 'mp4', from: 'registry', score: 2 },
    ];
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
    expect(ctx.record).not.toHaveBeenCalled();
  });

  it('tracks intrinsic player resolution as a stream changes quality', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.video.videoWidth = 3840;
    ctx.video.videoHeight = 2160;
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.highResolution).toBe(true);
    ctx.video.videoWidth = 1920;
    ctx.video.videoHeight = 1080;
    ctx.video.dispatchEvent(new Event('resize'));
    expect(bar.model.highResolution).toBe(false);
    ctx.video.videoWidth = 1440;
    ctx.video.videoHeight = 2560;
    ctx.video.dispatchEvent(new Event('resize'));
    expect(bar.model.highResolution).toBe(true);
  });

  it('records when nothing fetchable is found (blob: source)', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    const { bar } = open(ctx);
    await tick();
    expect(bar.model).toMatchObject({ mode: 'record', maxClip: 300, modeDetail: 'modeRecordDetail:timeShortSeconds:30' });
  });

  it('reads heights and segment marks from the HLS probe', async () => {
    const master = 'https://cdn.test/h/master.m3u8';
    const ctx = setup({
      fetchText: playlists({
        [master]: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nv720.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\nv360.m3u8\n',
        'https://cdn.test/h/v720.m3u8': '#EXTM3U\n#EXTINF:40,\na.ts\n#EXTINF:40,\nb.ts\n#EXTINF:40,\nc.ts\n#EXT-X-ENDLIST\n',
      }),
    });
    ctx.video.currentSrc = master;
    const { bar } = open(ctx);
    await tick(30);
    expect(bar.model.heights).toEqual([720, 360]);
    expect(bar.model.marks.segments).toEqual([0, 40, 80, 120]);
    expect(bar.model.modeDetail).toBe('modeDetailJoin:HLS,qualityHeight:720');
    bar.cb.onHeight(360);
    expect(bar.model.modeDetail).toBe('modeDetailJoin:HLS,qualityHeight:360');
    bar.cb.onSave();
    await tick(10);
    expect(ctx.clip.mock.calls[0]![0]).toEqual({ url: master, kind: 'hls', start: 45, end: 75, maxHeight: 360 });
  });

  it('keeps fast copy without marks when the probe fails', async () => {
    const ctx = setup({ fetchText: playlists({}) });
    ctx.video.currentSrc = 'https://cdn.test/x/index.m3u8';
    const { bar } = open(ctx);
    await tick(20);
    expect(bar.model.mode).toBe('fast');
    expect(bar.model.marks.segments).toBeUndefined();
    expect(bar.model.state).toEqual({ kind: 'ready' });
  });

  it('offsets live segment marks into the seekable window and requests in playlist time', async () => {
    const url = 'https://cdn.test/live/index.m3u8';
    const ctx = setup({
      fetchText: playlists({ [url]: '#EXTM3U\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXTINF:10,\nc.ts\n' }),
    });
    Object.assign(ctx.video, { currentSrc: url, duration: Infinity, seekable: new Ranges([[1000, 1030]]) });
    ctx.video.currentTime = 1020;
    const { bar } = open(ctx);
    await tick(20);
    expect(bar.model.marks.segments).toEqual([1000, 1010, 1020, 1030]);
    expect(bar.model.range).toEqual({ start: 1000, end: 1030 });
    bar.cb.onSave();
    await tick(10);
    // The anchor: the segment after the last one listed (no MEDIA-SEQUENCE: 0, 1, 2, so 3) starts at 30.
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ start: 0, end: 30, anchor: { sequence: 3, time: 30 } });
  });

  it('follows the video through events', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    ctx.video.playTo(61);
    expect(bar.model.playhead).toBe(61);
    ctx.video.buffered = new Ranges([[0, 90]]);
    ctx.video.dispatchEvent(new Event('progress'));
    expect(bar.model.buffered).toEqual([[0, 90]]);
    ctx.video.duration = 150;
    ctx.video.dispatchEvent(new Event('durationchange'));
    expect(bar.model.windowEnd).toBe(150);
  });
});

describe('live preview', () => {
  it('keeps one seek in flight and seeks to the latest edge', async () => {
    const ctx = setup();
    ctx.video.autoSeeked = false;
    const { bar } = open(ctx);
    await tick();
    bar.cb.onRangeChange({ start: 10, end: 75 }, 'start', 'drag');
    bar.cb.onRangeChange({ start: 11, end: 75 }, 'start', 'drag');
    bar.cb.onRangeChange({ start: 12, end: 75 }, 'start', 'drag');
    expect(ctx.video.seeks).toEqual([10]);
    ctx.video.dispatchEvent(new Event('seeked'));
    expect(ctx.video.seeks).toEqual([10, 12]);
    ctx.video.dispatchEvent(new Event('seeked'));
    bar.cb.onRangeChange({ start: 12.04, end: 75 }, 'start', 'commit');
    expect(bar.model.range).toEqual({ start: 12.04, end: 75 });
    expect(ctx.video.seeks).toEqual([10, 12, 12.04]);
  });

  it('a seek by the page while a preview seek is in flight wins over the queued preview target', async () => {
    const ctx = setup();
    ctx.video.autoSeeked = false;
    const { bar } = open(ctx);
    await tick();
    bar.cb.onRangeChange({ start: 0, end: 120 }, 'end', 'commit');
    bar.cb.onRangeChange({ start: 0, end: 119 }, 'end', 'commit');
    expect(ctx.video.seeks).toEqual([120]);
    // The page's player (or the user) seeks to 50 before the preview seek completes.
    ctx.video.currentTime = 50;
    ctx.video.dispatchEvent(new Event('seeked'));
    expect(ctx.video.seeks).toEqual([120, 50]);
    expect(ctx.video.currentTime).toBe(50);
    // Later preview seeks still work.
    bar.cb.onRangeChange({ start: 5, end: 119 }, 'start', 'commit');
    expect(ctx.video.seeks).toEqual([120, 50, 5]);
  });

  it.each([
    ['is still seeking', true],
    ['has already finished', false],
  ])(
    "a seek by the page after the preview seek finished but before its 'seeked' wins, when the page's seek %s",
    async (_, stillSeeking) => {
      const ctx = setup();
      ctx.video.autoSeeked = false;
      const { bar } = open(ctx);
      await tick();
      bar.cb.onRangeChange({ start: 0, end: 120 }, 'end', 'commit');
      bar.cb.onRangeChange({ start: 0, end: 119 }, 'end', 'commit');
      expect(ctx.video.seeks).toEqual([120]);
      // The preview seek to 120 has finished; the page seeks to 50 before its 'seeked' is dispatched.
      ctx.video.queuedSeek(50);
      ctx.video.seeking = stillSeeking;
      ctx.video.dispatchEvent(new Event('seeked'));
      expect(ctx.video.seeks).toEqual([120, 50]);
      expect(ctx.video.currentTime).toBe(50);
      // The page's own events follow; nothing queued comes back.
      ctx.video.seeking = false;
      ctx.video.dispatchEvent(new Event('seeking'));
      ctx.video.dispatchEvent(new Event('seeked'));
      expect(ctx.video.seeks).toEqual([120, 50]);
      expect(bar.model.playhead).toBe(50);
    },
  );

  it('a playing video carried just past the preview target still seeks to the queued target', async () => {
    const ctx = setup();
    ctx.video.autoSeeked = false;
    ctx.video.paused = false;
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSeek!(30);
    bar.cb.onSeek!(40);
    expect(ctx.video.seeks).toEqual([30]);
    // Playback moves the position 50 ms past the target before 'seeked' is dispatched.
    ctx.video.playTo(30.05);
    ctx.video.dispatchEvent(new Event('seeked'));
    expect(ctx.video.seeks).toEqual([30, 40]);
  });

  it('drops a preview seek while nothing is seekable, so later previews still seek', async () => {
    const ctx = setup();
    ctx.video.autoSeeked = false;
    const { bar } = open(ctx);
    await tick();
    // A stream still starting: metadata but no seekable range. The browser drops such a seek without a 'seeked'.
    ctx.video.seekable = new Ranges();
    bar.cb.onSeek!(30);
    expect(ctx.video.seeks).toEqual([]);
    ctx.video.seekable = new Ranges([[0, 120]]);
    bar.cb.onSeek!(40);
    expect(ctx.video.seeks).toEqual([40]);
  });

  it('pauses a playing video while dragging and resumes it on release', async () => {
    const ctx = setup();
    ctx.video.paused = false;
    const { bar } = open(ctx);
    await tick();
    bar.cb.onRangeChange({ start: 45, end: 90 }, 'end', 'drag');
    expect(ctx.video.paused).toBe(true);
    await tick();
    bar.cb.onRangeChange({ start: 45, end: 90 }, 'end', 'commit');
    expect(ctx.video.paused).toBe(false);
  });

  it('plays the selection once and pauses at its end', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    bar.cb.onPlaySelection();
    expect(ctx.video.seeks.at(-1)).toBe(45);
    expect(ctx.video.paused).toBe(false);
    ctx.video.playTo(70);
    expect(ctx.video.paused).toBe(false);
    ctx.video.playTo(75.1);
    expect(ctx.video.paused).toBe(true);
  });

  it('marks the selection as playing until it ends', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.playingSelection).toBeFalsy();
    bar.cb.onPlaySelection();
    expect(bar.model.playingSelection).toBe(true);
    ctx.video.playTo(75.1);
    expect(bar.model.playingSelection).toBe(false);
  });

  it('pressing the control while the selection plays stops it', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    bar.cb.onPlaySelection();
    const seeks = ctx.video.seeks.length;
    bar.cb.onPlaySelection();
    expect(bar.model.playingSelection).toBe(false);
    expect(ctx.video.paused).toBe(true);
    expect(ctx.video.seeks).toHaveLength(seeks);
  });

  it('a pause by the user ends the selection playback', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    bar.cb.onPlaySelection();
    vi.advanceTimersByTime(1000);
    ctx.video.pause();
    expect(bar.model.playingSelection).toBe(false);
  });

  it('closing the bar ends the selection playback', async () => {
    const ctx = setup();
    const { bar, handle } = open(ctx);
    await tick();
    bar.cb.onPlaySelection();
    handle.close();
    expect(bar.model.playingSelection).toBe(false);
  });
});

describe('extension-less source (default install)', () => {
  type Call = { url: string; init?: RequestInit };
  function server(calls: Call[], reply: (c: Call) => Response | Promise<Response>): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const c = { url: String(input), init };
      calls.push(c);
      return reply(c);
    }) as typeof fetch;
  }
  const typed = (type: string, status = 200): Response => new Response(null, { status, headers: { 'content-type': type } });

  it('asks the server with one HEAD and copies fast when it answers video/mp4', async () => {
    const calls: Call[] = [];
    const ctx = setup({ fetchText: server(calls, () => typed('video/mp4')) });
    ctx.video.currentSrc = 'https://cdn.test/media/111?sig=a';
    const { bar } = open(ctx);
    await tick(20);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.method).toBe('HEAD');
    expect(bar.model.mode).toBe('fast');
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ url: 'https://cdn.test/media/111?sig=a', kind: 'mp4' });
  });

  it('falls back to a 1-byte Range request when the server refuses HEAD', async () => {
    const calls: Call[] = [];
    const ctx = setup({
      fetchText: server(calls, (c) => (c.init?.method === 'HEAD' ? new Response(null, { status: 405 }) : typed('video/mp4', 206))),
    });
    ctx.video.currentSrc = 'https://cdn.test/media/222';
    const { bar } = open(ctx);
    await tick(20);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.init?.headers).toEqual({ Range: 'bytes=0-0' });
    expect(calls[1]!.init?.method).toBeUndefined();
    expect(bar.model.mode).toBe('fast');
  });

  it('records as before when the probe fails, and never probes the same source twice', async () => {
    const calls: Call[] = [];
    const ctx = setup({ fetchText: server(calls, () => Promise.reject(new TypeError('Failed to fetch'))) });
    ctx.video.currentSrc = 'https://cdn.test/media/333';
    const { bar, handle } = open(ctx);
    await tick(20);
    expect(bar.model.mode).toBe('record');
    handle.close();
    const again = open(ctx);
    await tick(20);
    expect(again.bar.model.mode).toBe('record');
    expect(calls).toHaveLength(1);
  });

  it('a probe cut off by closing the bar is not an answer: reopening asks again and copies fast', async () => {
    const calls: Call[] = [];
    let first = true;
    const ctx = setup({
      fetchText: server(calls, (c) => {
        if (!first) return typed('video/mp4');
        first = false;
        // Never answers on its own; only the detection's abort ends it, as fetch() does.
        return new Promise<Response>((_, reject) =>
          c.init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        );
      }),
    });
    ctx.video.currentSrc = 'https://cdn.test/media/555';
    const { handle } = open(ctx);
    await tick(5);
    expect(calls).toHaveLength(1);
    handle.close();
    await tick(5);
    const again = open(ctx);
    await tick(20);
    expect(calls).toHaveLength(2);
    expect(again.bar.model.mode).toBe('fast');
  });

  it('a probe cut off by a new detection is no answer, even while its request is still settling', async () => {
    const calls: Call[] = [];
    const ctx = setup({
      fetchText: server(calls, async (c) => {
        if (calls.length > 1) return typed('video/mp4');
        // The first request ends a while after its abort, as a slow fetch can.
        await new Promise<void>((resolve) => c.init?.signal?.addEventListener('abort', () => resolve()));
        await tick(20);
        throw new DOMException('aborted', 'AbortError');
      }),
    });
    ctx.video.currentSrc = 'https://cdn.test/media/666';
    const { bar } = open(ctx);
    await tick(5);
    expect(calls).toHaveLength(1);
    // The element reloads the same source: detection starts again before the first probe has settled.
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(40);
    expect(calls).toHaveLength(2);
    expect(bar.model.mode).toBe('fast');
  });

  it('records a type that is not HLS or MP4 (DASH)', async () => {
    const calls: Call[] = [];
    const ctx = setup({ fetchText: server(calls, () => typed('application/dash+xml')) });
    ctx.video.currentSrc = 'https://cdn.test/media/444';
    const { bar } = open(ctx);
    await tick(20);
    expect(calls).toHaveLength(1);
    expect(bar.model.mode).toBe('record');
  });

  it('never probes a blob: source', async () => {
    const calls: Call[] = [];
    const ctx = setup({ fetchText: server(calls, () => typed('video/mp4')) });
    ctx.video.currentSrc = 'blob:https://site.test/9';
    const { bar } = open(ctx);
    await tick(20);
    expect(calls).toHaveLength(0);
    expect(bar.model.mode).toBe('record');
  });
});

describe('save', () => {
  it('copies, saves with the clip file name and shows saved', async () => {
    const ctx = setup();
    ctx.clip.mockImplementation(async (_r, o) => {
      o?.onProgress?.(0.5);
      return { blob: new Blob(['x']), mime: 'video/mp4', info: {} as never };
    });
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.states).toContainEqual({ kind: 'saving', fraction: 0.5 });
    expect(ctx.saveBlob).toHaveBeenCalledWith(expect.any(Blob), 'clip-my-show-0m45s-1m15s.mp4');
    expect(bar.model.state).toEqual({ kind: 'saved', filename: 'clip-my-show-0m45s-1m15s.mp4', actions: [] });
  });

  it('offers the hand-off only when a Tiltup address is set', async () => {
    const ctx = setup({ handoffUrl: 'https://rf.test' });
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'saved', actions: [{ id: 'open-handoff', label: 'actionOpenHandoff' }] });
    bar.cb.onAction('open-handoff');
    expect(ctx.openHandoff).toHaveBeenCalledTimes(1);
  });

  it('refuses ranges that are too short or too long for the mode', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    bar.model.range = { start: 10, end: 10.5 };
    // The controller trusts its own model; simulate a stale too-short range from the bar.
    bar.cb.onRangeChange({ start: 10, end: 10.5 }, 'end', 'drag');
    bar.cb.onSave();
    await tick();
    expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'warn', message: 'noticeTooShort:timeShortSeconds:1' });
    expect(ctx.clip).not.toHaveBeenCalled();
  });

  it('records in record mode and saves a webm', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.record.mockImplementation(async (_v, _r, o) => {
      o?.onProgress?.(0.25);
      return { blob: new Blob(['r']), mime: 'video/webm;codecs=vp9,opus', duration: 30 };
    });
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(ctx.record).toHaveBeenCalledWith(ctx.video, { start: 45, end: 75 }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(bar.states).toContainEqual({ kind: 'recording', fraction: 0.25 });
    expect(bar.model.state).toMatchObject({ kind: 'saved', filename: 'clip-my-show-0m45s-1m15s.webm' });
  });

  it('does not preview-seek while recording', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.record.mockImplementation(() => new Promise(() => undefined));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    const before = ctx.video.seeks.length;
    bar.cb.onRangeChange({ start: 50, end: 75 }, 'start', 'drag');
    bar.cb.onRangeChange({ start: 50, end: 75 }, 'start', 'commit');
    expect(ctx.video.seeks.length).toBe(before);
  });

  it('cancels a running save', async () => {
    const ctx = setup();
    ctx.clip.mockImplementation(
      (_r, o) => new Promise((_, reject) => o?.signal?.addEventListener('abort', () => reject(new ClipError('cancelled')))),
    );
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    bar.cb.onCancel();
    await tick();
    expect(bar.model.state).toEqual({ kind: 'notice', tone: 'info', message: 'noticeCancelled', actions: [] });
  });

  const cases: [ClipErrorCode, object][] = [
    // A cross-origin <video src> without CORS cannot be recorded either, and all-sites is off (#46).
    ['cors', { tone: 'warn', message: 'noticeCorsAllSitesOnly', actions: [] }],
    ['refused', { tone: 'error', message: 'noticeRefused', actions: [] }],
    ['stale', { tone: 'error', message: 'noticeStale', actions: [] }],
    [
      'no-range',
      {
        tone: 'warn',
        message: 'noticeNoRange',
        actions: [
          { id: 'continue-full-download', label: 'actionContinueFull', primary: true },
          { id: 'dismiss', label: 'actionDismiss' },
        ],
      },
    ],
    ['network', { tone: 'error', message: 'noticeNetwork', actions: [{ id: 'retry', label: 'actionRetry', primary: true }] }],
    ['unsupported', { tone: 'warn', message: 'noticeUnsupported', actions: [{ id: 'record-instead', label: 'actionRecordInstead', primary: true }] }],
    ['too-large', { tone: 'error', message: 'noticeTooLarge', actions: [] }],
    ['cancelled', { tone: 'info', message: 'noticeCancelled', actions: [] }],
    ['unknown', { tone: 'error', message: 'noticeUnknown', actions: [{ id: 'retry', label: 'actionRetry', primary: true }] }],
  ];
  it.each(cases)('maps %s to its notice and actions', async (code, expected) => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError(code));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toEqual({ kind: 'notice', ...expected });
  });

  it('maps drm from the engine to the stop', async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('drm'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm' });
  });

  it('maps a non-ClipError to unknown', async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new TypeError('boom'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeUnknown' });
  });

  it('copies from the extension on cors when all sites is on', async () => {
    const ctx = setup({ allSites: true });
    ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(ctx.extClip).toHaveBeenCalledWith(
      { url: 'https://cdn.test/show.mp4', kind: 'mp4', start: 45, end: 75 },
      'clip-my-show-0m45s-1m15s.mp4',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(ctx.saveBlob).not.toHaveBeenCalled();
    // chrome.downloads reported the file complete, so the bar may say it is saved.
    expect(bar.model.state).toMatchObject({ kind: 'saved', filename: 'clip-my-show-0m45s-1m15s.mp4', confirmed: true });
  });

  it('record-instead switches to recording and records', async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('unsupported'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    bar.cb.onAction('record-instead');
    await tick(10);
    expect(bar.model.mode).toBe('record');
    expect(ctx.record).toHaveBeenCalledTimes(1);
    expect(bar.model.state).toMatchObject({ kind: 'saved', filename: 'clip-my-show-0m45s-1m15s.webm' });
  });

  it('continue-full-download re-runs with allowFullDownload; retry repeats', async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('no-range'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    ctx.clip.mockRejectedValueOnce(new ClipError('network'));
    bar.cb.onAction('continue-full-download');
    await tick(10);
    expect(ctx.clip.mock.calls[1]![1]).toMatchObject({ allowFullDownload: true });
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeNetwork' });
    bar.cb.onAction('retry');
    await tick(10);
    expect(ctx.clip.mock.calls[2]![1]).toMatchObject({ allowFullDownload: true });
    expect(bar.model.state.kind).toBe('saved');
  });

  it('shows the recorder sentence when a recording is interrupted', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.record.mockRejectedValueOnce(new ClipError('interrupted', 'recordTabHidden'));
    ctx.record.mockRejectedValueOnce(new ClipError('interrupted'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'error', message: 'recordTabHidden', actions: [{ id: 'retry' }] });
    bar.cb.onAction('retry');
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeInterrupted' });
  });
});

describe('source change', () => {
  it('drops a running copy, says so and re-detects', async () => {
    const ctx = setup();
    let signal: AbortSignal | undefined;
    ctx.clip.mockImplementation((_r, o) => {
      signal = o?.signal;
      return new Promise((_, reject) => o?.signal?.addEventListener('abort', () => reject(new ClipError('cancelled'))));
    });
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    ctx.video.currentSrc = 'https://cdn.test/other.mp4';
    ctx.video.duration = NaN;
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(10);
    expect(signal?.aborted).toBe(true);
    expect(bar.model.state).toEqual({ kind: 'notice', tone: 'info', message: 'noticeVideoChanged', actions: [] });
    ctx.video.duration = 200;
    ctx.video.currentTime = 100;
    ctx.video.dispatchEvent(new Event('durationchange'));
    await tick(10);
    expect(bar.model.windowEnd).toBe(200);
    expect(bar.model.range).toEqual({ start: 85, end: 115 });
  });
});

describe('close', () => {
  it('restores the player exactly, removes the bar and every listener', async () => {
    const ctx = setup();
    const baseline = ctx.video.listeners;
    const { handle, bar } = open(ctx);
    await tick();
    bar.cb.onPlaySelection();
    await tick();
    ctx.video.playTo(70);
    handle.close();
    await handle.closed;
    expect(bar.destroyed).toBe(true);
    expect(ctx.video.currentTime).toBe(60);
    expect(ctx.video.paused).toBe(true);
    expect(ctx.video.volume).toBe(0.4);
    expect(ctx.video.playbackRate).toBe(1.25);
    expect(ctx.video.listeners).toBe(baseline);
    expect(currentController()).toBeNull();
  });

  it("leaves the user's own seek and play alone", async () => {
    const ctx = setup();
    const { handle } = open(ctx);
    await tick();
    ctx.video.userSeek(10);
    await ctx.video.play();
    handle.close();
    await handle.closed;
    expect(ctx.video.currentTime).toBe(10);
    expect(ctx.video.paused).toBe(false);
  });

  it('keeps a page seek made just after a preview seek finished', async () => {
    const ctx = setup();
    const { handle, bar } = open(ctx);
    await tick();
    bar.cb.onSeek!(20);
    await tick();
    // Still inside Momentsnip's own-event window, the page's player seeks somewhere else.
    ctx.video.currentTime = 30;
    await tick();
    handle.close();
    await handle.closed;
    expect(ctx.video.currentTime).toBe(30);
  });

  it("puts back a playhead Momentsnip moved, though the recorder's seek back arrives after the recording", async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.record.mockImplementation(async () => {
      // The recorder returns the player to where the recording started; that 'seeking' is still queued.
      ctx.video.queuedSeek(22);
      return { blob: new Blob(['r']), mime: 'video/webm', duration: 30 };
    });
    const { handle, bar } = open(ctx);
    await tick();
    bar.cb.onSeek!(20);
    await tick();
    ctx.video.playTo(22);
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state.kind).toBe('saved');
    ctx.video.seeking = false;
    ctx.video.dispatchEvent(new Event('seeking'));
    handle.close();
    await handle.closed;
    expect(ctx.video.currentTime).toBe(60);
  });

  it('aborts a running save on close', async () => {
    const ctx = setup();
    let signal: AbortSignal | undefined;
    ctx.clip.mockImplementation((_r, o) => {
      signal = o?.signal;
      return new Promise(() => undefined);
    });
    const { handle, bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    bar.cb.onClose();
    await handle.closed;
    expect(signal?.aborted).toBe(true);
  });

  it('keeps one controller per video: opening another closes the first', async () => {
    const a = setup();
    const b = setup();
    const first = open(a);
    const second = open(b);
    await first.handle.closed;
    expect(first.bar.destroyed).toBe(true);
    expect(currentController()).toBe(second.handle);
  });
});

describe('review fixes', () => {
  const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));

  it('re-reads a live playlist at Save, so the request follows the playlist as it slid (#1, #11)', async () => {
    const url = 'https://cdn.test/live/index.m3u8';
    const lists: Record<string, string> = { [url]: '#EXTM3U\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXTINF:10,\nc.ts\n' };
    const fetched: string[] = [];
    const serve = playlists(lists);
    const ctx = setup({ fetchText: ((input: RequestInfo | URL, init?: RequestInit) => (fetched.push(String(input)), serve(input, init))) as typeof fetch });
    Object.assign(ctx.video, { currentSrc: url, duration: Infinity, seekable: new Ranges([[1000, 1030]]) });
    ctx.video.currentTime = 1020;
    const { bar } = open(ctx);
    await tick(20);
    const before = fetched.length;
    // Twenty seconds later: segment a left the playlist, d and e joined; the player's window moved with it.
    // The playlist is longer now, so keeping the old one would give a different request.
    lists[url] = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:10,\nb.ts\n#EXTINF:10,\nc.ts\n#EXTINF:10,\nd.ts\n#EXTINF:10,\ne.ts\n';
    ctx.video.seekable = new Ranges([[1010, 1050]]);
    bar.cb.onRangeChange({ start: 1010, end: 1030 }, 'both', 'commit');
    bar.cb.onSave();
    await tick(30);
    expect(fetched.slice(before)).toContain(url);
    // Playlist time 0 is now segment b (video time 1010), not a (1000), and segment 5 starts at 40.
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ start: 0, end: 20, anchor: { sequence: 5, time: 40 } });
  });

  it('reads a live playlist once more when the live edge of the player moves while it loads', async () => {
    const url = 'https://cdn.test/live/index.m3u8';
    // Four 10 s segments from media sequence `first`.
    const list = (first: number): string =>
      `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${first}\n` + [0, 1, 2, 3].map((i) => `#EXTINF:10,\n${first + i}.ts\n`).join('');
    const lists: Record<string, string> = { [url]: list(1) };
    const fetched: string[] = [];
    let duringFetch: (() => void) | null = null;
    const serve = playlists(lists);
    const fetchText = ((input: RequestInfo | URL, init?: RequestInit) => {
      fetched.push(String(input));
      const res = serve(input, init);
      duringFetch?.();
      duringFetch = null;
      return res;
    }) as typeof fetch;
    const ctx = setup({ fetchText });
    Object.assign(ctx.video, { currentSrc: url, duration: Infinity, seekable: new Ranges([[1010, 1050]]) });
    ctx.video.currentTime = 1030;
    const { bar } = open(ctx);
    await tick(20);
    const before = fetched.length;
    // While Save reads segments 1..4, the player loads a newer playlist (2..5): its edge moves on a segment.
    // That read cannot tell which edge it belongs with, so the controller reads again.
    duringFetch = () => {
      ctx.video.seekable = new Ranges([[1020, 1060]]);
      lists[url] = list(2);
    };
    bar.cb.onRangeChange({ start: 1030, end: 1050 }, 'both', 'commit');
    bar.cb.onSave();
    await tick(30);
    expect(fetched.slice(before).filter((u) => u === url)).toHaveLength(2);
    // Edge 1060 is the end of segment 5, which starts segment 6 at playlist time 40.
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ start: 10, end: 30, anchor: { sequence: 6, time: 40 } });
  });

  it('does not rewind a video that played on by itself while the bar was open (#10)', async () => {
    const ctx = setup();
    ctx.video.paused = false;
    const { handle } = open(ctx);
    await tick();
    ctx.video.playTo(105);
    handle.close();
    await handle.closed;
    expect(ctx.video.currentTime).toBe(105);
    expect(ctx.video.seeks).toEqual([]);
    expect(ctx.video.paused).toBe(false);
  });

  it('leaves a new source alone on close: no play() on the next episode (#15)', async () => {
    const ctx = setup();
    ctx.video.paused = false;
    const { handle } = open(ctx);
    await tick();
    // The SPA loads the next episode on the same element; a new load pauses without a 'pause' event.
    ctx.video.currentSrc = 'https://cdn.test/next.mp4';
    ctx.video.paused = true;
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(10);
    const play = vi.spyOn(ctx.video, 'play');
    handle.close();
    await handle.closed;
    expect(play).not.toHaveBeenCalled();
    expect(ctx.video.paused).toBe(true);
  });

  it('Save during detection shows progress at once and can be cancelled (#16)', async () => {
    const ctx = setup();
    let release!: () => void;
    ctx.deps.status = () => new Promise((r) => (release = () => r({ allSites: false, settings: { handoffUrl: '' } })));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    expect(bar.model.state).toEqual({ kind: 'saving', fraction: 0 });
    bar.cb.onCancel();
    await tick();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeCancelled' });
    release();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    // Once detection is done, Save works normally.
    bar.cb.onSave();
    await tick(10);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
  });

  it('Save during detection runs once, when detection settles', async () => {
    const ctx = setup();
    let release!: () => void;
    ctx.deps.status = () => new Promise((r) => (release = () => r({ allSites: false, settings: { handoffUrl: '' } })));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    bar.cb.onSave();
    await tick();
    release();
    await tick(10);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
    expect(bar.model.state.kind).toBe('saved');
  });

  it('Save waits for a detection that starts while it waits, and never copies the previous video', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.mode).toBe('fast');
    const answers: (() => void)[] = [];
    ctx.deps.status = () => new Promise((r) => answers.push(() => r({ allSites: false, settings: { handoffUrl: '' } })));
    // The page swaps in a blob: (MSE) player; its metadata arrives while Save waits for the first detection.
    ctx.video.currentSrc = 'blob:https://site.test/2';
    ctx.video.duration = NaN;
    ctx.video.dispatchEvent(new Event('emptied'));
    bar.cb.onSave();
    await tick();
    ctx.video.duration = 200;
    ctx.video.dispatchEvent(new Event('durationchange'));
    answers[0]!();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    answers[1]!();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(ctx.record).toHaveBeenCalledTimes(1);
  });

  describe("several blob: players share the document's requests", () => {
    let other: HTMLVideoElement;
    beforeEach(() => {
      other = document.createElement('video');
      Object.defineProperty(other, 'currentSrc', { value: 'blob:https://site.test/other' });
      document.body.appendChild(other);
    });
    afterEach(() => other.remove());
    const blobPlayer = (url: string): Ctx => {
      const ctx = setup();
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url, kind: 'mp4', from: 'registry', score: 9 }];
      return ctx;
    };

    it('records instead of copying a request that may be the other player\'s', async () => {
      const ctx = blobPlayer('https://cdn.test/b/movie.mp4');
      const { bar } = open(ctx);
      await tick(10);
      expect(bar.model.mode).toBe('record');
      other.remove();
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(10);
      expect(bar.model.mode).toBe('fast');
    });

    it('copies a playlist as long as the video, and records one of another length', async () => {
      Object.defineProperty(other, 'duration', { value: 90, configurable: true });
      const url = 'https://cdn.test/f/index.m3u8';
      const lists: Record<string, string> = { [url]: '#EXTM3U\n#EXTINF:60,\na.ts\n#EXTINF:60,\nb.ts\n#EXT-X-ENDLIST\n' };
      const ctx = setup({ fetchText: playlists(lists) });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 9 }];
      const { bar } = open(ctx);
      await tick(10);
      expect(bar.model.mode).toBe('fast');
      lists[url] = '#EXTM3U\n#EXTINF:30,\na.ts\n#EXT-X-ENDLIST\n';
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(10);
      expect(bar.model.mode).toBe('record');
    });

    it('records a playlist as long as the video when the other player is as long too: its length cannot tell them apart', async () => {
      const url = 'https://cdn.test/f/index.m3u8';
      const lists: Record<string, string> = { [url]: '#EXTM3U\n#EXTINF:60,\na.ts\n#EXTINF:60,\nb.ts\n#EXT-X-ENDLIST\n' };
      const ctx = setup({ fetchText: playlists(lists) });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 9 }];
      Object.defineProperty(other, 'duration', { value: 120.5, configurable: true });
      const { bar } = open(ctx);
      await tick(10);
      expect(bar.model.mode).toBe('record');
      Object.defineProperty(other, 'duration', { value: 90, configurable: true });
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(10);
      expect(bar.model.mode).toBe('fast');
    });

    it('asks before recording if a second player appears after detection but before Save', async () => {
      other.remove();
      const ctx = blobPlayer('https://cdn.test/movie.mp4');
      const { bar } = open(ctx);
      await tick(10);
      expect(bar.model.mode).toBe('fast');
      document.body.appendChild(other);
      bar.cb.onSave();
      await tick(10);
      expect(ctx.clip).not.toHaveBeenCalled();
      expect(ctx.record).not.toHaveBeenCalled();
      expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeAmbiguousSource' });
      bar.cb.onAction('record-instead');
      await tick(10);
      expect(ctx.record).toHaveBeenCalledTimes(1);
      expect(ctx.record.mock.calls[0]![0]).toBe(ctx.video);
    });

    it('checks competing players against the playlist duration, including late metadata', async () => {
      const url = 'https://cdn.test/f/index.m3u8';
      const ctx = setup({ fetchText: playlists({ [url]: '#EXTM3U\n#EXTINF:120.8,\na.ts\n#EXT-X-ENDLIST\n' }) });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 9 }];
      Object.defineProperty(other, 'duration', { value: 90, configurable: true });
      const { bar } = open(ctx);
      await tick(10);
      expect(bar.model.mode).toBe('fast');
      // Both players are within one second of 120.8, though 1.5 s apart.
      Object.defineProperty(other, 'duration', { value: 121.5, configurable: true });
      bar.cb.onSave();
      await tick(10);
      expect(ctx.clip).not.toHaveBeenCalled();
      expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeAmbiguousSource' });
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(10);
      expect(bar.model.mode).toBe('record');
    });

    it('still stops when that request is on a blocked host', async () => {
      const { bar } = open(blobPlayer('https://cdn.blocked.localhost/a.mp4'));
      await tick(10);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
    });
  });

  it('a new source drops "Record it instead" (#17)', async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('unsupported'));
    ctx.record.mockRejectedValueOnce(new ClipError('cancelled'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    bar.cb.onAction('record-instead');
    await tick(10);
    expect(bar.model.mode).toBe('record');
    ctx.video.currentSrc = 'https://cdn.test/lesson2.mp4';
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(10);
    expect(bar.model.mode).toBe('fast');
    expect(bar.model.maxClip).toBe(600);
  });

  it('closes the bar when the page removes the video (#18)', async () => {
    const ctx = setup();
    const { handle, bar } = open(ctx);
    await tick();
    ctx.video.isConnected = false;
    ctx.video.width = 0;
    window.dispatchEvent(new Event('resize'));
    await frame();
    await tick();
    expect(bar.destroyed).toBe(true);
    expect(currentController()).toBeNull();
    await handle.closed;
  });

  describe('blocked media hosts (#21)', () => {
    it('stops at open when the video itself plays from a blocked host, in record mode too', async () => {
      const ctx = setup();
      ctx.video.currentSrc = 'https://rr1.blocked.localhost./videoplayback?itag=18';
      const { bar } = open(ctx);
      await tick();
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
      bar.cb.onSave();
      bar.cb.onAction('record-instead');
      await tick(10);
      expect(ctx.clip).not.toHaveBeenCalled();
      expect(ctx.record).not.toHaveBeenCalled();
    });

    it('stops after detection when the picked source is on a blocked host (blob: player)', async () => {
      const ctx = setup();
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url: 'https://cdn.blocked.localhost/a.mp4', kind: 'mp4', from: 'registry', score: 9 }];
      const { bar } = open(ctx);
      await tick(10);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
      bar.cb.onSave();
      await tick(10);
      expect(ctx.record).not.toHaveBeenCalled();
      expect(ctx.clip).not.toHaveBeenCalled();
    });

    it('stops before recording when the source moved to a blocked host', async () => {
      const ctx = setup();
      ctx.video.currentSrc = 'blob:https://site.test/1';
      const { bar } = open(ctx);
      await tick(10);
      ctx.video.currentSrc = 'https://blocked.localhost/b.mp4';
      bar.cb.onSave();
      await tick(10);
      expect(ctx.record).not.toHaveBeenCalled();
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
    });

    it("maps the engine's 'blocked' to the same stop", async () => {
      const ctx = setup();
      ctx.clip.mockRejectedValueOnce(new ClipError('blocked'));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host', message: 'stopBlockedHost' });
    });
  });

  it('stops a fast copy if the video became protected by the time Save is pressed', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    ctx.video.mediaKeys = {};
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm' });
    expect(ctx.clip).not.toHaveBeenCalled();
  });

  it('stops a recording before it starts if the video became protected', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    const { bar } = open(ctx);
    await tick();
    ctx.video.mediaKeys = {};
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm' });
    expect(ctx.record).not.toHaveBeenCalled();
  });

  describe('cors (#46)', () => {
    it('offers recording only when the element can be captured, and names Work on all sites', async () => {
      const ctx = setup();
      ctx.video.currentSrc = location.origin + '/same.mp4';
      ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toEqual({
        kind: 'notice',
        tone: 'warn',
        message: 'noticeCorsAllSites',
        actions: [{ id: 'record-instead', label: 'actionRecordInstead', primary: true }],
      });
    });

    it('same-origin media stays recordable when a <base> points at another host', async () => {
      const base = document.createElement('base');
      base.href = 'https://cdn.test/assets/';
      document.head.appendChild(base);
      try {
        const ctx = setup();
        ctx.video.currentSrc = location.origin + '/same.mp4';
        ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
        const { bar } = open(ctx);
        await tick();
        bar.cb.onSave();
        await tick(10);
        expect(bar.model.state).toMatchObject({ message: 'noticeCorsAllSites', actions: [{ id: 'record-instead' }] });
      } finally {
        base.remove();
      }
    });

    it('with all sites on and a tainted element, says neither works', async () => {
      const ctx = setup({ allSites: true });
      ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
      ctx.extClip.mockRejectedValueOnce(new ClipError('cors'));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toEqual({ kind: 'notice', tone: 'warn', message: 'noticeCorsNone', actions: [] });
    });

    it('a CORS-loaded element can still be recorded', async () => {
      const ctx = setup({ allSites: true });
      ctx.video.crossOrigin = 'anonymous';
      ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
      ctx.extClip.mockRejectedValueOnce(new ClipError('cors'));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toMatchObject({ message: 'noticeCors', actions: [{ id: 'record-instead' }] });
    });

    it('re-reads Work on all sites at Save: a grant made while the bar is open takes effect', async () => {
      let allSites = false;
      const ctx = setup();
      ctx.deps.status = async () => ({ allSites, settings: { handoffUrl: '' } });
      ctx.clip.mockRejectedValue(new ClipError('cors'));
      const { bar } = open(ctx);
      await tick();
      allSites = true;
      bar.cb.onSave();
      await tick(10);
      expect(ctx.extClip).toHaveBeenCalledTimes(1);
      expect(bar.model.state.kind).toBe('saved');
    });

    it('a recording that fails with cors leaves record mode', async () => {
      const ctx = setup();
      ctx.video.currentSrc = location.origin + '/same.mp4';
      ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
      ctx.record.mockRejectedValueOnce(new ClipError('cors', 'recordCors'));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      bar.cb.onAction('record-instead');
      await tick(10);
      expect(ctx.record).toHaveBeenCalledTimes(1);
      expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'error', message: 'recordCors' });
      expect(bar.model.mode).toBe('fast');
    });
  });

  it("'refused' offers a recording when one can work, never Retry (#52)", async () => {
    const ctx = setup();
    ctx.video.currentSrc = location.origin + '/same.mp4';
    ctx.clip.mockRejectedValueOnce(new ClipError('refused'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toEqual({
      kind: 'notice',
      tone: 'error',
      message: 'noticeRefused',
      actions: [{ id: 'record-instead', label: 'actionRecordInstead', primary: true }],
    });
  });

  it("shows the extension path's interrupted-download sentence, but never raw engine text", async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('unknown', 'noticeSaveInterrupted'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'error', message: 'noticeSaveInterrupted' });
    ctx.clip.mockRejectedValueOnce(new ClipError('unknown', 'No moov box found'));
    bar.cb.onAction('retry');
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'error', message: 'noticeUnknown' });
  });

  it("'blocked' with any other message, even the translated local sentence, is the blocked-site stop", async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('blocked', 'noticeLocalAddress'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
  });

  describe("'too-large' for the whole file", () => {
    it('says the video is too large to download whole and offers a recording when one can work', async () => {
      const ctx = setup();
      ctx.video.currentSrc = location.origin + '/same.mp4';
      ctx.clip.mockRejectedValueOnce(new ClipError('too-large', ENGINE_MSG.wholeFileTooLarge));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toEqual({
        kind: 'notice',
        tone: 'error',
        message: 'noticeFileTooLarge',
        actions: [{ id: 'record-instead', label: 'actionRecordInstead', primary: true }],
      });
    });

    it('offers no recording when the element cannot be captured', async () => {
      const ctx = setup();
      ctx.clip.mockRejectedValueOnce(new ClipError('too-large', ENGINE_MSG.wholeFileTooLarge));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toEqual({ kind: 'notice', tone: 'error', message: 'noticeFileTooLarge', actions: [] });
    });
  });

  it('a live stream that moved on past the section says so and saves the range the bar shows on Try again', async () => {
    const url = 'https://cdn.test/live/index.m3u8';
    // Four 10 s segments from media sequence `first`.
    const list = (first: number): string =>
      `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${first}\n` + [0, 1, 2, 3].map((i) => `#EXTINF:10,\n${first + i}.ts\n`).join('');
    const lists: Record<string, string> = { [url]: list(1) };
    const ctx = setup({ fetchText: playlists(lists) });
    Object.assign(ctx.video, { currentSrc: url, duration: Infinity, seekable: new Ranges([[1010, 1050]]) });
    ctx.video.currentTime = 1030;
    ctx.clip.mockRejectedValueOnce(new ClipError('unknown', ENGINE_MSG.liveMoved));
    const { bar } = open(ctx);
    await tick(20);
    bar.cb.onRangeChange({ start: 1010, end: 1030 }, 'both', 'commit');
    bar.cb.onSave();
    await tick(30);
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ start: 0, end: 20, anchor: { sequence: 5, time: 40 } });
    expect(bar.model.state).toEqual({
      kind: 'notice',
      tone: 'warn',
      message: 'noticeLiveMoved',
      actions: [{ id: 'retry', label: 'actionRetry', primary: true }],
    });
    // The stream moved on two segments, and the user moved the range to where it still is.
    lists[url] = list(3);
    ctx.video.seekable = new Ranges([[1030, 1070]]);
    bar.cb.onRangeChange({ start: 1035, end: 1050 }, 'both', 'commit');
    bar.cb.onAction('retry');
    await tick(30);
    expect(ctx.clip).toHaveBeenCalledTimes(2);
    // Read again at the retry: playlist time 0 is now segment 3 (video time 1030), and segment 7 starts at 40.
    expect(ctx.clip.mock.calls[1]![0]).toMatchObject({ start: 5, end: 20, anchor: { sequence: 7, time: 40 } });
    expect(bar.model.state).toMatchObject({ kind: 'saved' });
  });

  it('a live save whose re-read failed does not use an anchor read on another variant, and saves once the re-read works', async () => {
    const master = 'https://cdn.test/live/master.m3u8';
    // The two variants number their segments differently.
    const v720 = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXTINF:10,\nc.ts\n';
    const v360 = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n#EXTINF:10,\nc.ts\n';
    const lists: Record<string, string> = {
      [master]: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nv720.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\nv360.m3u8\n',
      'https://cdn.test/live/v720.m3u8': v720,
    };
    const serve = playlists(lists);
    let offline = false;
    const fetchText = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (offline && String(input).endsWith('/v360.m3u8')) return new Response('busy', { status: 503 });
      return serve(input, init);
    }) as typeof fetch;
    const ctx = setup({ fetchText });
    Object.assign(ctx.video, { currentSrc: master, duration: Infinity, seekable: new Ranges([[1000, 1030]]) });
    ctx.video.currentTime = 1020;
    const { bar } = open(ctx);
    await tick(30);
    expect(bar.model.heights).toEqual([720, 360]);
    // Detection read the tallest variant. The user picks 360, and its playlist cannot be read at Save.
    bar.cb.onHeight(360);
    offline = true;
    bar.cb.onSave();
    await tick(30);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toEqual({
      kind: 'notice',
      tone: 'error',
      message: 'noticeNetwork',
      actions: [{ id: 'retry', label: 'actionRetry', primary: true }],
    });
    // A read that finds no segment keeps no anchor either: the copy is refused, not lined up on the old one.
    // The stream did not move on, so the notice says the quality could not be checked, and keeps the retry.
    offline = false;
    lists['https://cdn.test/live/v360.m3u8'] = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n';
    bar.cb.onAction('retry');
    await tick(30);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toEqual({
      kind: 'notice',
      tone: 'warn',
      message: 'noticeQualityUnchecked',
      actions: [{ id: 'retry', label: 'actionRetry', primary: true }],
    });
    expect(bar.model.height).toBe(360);
    lists['https://cdn.test/live/v360.m3u8'] = v360;
    bar.cb.onAction('retry');
    await tick(30);
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ start: 0, end: 30, maxHeight: 360, anchor: { sequence: 10, time: 30 } });
    expect(bar.model.state).toMatchObject({ kind: 'saved' });
  });

  it("'blocked' for a local address is a notice that offers a recording, not the blocked-site stop", async () => {
    const ctx = setup();
    ctx.video.currentSrc = location.origin + '/same.mp4';
    ctx.clip.mockRejectedValueOnce(new ClipError('blocked', ENGINE_MSG.localAddress));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toEqual({
      kind: 'notice',
      tone: 'error',
      message: 'noticeLocalAddress',
      actions: [{ id: 'record-instead', label: 'actionRecordInstead', primary: true }],
    });
  });

  it('says the page stopped the download when the page cancelled the save click (#25)', async () => {
    const ctx = setup();
    ctx.saveBlob.mockRejectedValueOnce(new ClipError('unknown', 'noticeSaveBlocked'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'error', message: 'noticeSaveBlocked' });
  });

  describe('too long (#53, #62)', () => {
    it('fast copy refuses a range over its limit', async () => {
      const ctx = setup();
      Object.assign(ctx.video, { duration: 1200, seekable: new Ranges([[0, 1200]]) });
      const { bar } = open(ctx);
      await tick();
      bar.cb.onRangeChange({ start: 0, end: 700 }, 'end', 'drag');
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'warn', message: expect.stringMatching(/^noticeTooLong:/) });
      expect(ctx.clip).not.toHaveBeenCalled();
    });

    it('"Record it instead" on a range over 5 min keeps the range, says the limit and records nothing', async () => {
      const ctx = setup();
      Object.assign(ctx.video, { duration: 1200, seekable: new Ranges([[0, 1200]]) });
      ctx.clip.mockRejectedValueOnce(new ClipError('unsupported'));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onRangeChange({ start: 0, end: 400 }, 'end', 'commit');
      expect(bar.model.range).toEqual({ start: 0, end: 400 });
      bar.cb.onSave();
      await tick(10);
      bar.cb.onAction('record-instead');
      await tick(10);
      expect(bar.model.range).toEqual({ start: 0, end: 400 });
      expect(bar.model).toMatchObject({ mode: 'record', maxClip: 300 });
      expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'warn', message: expect.stringMatching(/^noticeTooLong:/) });
      bar.cb.onSave();
      await tick(10);
      expect(ctx.record).not.toHaveBeenCalled();
      // The user shortens it; then Save records exactly that range.
      bar.cb.onRangeChange({ start: 0, end: 300 }, 'end', 'commit');
      bar.cb.onSave();
      await tick(10);
      expect(ctx.record).toHaveBeenCalledWith(ctx.video, { start: 0, end: 300 }, expect.anything());
    });
  });

  it('reports busy only while a save runs (the picker will not replace a busy bar, #13)', async () => {
    const ctx = setup();
    let finish!: () => void;
    ctx.clip.mockImplementation(
      () => new Promise((r) => (finish = () => r({ blob: new Blob(['x']), mime: 'video/mp4', info: {} as never }))),
    );
    const { handle, bar } = open(ctx);
    await tick();
    expect(handle.busy).toBe(false);
    bar.cb.onSave();
    await tick();
    expect(handle.busy).toBe(true);
    finish();
    await tick(10);
    expect(handle.busy).toBe(false);
  });
});

describe('a live section must lie in the playlist as read at Save', () => {
  // The rolling fixture's shape: the player's window reaches back to 0, but its playlist lists only the last
  // four 5 s segments, so playlist time 0 is player time 39.9675 and the playlist ends at the window's edge.
  const url = 'https://cdn.test/live/index.m3u8';
  const EDGE = 59.9675;
  const list = (first: number, count = 4): string =>
    `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${first}\n` + Array.from({ length: count }, (_, i) => `#EXTINF:5,\n${first + i}.ts\n`).join('');
  const OFFSET = EDGE - 20;

  /** A rolling stream whose playlist fetches wait while `hold` is set. */
  function rolling(): { ctx: Ctx; lists: Record<string, string>; hold: { on: boolean; release: () => void; during?: () => void } } {
    const lists: Record<string, string> = { [url]: list(10) };
    const serve = playlists(lists);
    let waiting: (() => void)[] = [];
    const hold = {
      on: false,
      release: () => {
        const w = waiting;
        waiting = [];
        w.forEach((f) => f());
      },
      during: undefined as (() => void) | undefined,
    };
    const fetchText = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const during = hold.during;
      hold.during = undefined;
      during?.();
      if (hold.on) await new Promise<void>((r) => waiting.push(r));
      return serve(input, init);
    }) as typeof fetch;
    const ctx = setup({ fetchText });
    Object.assign(ctx.video, { currentSrc: url, duration: Infinity, seekable: new Ranges([[0, EDGE]]) });
    ctx.video.currentTime = 50;
    return { ctx, lists, hold };
  }

  async function saveRange(bar: FakeBar, start: number, end: number): Promise<void> {
    bar.cb.onRangeChange({ start, end }, 'both', 'commit');
    bar.cb.onSave();
    await tick(30);
  }

  it('refuses 35–45, which starts five seconds before the playlist, with no download and no success', async () => {
    const { ctx } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    await saveRange(bar, 35, 45);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(ctx.saveBlob).not.toHaveBeenCalled();
    expect(ctx.extClip).not.toHaveBeenCalled();
    expect(bar.states.some((s) => s.kind === 'saved')).toBe(false);
    expect(bar.model.state).toEqual({
      kind: 'notice',
      tone: 'warn',
      message: 'noticeLiveMoved',
      actions: [{ id: 'retry', label: 'actionRetry', primary: true }],
    });
    // The choice is kept for the user to move.
    expect(bar.model.range).toEqual({ start: 35, end: 45 });
  });

  it.each([
    [40, 50],
    [41, 48],
  ])('copies %d–%d, inside the playlist, as chosen and anchored on its last segment', async (start, end) => {
    const { ctx } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    await saveRange(bar, start, end);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
    const req = ctx.clip.mock.calls[0]![0];
    expect(req.start).toBeCloseTo(start - OFFSET, 9);
    expect(req.end).toBeCloseTo(end - OFFSET, 9);
    expect(req.end - req.start).toBeCloseTo(end - start, 9);
    // Segments 10–13 end at 20, where segment 14 starts.
    expect(req.anchor).toEqual({ sequence: 14, time: 20 });
    expect(bar.model.state).toMatchObject({ kind: 'saved' });
  });

  it('rounds away only float error at the start: a millisecond before the playlist is refused', async () => {
    const { ctx } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    // Half the tolerance early: float error, read as the first frame.
    await saveRange(bar, OFFSET - 0.0005, OFFSET + 10);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
    expect(ctx.clip.mock.calls[0]![0].start).toBe(0);
    // Twice the tolerance early: a real loss, refused.
    await saveRange(bar, OFFSET - 0.002, OFFSET + 10);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeLiveMoved' });
  });

  it('refuses an end the playlist no longer reaches when the player’s window shrinks during the read', async () => {
    const { ctx, hold } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    // The player reloads and its edge falls back to 47 while Save reads the playlist, which still ends there.
    hold.during = () => {
      ctx.video.seekable = new Ranges([[0, 47]]);
    };
    await saveRange(bar, 41, 48);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeLiveMoved' });
  });

  it('saves the range of the click, not one moved while the playlist was read', async () => {
    const { ctx, hold } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    bar.cb.onRangeChange({ start: 41, end: 48 }, 'both', 'commit');
    hold.on = true;
    bar.cb.onSave();
    await tick(10);
    // Something moves the bar's range while the read is out.
    bar.cb.onRangeChange({ start: 45, end: 55 }, 'both', 'commit');
    hold.on = false;
    hold.release();
    await tick(30);
    const req = ctx.clip.mock.calls[0]![0];
    expect(req.start).toBeCloseTo(41 - OFFSET, 9);
    expect(req.end).toBeCloseTo(48 - OFFSET, 9);
    expect(bar.model.state).toMatchObject({ kind: 'saved', filename: 'clip-my-show-0m41s-0m48s.mp4' });
  });

  it('cancel while the playlist is re-read copies nothing and says cancelled', async () => {
    const { ctx, hold } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    bar.cb.onRangeChange({ start: 41, end: 48 }, 'both', 'commit');
    hold.on = true;
    bar.cb.onSave();
    await tick(10);
    bar.cb.onCancel();
    hold.on = false;
    hold.release();
    await tick(30);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(ctx.saveBlob).not.toHaveBeenCalled();
    expect(bar.model.state).toEqual({ kind: 'notice', tone: 'info', message: 'noticeCancelled', actions: [] });
  });

  it('a live stream whose playlist was never read refuses the copy rather than cut player time', async () => {
    const { ctx, lists } = rolling();
    delete lists[url];
    const { bar } = open(ctx);
    await tick(20);
    // Detection and the read at Save both fail: there is no playlist time to cut in.
    await saveRange(bar, 41, 48);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'error', message: 'noticeNetwork' });
    // An empty playlist, with no read to fall back on, cannot be checked either.
    lists[url] = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n';
    bar.cb.onAction('retry');
    await tick(30);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeQualityUnchecked' });
    expect(bar.model.range).toEqual({ start: 41, end: 48 });
    lists[url] = list(10);
    bar.cb.onAction('retry');
    await tick(30);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
    expect(bar.model.state).toMatchObject({ kind: 'saved' });
  });
});
