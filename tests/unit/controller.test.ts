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
  type QueueJob,
  type Saved,
  type SaveQueue,
  type MomentsnipEngine,
} from '../../src/shared/contracts';
import type { ControllerDeps } from '../../src/content/deps';
import { readHls } from '../../src/detect/hls-probe';

vi.mock('../../src/shared/i18n', () => ({
  keepWords: () => {},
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

/** Players that another one is laid over or took the place of: jsdom has no layout to find them by. */
const covered: unknown[] = [];
vi.mock('../../src/content/videos', async (original) => {
  const real = await original<typeof import('../../src/content/videos')>();
  return { ...real, replaced: (v: HTMLVideoElement) => covered.includes(v) };
});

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
  parentElement: HTMLElement | null = null;
  closest(selector: string) { return this.parentElement?.closest(selector) ?? null; }
  getRootNode() { return this.ownerDocument; }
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

const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));

const tick = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

interface Ctx {
  video: FakeVideo;
  deps: ControllerDeps;
  clip: ReturnType<typeof vi.fn<(req: EngineRequest, opts?: EngineRunOptions) => Promise<{ blob: Blob; mime: 'video/mp4'; info: never }>>>;
  saveBlob: ReturnType<typeof vi.fn<ControllerDeps['saveBlob']>>;
  extClip: ReturnType<typeof vi.fn<ControllerDeps['extClip']>>;
  openHandoff: ReturnType<typeof vi.fn<() => void>>;
}

function setup(opts: { allSites?: boolean; handoffUrl?: string; host?: string; fetchText?: typeof fetch } = {}): Ctx {
  const video = new FakeVideo();
  const result = { blob: new Blob(['x'], { type: 'video/mp4' }), mime: 'video/mp4' as const, info: {} as never };
  const clip = vi.fn(async (_req: EngineRequest, _opts?: EngineRunOptions) => result);
  // The engine reads the playlists: the bar has no reader of its own.
  const engine: MomentsnipEngine = { clip, readHls };
  const saveBlob = vi.fn<ControllerDeps['saveBlob']>(async () => undefined);
  const extClip = vi.fn<ControllerDeps['extClip']>(async (_r, filename) => ({ filename, info: {} as never }));
  const openHandoff = vi.fn<() => void>();
  const deps: ControllerDeps = {
    getEngine: async () => engine,
    registry: async () => [],
    status: async () => ({ allSites: opts.allSites ?? false, settings: { handoffUrl: opts.handoffUrl ?? '' } }),
    extClip,
    openHandoff,
    saveBlob,
    pageTitle: () => 'My Show',
    hostname: () => opts.host ?? 'site.test',
    ...(opts.fetchText ? { fetchText: opts.fetchText } : {}),
  };
  return { video, deps, clip, saveBlob, extClip, openHandoff };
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
  covered.length = 0;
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

  it('still opens settings from a stop, and nothing else', async () => {
    const sendMessage = vi.fn(async () => ({ ok: true }));
    (globalThis as { chrome?: unknown }).chrome = { runtime: { sendMessage }, extension: { inIncognitoContext: true } };
    const ctx = setup();
    ctx.video.mediaKeys = {};
    const { bar } = open(ctx);
    await tick();
    bar.cb.onAction('open-settings');
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'pc/open-settings' });
    bar.cb.onAction('retry');
    bar.cb.onAction('continue-full-download');
    await tick();
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm' });
  });

  it('waits for the original clock when a full-size Twitch overlay interrupts the archive', async () => {
    const ctx = setup();
    const player = document.createElement('div');
    player.dataset.aTarget = 'video-ref';
    ctx.video.parentElement = player;
    ctx.video.duration = 33077.044;
    ctx.video.seekable = new Ranges([[0, ctx.video.duration]]);
    const { bar } = open(ctx);
    await tick();
    player.innerHTML = '<div data-a-target="ax-overlay"><video></video></div>';
    const other = player.querySelector('video')!;
    Object.defineProperty(other, 'getClientRects', {value: () => [new DOMRect(0, 0, 640, 360)]});
    bar.cb.onSave();
    await tick();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeWaitForMain' });
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(ctx.video.seeks).toHaveLength(0);
    const range = { ...bar.model.range };
    ctx.video.playTo(5);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeWaitForMain' });
    other.remove();
    ctx.video.playTo(6);
    await tick();
    expect(bar.model.state.kind).toBe('ready');
    expect(bar.model.range).toEqual(range);
    expect(ctx.clip).not.toHaveBeenCalled();
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).toHaveBeenCalledOnce();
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

  describe('a player fed by a DASH manifest', () => {
    const MPD = 'https://cdn.test/movie.mpd';
    const PROBE = { url: MPD, isMaster: true, live: false, heights: [1080, 720], protected: false, segments: [0, 60, 120], duration: 120, endSequence: 0 };
    const dash = (found: Partial<typeof PROBE> | null | Error) => {
      const ctx = setup();
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [
        { url: MPD, kind: 'dash', from: 'registry', score: 1 },
        { url: 'https://cdn.test/rendition_0.mp4', kind: 'mp4', from: 'registry', score: 2 },
      ];
      const findDash = vi.fn(async () => {
        if (found instanceof Error) throw found;
        return found && { ...PROBE, ...found };
      });
      ctx.deps.getEngine = async () => ({ clip: ctx.clip, readHls, findDash });
      return { ...ctx, findDash };
    };

    it('copies from its manifest, with its heights and segment marks', async () => {
      const ctx = dash({});
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model).toMatchObject({ mode: 'fast', modeDetail: 'modeDetailJoin:DASH,qualityHeight:1080', heights: [1080, 720] });
      expect(bar.model.marks.segments).toEqual([0, 60, 120]);
      bar.cb.onSave();
      await tick(20);
      expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ url: MPD, kind: 'dash', start: 45, end: 75 });
    });

    it('stops at a protected one: it is never copied', async () => {
      const ctx = dash({ protected: true });
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'drm' });
    });

    it.each([['no manifest fits', null], ['reading it fails', new Error('x')]])('copies nothing when %s', async (_, found) => {
      const ctx = dash(found);
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.mode).toBe('none');
    });

    it('copies nothing when another player here is as long: the manifest could be that one’s', async () => {
      const ctx = dash({});
      const other = document.createElement('video');
      Object.defineProperties(other, { currentSrc: { value: 'blob:https://site.test/2' }, duration: { value: 120 }, readyState: { value: 4 } });
      document.body.append(other);
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.mode).toBe('none');
      other.remove();
    });

    it('is not looked for while the player is live', async () => {
      const store = dash({});
      store.video.duration = Infinity;
      open(store);
      await tick(20);
      expect(store.findDash).not.toHaveBeenCalled();
    });

    it('is not looked for on a feed', async () => {
      const feed = dash({});
      feed.deps.hostname = () => 'www.instagram.com';
      open(feed);
      await tick(20);
      expect(feed.findDash).not.toHaveBeenCalled();
    });
  });

  it.each(['m4v', 'mp4'])('refuses a DASH player instead of copying an observed .%s fragment', async (suffix) => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.deps.registry = async () => [
      { url: 'https://cdn.test/movie.mpd', kind: 'dash', from: 'registry', score: 1 },
      { url: 'https://cdn.test/rendition_0.' + suffix, kind: 'mp4', from: 'registry', score: 2 },
    ];
    const { bar } = open(ctx);
    await tick();
    expect(bar.model.mode).toBe('none');
    bar.cb.onSave();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state.kind).toBe('notice');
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
  });

  it.each(['x.com','mobile.twitter.com','www.tiktok.com','www.instagram.com','www.reddit.com'])(
    'does not copy another post from request history on %s', async host => {
      const ctx = setup({ host, allSites: true });
      ctx.video.currentSrc = 'blob:https://' + host + '/selected';
      ctx.deps.registry = async () => [{ url: 'https://cdn.test/other.m3u8', kind: 'hls', from: 'registry', score: 1 }];
      const { bar } = open(ctx);
      await tick();
      expect(bar.model.mode).toBe('none');
      expect(ctx.clip).not.toHaveBeenCalled();
    },
  );

  it('dismisses the X selection only when the player has fully scrolled away', async () => {
    const ctx = setup({ host: 'x.com' });
    const box = ctx.video.getBoundingClientRect();
    const rect = vi.spyOn(ctx.video, 'getBoundingClientRect');
    const { bar } = open(ctx);
    const move = async (bottom: number) => {
      rect.mockReturnValue({ ...box, top: bottom - box.height, bottom });
      window.dispatchEvent(new Event('scroll'));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await tick();
    };
    await move(40);
    expect(bar.destroyed).toBe(false);
    await move(-1);
    expect(bar.destroyed).toBe(true);
    expect(ctx.clip).not.toHaveBeenCalled();
  });

  it('never copies a request that may be another X post, and keeps the exact chosen times', async () => {
    const ctx = setup({ host: 'x.com', allSites: true });
    ctx.video.currentSrc = 'blob:https://x.com/selected';
    ctx.deps.registry = async () => [{ url: 'https://video-cdn.test/possibly-other-post.mp4', kind: 'mp4', from: 'registry', score: 1 }];
    const { bar } = open(ctx);
    await tick(10);

    expect(bar.model.mode).toBe('none');
    bar.cb.onRangeChange({ start: 22.7, end: 40.8 }, 'end', 'commit');
    bar.cb.onSave();
    await tick(20);

    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeAmbiguousSource' });
    expect(bar.model.range).toEqual({ start: 22.7, end: 40.8 });
  });

  it('says so when nothing fetchable is found, and where to turn on Work on all sites', async () => {
    for (const allSites of [false, true]) {
      const ctx = setup({ allSites });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      const { bar, handle } = open(ctx);
      // Not before the search is over.
      expect(bar.model.state.kind).toBe('ready');
      await tick(20);
      expect(bar.model).toMatchObject({ mode: 'none', modeDetail: '', maxClip: 600 });
      expect(bar.model.state).toEqual({
        kind: 'notice',
        tone: 'warn',
        message: allSites ? 'noticeNoSource' : 'noticeNoSourceSettings',
        actions: allSites
          ? [{ id: 'retry', label: 'actionRetry', primary: true }]
          : [{ id: 'open-settings', label: 'actionSettings', primary: true }, { id: 'retry', label: 'actionRetry' }],
      });
      handle.close();
      await handle.closed;
    }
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
    await tick(20);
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
    vi.advanceTimersByTime(210);
    expect(ctx.video.seeks).toEqual([10, 12]);
    ctx.video.dispatchEvent(new Event('seeked'));
    bar.cb.onRangeChange({ start: 12.04, end: 75 }, 'start', 'commit');
    expect(bar.model.range).toEqual({ start: 12.04, end: 75 });
    expect(ctx.video.seeks).toEqual([10, 12, 12.04]);
  });

  it('rests between the seeks of a drag, longer after a slow one, and not at all when the handle is let go', async () => {
    const ctx = setup();
    ctx.video.autoSeeked = false;
    const { bar } = open(ctx);
    await tick();
    const drag = (start: number) => bar.cb.onRangeChange({ start, end: 75 }, 'start', 'drag');
    drag(10);
    // A film that takes 400 ms to show a frame gets 600 ms to itself.
    vi.advanceTimersByTime(400);
    drag(11);
    ctx.video.dispatchEvent(new Event('seeked'));
    for (const at of [12, 13, 14]) {
      vi.advanceTimersByTime(190);
      drag(at);
    }
    expect(ctx.video.seeks).toEqual([10]);
    vi.advanceTimersByTime(40);
    expect(ctx.video.seeks).toEqual([10, 14]);
    ctx.video.dispatchEvent(new Event('seeked'));
    drag(15);
    expect(ctx.video.seeks).toEqual([10, 14]);
    bar.cb.onRangeChange({ start: 16, end: 75 }, 'start', 'commit');
    expect(ctx.video.seeks).toEqual([10, 14, 16]);
    ctx.video.dispatchEvent(new Event('seeked'));
    vi.advanceTimersByTime(1000);
    expect(ctx.video.seeks).toEqual([10, 14, 16]);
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

  it('keeps the end stop when the player resumes before the interrupted play promise rejects', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    const resume = ctx.video.play.bind(ctx.video);
    vi.spyOn(ctx.video, 'play').mockImplementationOnce(() => {
      void resume();
      ctx.video.pause();
      void resume();
      return Promise.reject(new DOMException('Interrupted by pause', 'AbortError'));
    });
    bar.cb.onPlaySelection();
    await tick();
    expect(bar.model.playingSelection).toBe(true);
    ctx.video.playTo(75.01);
    expect(ctx.video.paused).toBe(true);
    expect(bar.model.playingSelection).toBe(false);
  });

  it('clears the selection state when play fails and the video stays paused', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    vi.spyOn(ctx.video, 'play').mockRejectedValueOnce(new DOMException('Blocked', 'NotAllowedError'));
    bar.cb.onPlaySelection();
    await tick();
    expect(ctx.video.paused).toBe(true);
    expect(bar.model.playingSelection).toBe(false);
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

  it('copies nothing when the probe fails, and never probes the same source twice', async () => {
    const calls: Call[] = [];
    const ctx = setup({ fetchText: server(calls, () => Promise.reject(new TypeError('Failed to fetch'))) });
    ctx.video.currentSrc = 'https://cdn.test/media/333';
    const { bar, handle } = open(ctx);
    await tick(20);
    expect(bar.model.mode).toBe('none');
    handle.close();
    const again = open(ctx);
    await tick(20);
    expect(again.bar.model.mode).toBe('none');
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

  it('does not take a DASH answer for a file', async () => {
    const calls: Call[] = [];
    const ctx = setup({ fetchText: server(calls, () => typed('application/dash+xml')) });
    ctx.video.currentSrc = 'https://cdn.test/media/444';
    const { bar } = open(ctx);
    await tick(20);
    expect(calls).toHaveLength(1);
    expect(bar.model.mode).toBe('none');
  });

  it('never probes a blob: source', async () => {
    const calls: Call[] = [];
    const ctx = setup({ fetchText: server(calls, () => typed('video/mp4')) });
    ctx.video.currentSrc = 'blob:https://site.test/9';
    const { bar } = open(ctx);
    await tick(20);
    expect(calls).toHaveLength(0);
    expect(bar.model.mode).toBe('none');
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
    expect(bar.states).toContainEqual({ kind: 'saving', fraction: 0.5, free: false });
    expect(ctx.saveBlob).toHaveBeenCalledWith(expect.any(Blob), 'clip-my-show-0m45s-1m15s.mp4');
    expect(bar.model.state).toEqual({ kind: 'saved', filename: 'clip-my-show-0m45s-1m15s.mp4', actions: [] });
  });

  describe('with the page\'s list of saves', () => {
    /** Copies end when the test says so, in the order they were asked for. */
    const queued = () => {
      const ctx = setup();
      const jobs: { job: QueueJob; end(saved?: Saved): void; fail(e: Error): void }[] = [];
      const queue: SaveQueue = {
        add: vi.fn((job: QueueJob) => new Promise<Saved>((resolve, reject) => {
          jobs.push({ job, end: (s) => resolve(s ?? { filename: job.name }), fail: reject });
          job.ctrl.signal.addEventListener('abort', () => reject(new ClipError('cancelled')));
          job.onProgress(jobs.length > 1 ? -1 : 0);
        })),
      };
      ctx.deps.getEngine = async () => ({ clip: ctx.clip, readHls, queue });
      return { ctx, jobs, queue };
    };

    it('moving the section sets the copy aside and leaves its file alone', async () => {
      const { ctx, jobs, queue } = queued();
      const { bar, handle } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(jobs[0]!.job).toMatchObject({ name: 'clip-my-show-0m45s-1m15s.mp4', seconds: 30 });
      expect(jobs[0]!.job.shown()).toBe(true);
      expect(bar.model.state).toEqual({ kind: 'saving', fraction: 0, free: true });
      bar.cb.onRangeChange({ start: 80, end: 100 }, 'move' as never, 'commit');
      expect(bar.model.state).toEqual({ kind: 'ready' });
      expect(jobs[0]!.job.ctrl.signal.aborted).toBe(false);
      expect(jobs[0]!.job.shown()).toBe(false);
      queue.onSize!(1);
      expect(bar.model.waiting).toBe(1);

      // The next one waits in line, and only it is the bar's.
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toEqual({ kind: 'saving', fraction: -1, free: true });
      jobs[0]!.job.onProgress(.9);
      jobs[0]!.end();
      await tick(10);
      expect(bar.model.state).toEqual({ kind: 'saving', fraction: -1, free: true });
      jobs[1]!.end();
      await tick(10);
      expect(bar.model.state).toMatchObject({ kind: 'saved', filename: jobs[1]!.job.name });
      expect(handle.busy).toBe(false);
    });

    it('a copy set aside that fails says nothing on the bar', async () => {
      const { ctx, jobs } = queued();
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      bar.cb.onRangeChange({ start: 80, end: 100 }, 'end', 'commit');
      jobs[0]!.fail(new ClipError('network'));
      await tick(10);
      expect(bar.model.state).toEqual({ kind: 'ready' });
    });

    it('opening another video or closing the bar: only a copy that was set aside goes on', async () => {
      const { ctx, jobs } = queued();
      const { bar, handle } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(handle.busy).toBe(false);
      handle.close();
      expect(jobs[0]!.job.ctrl.signal.aborted).toBe(false);

      const again = open(ctx);
      await tick();
      again.bar.cb.onSave();
      await tick(10);
      again.handle.close();
      expect(jobs[1]!.job.ctrl.signal.aborted).toBe(true);
    });

    it('Close and Esc leave the copy the bar shows going', async () => {
      const { ctx, jobs } = queued();
      const { bar, handle } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      bar.cb.onClose();
      await handle.closed;
      expect(jobs[0]!.job.ctrl.signal.aborted).toBe(false);
      expect(jobs[0]!.job.shown()).toBe(false);
    });

    describe('a note about the file', () => {
      /** The bar says it: `keep` is how the bar hands it on. */
      const noted = async (live = false) => {
        const { ctx, jobs } = queued();
        if (live) ctx.video.duration = Infinity;
        const { bar, handle } = open(ctx);
        await tick();
        bar.cb.onSave();
        await tick(10);
        const keep = vi.fn();
        const end = async () => {
          jobs[0]!.end({ filename: 'a.mp4', note: 'one', keep });
          await tick(10);
        };
        return { ctx, bar, handle, keep, end, job: jobs[0]!.job };
      };

      it.each([false, true])('is handed on when the page takes the player away (live: %s)', async (live) => {
        const { ctx, handle, keep, end, job } = await noted(live);
        expect(!!job.now).toBe(live);
        await end();
        expect(keep).not.toHaveBeenCalled();
        ctx.video.isConnected = false;
        ctx.video.width = 0;
        window.dispatchEvent(new Event('resize'));
        await frame();
        await handle.closed;
        expect(keep.mock.calls).toEqual([[undefined]]);
      });

      it('is handed on when the player loads something else, or the next save starts', async () => {
        const next = await noted();
        await next.end();
        next.ctx.video.currentSrc = 'https://cdn.test/next.mp4';
        next.ctx.video.dispatchEvent(new Event('loadstart'));
        await tick(10);
        expect(next.keep).toHaveBeenCalledWith(undefined);

        const again = await noted();
        await again.end();
        again.bar.cb.onSave();
        await tick(10);
        expect(again.keep).toHaveBeenCalledWith(undefined);
      });

      it('is handed on when the bar no longer follows the save that ends', async () => {
        const { bar, keep, end } = await noted();
        bar.cb.onRangeChange({ start: 80, end: 100 }, 'move' as never, 'commit');
        await end();
        expect(bar.model.state).toEqual({ kind: 'ready' });
        expect(keep).toHaveBeenCalledWith();
      });

      it('Close says that a person closed the bar', async () => {
        const { bar, handle, keep, end } = await noted();
        await end();
        bar.cb.onClose();
        await handle.closed;
        expect(keep.mock.calls).toEqual([[true]]);
      });
    });

    it('Cancel ends the copy the bar shows', async () => {
      const { ctx, jobs } = queued();
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      bar.cb.onCancel();
      await tick(10);
      expect(jobs[0]!.job.ctrl.signal.aborted).toBe(true);
      expect(bar.model.state.kind).not.toBe('saving');
    });
  });

  it.runIf(__PC_HANDOFF__)('offers the hand-off only when a Tiltup address is set', async () => {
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

  it('looks again at Save when nothing was found, and keeps the chosen range', async () => {
    const ctx = setup({ allSites: true });
    ctx.video.currentSrc = 'blob:https://site.test/1';
    const { bar } = open(ctx);
    await tick(20);
    bar.cb.onRangeChange({ start: 10, end: 20 }, 'end', 'commit');
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeNoSource' });
    // The player asks for its file after the bar opened.
    ctx.deps.registry = async () => [{ url: 'https://cdn.test/late.mp4', kind: 'mp4', from: 'registry', score: 9 }];
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ url: 'https://cdn.test/late.mp4', start: 10, end: 20 });
    expect(bar.model.state.kind).toBe('saved');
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
    // All-sites is off (#46).
    ['cors', { tone: 'warn', message: 'noticeCorsAllSitesOnly', actions: [{ id: 'open-settings', label: 'actionSettings', primary: true }] }],
    ['refused', { tone: 'error', message: 'noticeRefused', actions: [{ id: 'retry', label: 'actionRetry', primary: true }] }],
    ['stale', { tone: 'error', message: 'noticeStale', actions: [{ id: 'reload', label: 'actionReload', primary: true }] }],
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
    ['unsupported', { tone: 'warn', message: 'noticeUnsupported', actions: [] }],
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
      // The worker knows how long the file was that the player opened, and the page does not.
      { url: 'https://cdn.test/show.mp4', kind: 'mp4', start: 45, end: 75, direct: true },
      'clip-my-show-0m45s-1m15s.mp4',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(ctx.saveBlob).not.toHaveBeenCalled();
    // chrome.downloads reported the file complete, so the bar may say it is saved.
    expect(bar.model.state).toMatchObject({ kind: 'saved', filename: 'clip-my-show-0m45s-1m15s.mp4', confirmed: true });
  });

  it('says how much from before the start a file still holds, and nothing when it starts on the chosen frame', async () => {
    const file = (info: object) => ({ blob: new Blob(['x']), mime: 'video/mp4' as const, info: info as never });
    for (const allSites of [false, true]) {
      const ctx = setup({ allSites });
      const { bar } = open(ctx);
      await tick();
      const save = async (info: object) => {
        if (allSites) {
          ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
          ctx.extClip.mockResolvedValueOnce({ filename: 'a.mp4', info: info as never });
        } else ctx.clip.mockResolvedValueOnce(file(info));
        bar.cb.onSave();
        await tick(10);
        return bar.model.state as { kind: string; note?: string };
      };
      const late = await save({ lead: 4.32 });
      expect(late.kind).toBe('saved');
      expect(late.note).toContain('savedLead');
      expect(late.note).toContain('4.4');
      for (const exact of [{ exact: 'encoded' }, { exact: 'copy', lead: 0.05 }, { lead: 0 }]) {
        expect(await save(exact)).toMatchObject({ kind: 'saved' });
        expect((bar.model.state as { note?: string }).note).toBeUndefined();
      }
    }
  });

  it('names an ad stitched into the section', async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('unsupported', ENGINE_MSG.mixedParts));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeMixedParts', actions: [] });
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

  it.each([
    ['a player that was heard, in a file without sound', ENGINE_MSG.noSound, 'noticeNoSound'],
    ['a file that is not as long as the video', ENGINE_MSG.otherLength, 'noticeAmbiguousSource'],
  ])('names %s', async (_, message, sentence) => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('unsupported', message));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(ctx.saveBlob).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: sentence });
  });

  it('never offers a retry for a download Chrome stopped reporting: the file may be there already', async () => {
    const ctx = setup();
    ctx.clip.mockRejectedValueOnce(new ClipError('unknown', 'noticeSaveUnconfirmed'));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state).toEqual({ kind: 'notice', tone: 'error', message: 'noticeSaveUnconfirmed', actions: [] });
  });
});

describe('source change', () => {
  it('drops a running live copy, says so and re-detects', async () => {
    const ctx = setup();
    ctx.video.duration = Infinity;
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
    expect(bar.model.state).toEqual({ kind: 'notice', tone: 'info', message: 'stopInterrupted', actions: [] });
    ctx.video.duration = 200;
    ctx.video.currentTime = 100;
    ctx.video.dispatchEvent(new Event('durationchange'));
    await tick(10);
    expect(bar.model.windowEnd).toBe(200);
    expect(bar.model.range).toEqual({ start: 85, end: 115 });
  });

  /** A copy the test ends by hand. */
  const held = (ctx: Ctx) => {
    let signal: AbortSignal | undefined;
    let done!: () => void;
    let fail!: (e: Error) => void;
    ctx.clip.mockImplementationOnce((_r, o) => {
      signal = o?.signal;
      return new Promise((resolve, reject) => {
        done = () => resolve({ blob: new Blob(['x'], { type: 'video/mp4' }), mime: 'video/mp4', info: {} as never });
        fail = reject;
      });
    });
    return { done: () => done(), fail: (e: Error) => fail(e), aborted: () => signal?.aborted };
  };
  const swap = (ctx: Ctx): void => {
    ctx.video.currentSrc = 'https://cdn.test/next-episode.mp4';
    ctx.video.duration = 200;
    ctx.video.dispatchEvent(new Event('emptied'));
  };

  it('finishes the copy of a finished video when the player moves on, under the name it had', async () => {
    const ctx = setup();
    const copy = held(ctx);
    let name = 'Episode 1';
    ctx.deps.pageTitle = () => name;
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    name = 'Episode 2';
    swap(ctx);
    await tick(10);
    expect(copy.aborted()).toBe(false);
    expect(bar.model.state.kind).toBe('saving');
    copy.done();
    await tick(20);
    expect(ctx.saveBlob).toHaveBeenCalledOnce();
    expect(ctx.saveBlob.mock.calls[0]![1]).toContain('episode-1-');
    expect(bar.model.state.kind).toBe('saved');
    // The next click is about the video now on screen.
    expect(bar.model.windowEnd).toBe(200);
  });

  it('says a copy was interrupted when it fails after the player moved on', async () => {
    const ctx = setup();
    const copy = held(ctx);
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    swap(ctx);
    copy.fail(new ClipError('unsupported'));
    await tick(20);
    expect(ctx.saveBlob).not.toHaveBeenCalled();
    expect(bar.model.state).toEqual({ kind: 'notice', tone: 'info', message: 'stopInterrupted', actions: [] });
    expect(bar.model.windowEnd).toBe(200);
  });

  it('saves the copy when the page removes the player, then closes', async () => {
    const ctx = setup();
    const copy = held(ctx);
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    ctx.video.isConnected = false;
    ctx.video.width = 0;
    window.dispatchEvent(new Event('resize'));
    await frame();
    await tick();
    expect(bar.model.state.kind).toBe('saving');
    expect(bar.destroyed).toBe(false);
    copy.done();
    await tick(20);
    expect(ctx.saveBlob).toHaveBeenCalledOnce();
    expect(bar.model.state.kind).toBe('saved');
  });
});

describe('another player in front', () => {
  it('asks before saving the hidden one, and saves it when told to', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    covered.push(ctx.video);
    bar.cb.onSave();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'warn', message: 'noticeBehind', actions: [{ id: 'retry', label: 'actionSaveAnyway' }] });
    bar.cb.onAction('retry');
    await tick(10);
    expect(ctx.clip).toHaveBeenCalledOnce();
    expect(ctx.saveBlob).toHaveBeenCalledOnce();
  });
});

describe('a bar closed by mistake', () => {
  const chosen = { start: 48, end: 71 };
  const closed = async (ctx: Ctx) => {
    const { handle, bar } = open(ctx);
    await tick();
    bar.cb.onRangeChange(chosen, 'end', 'commit');
    await tick();
    handle.close();
    await handle.closed;
  };

  it('comes back with the section it was left with', async () => {
    const ctx = setup();
    await closed(ctx);
    expect(open(ctx).bar.model.range).toEqual(chosen);
  });

  it('keeps it for the next press, which loads the script again', async () => {
    const ctx = setup();
    await closed(ctx);
    vi.resetModules();
    const again = await import('../../src/content/controller');
    const handle = again.openController(ctx.video as unknown as HTMLVideoElement, ctx.deps);
    expect(bars.at(-1)!.model.range).toEqual(chosen);
    handle.close();
  });

  it.each<[string, (ctx: Ctx) => void]>([
    ['another film', ({ video }) => void (video.currentSrc = 'https://cdn.test/next.mp4')],
    ['a place far from it', ({ video }) => video.userSeek(115)],
  ])('starts afresh at %s', async (_name, move) => {
    const ctx = setup();
    ctx.video.duration = 600;
    ctx.video.seekable = new Ranges([[0, 600]]);
    await closed(ctx);
    move(ctx);
    expect(open(ctx).bar.model.range).not.toEqual(chosen);
  });

  it('starts afresh once the section was saved', async () => {
    const ctx = setup();
    const { handle, bar } = open(ctx);
    await tick();
    bar.cb.onRangeChange(chosen, 'end', 'commit');
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state.kind).toBe('saved');
    handle.close();
    await handle.closed;
    expect(open(ctx).bar.model.range).not.toEqual(chosen);
  });
});

describe('Play selection on a looping player', () => {
  it('ends when the player starts over, instead of playing for ever', async () => {
    const ctx = setup();
    (ctx.video as unknown as { loop: boolean }).loop = true;
    const { bar } = open(ctx);
    await tick();
    bar.cb.onRangeChange({ start: 100, end: 120 }, 'end', 'commit');
    await tick(10);
    bar.cb.onPlaySelection();
    await tick(10);
    expect(ctx.video.paused).toBe(false);
    vi.advanceTimersByTime(5000);
    ctx.video.currentTime = 0;
    await tick(10);
    expect(ctx.video.paused).toBe(true);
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

  describe('a live stream whose player gives a length that grows (hls.js does)', () => {
    const url = 'https://cdn.test/live/index.m3u8';
    /** Five 4 s segments, the first of them number `first`. */
    const five = (first: number): string =>
      `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${first}\n` + [0, 1, 2, 3, 4].map((i) => `#EXTINF:4,\n${first + i}.ts\n`).join('');
    /** The player has read up to segment 9, which it puts at 40 s, and plays at 30. */
    const fed = (list: string, at = 30) => {
      const lists: Record<string, string> = { [url]: list };
      const ctx = setup({ fetchText: playlists(lists) });
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 0 }];
      Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 40, seekable: new Ranges([[0, 40]]) });
      ctx.video.currentTime = at;
      return { ctx, lists };
    };
    const grow = (video: FakeVideo, to: number) => {
      Object.assign(video, { duration: to, seekable: new Ranges([[0, to]]) });
      video.dispatchEvent(new Event('durationchange'));
    };

    it('offers what the playlist still holds, and copies in its time', async () => {
      const { ctx } = fed(five(5));
      const { bar } = open(ctx);
      await tick(30);
      expect(bar.model).toMatchObject({ mode: 'fast', state: { kind: 'ready' }, windowStart: 20, windowEnd: 40 });
      bar.cb.onRangeChange({ start: 24, end: 32 }, 'both', 'commit');
      bar.cb.onSave();
      await tick(30);
      expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ url, start: 4, end: 12, anchor: { sequence: 10, time: 20 } });
    });

    it('is not what a recording plays that is somewhere else than at its end', async () => {
      const { ctx } = fed(five(5), 3);
      const { bar } = open(ctx);
      await tick(30);
      expect(bar.model).toMatchObject({ mode: 'none', state: { message: 'noticeAmbiguousSource' } });
    });

    it('is picked by the parts it asked for when picture and sound have a playlist each', async () => {
      const { ctx, lists } = fed(five(5));
      const at = (f: string) => `https://cdn.test/live/${f}.m3u8`;
      lists[at('master')] = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="sound.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nindex.m3u8\n';
      lists[at('sound')] = five(5).replaceAll('.ts', '.aac');
      ctx.deps.registry = async () => ['master', 'index', 'sound'].map((f) => ({ url: at(f), kind: 'hls', from: 'registry', score: 0 }));
      const { bar } = open(ctx);
      await tick(40);
      expect(bar.model).toMatchObject({ mode: 'fast', windowStart: 20, windowEnd: 40 });
      bar.cb.onSave();
      await tick(30);
      expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ url: at('master') });
    });

    it('is noticed when its length grows past the playlist it had at first', async () => {
      const { ctx, lists } = fed(five(0), 5);
      grow(ctx.video, 20);
      const { bar } = open(ctx);
      await tick(30);
      expect(bar.model).toMatchObject({ mode: 'fast', windowStart: 0, windowEnd: 20 });
      lists[url] = five(1);
      grow(ctx.video, 24);
      await tick(30);
      expect(bar.model).toMatchObject({ mode: 'fast', windowStart: 4, windowEnd: 24 });
    });

    it('does not take a playlist that is a segment ahead of the player for the player\'s own edge', async () => {
      const { ctx, lists } = fed(five(5));
      const { bar } = open(ctx);
      await tick(30);
      // The edge moves on to segment 10: now the two agree.
      lists[url] = five(6);
      grow(ctx.video, 44);
      await tick(30);
      // Segment 11 is out, and the player has not asked for the playlist again.
      lists[url] = five(7);
      bar.cb.onRangeChange({ start: 32, end: 40 }, 'both', 'commit');
      bar.cb.onSave();
      await tick(30);
      // Segment 11 ends at 48 for the player, so its time 28 is the start of this read.
      expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ start: 4, end: 12, anchor: { sequence: 12, time: 20 } });
    });
  });

  it('lines a live window that stands still up with the player, whose clock starts before the first frame', async () => {
    const url = 'https://cdn.test/live/index.m3u8';
    const list = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:10,\na.ts\n#EXTINF:10,\nb.ts\n';
    const saved = async (text: string) => {
      const ctx = setup({ fetchText: playlists({ [url]: text }) });
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 0 }];
      // What hls.js measured: 0.1 s longer than the list says.
      Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 20.1, seekable: new Ranges([[0, 20.1]]) });
      ctx.video.currentTime = 10;
      const { bar } = open(ctx);
      await tick(30);
      bar.cb.onRangeChange({ start: 6, end: 12 }, 'both', 'commit');
      bar.cb.onSave();
      await tick(30);
      return ctx.clip.mock.calls[0]![0];
    };
    const still = await saved(list);
    expect(still.start).toBeCloseTo(5.9, 6);
    expect(still.end).toBeCloseTo(11.9, 6);
    // A recording is not moved, whatever length its player gives it.
    expect(await saved(list + '#EXT-X-ENDLIST\n')).toMatchObject({ start: 6, end: 12 });
  });

  describe('a video made of joined parts', () => {
    const url = 'https://cdn.test/show/index.m3u8';
    const setUp = (text: string, video: object) => {
      const ctx = setup({ fetchText: playlists({ [url]: text }) });
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 0 }];
      Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', ...video });
      return ctx;
    };
    const parts = '#EXTM3U\n#EXTINF:10,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:10,\nad.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:20,\nb.ts\n';

    it.each([
      ['a recording, after the join', parts + '#EXT-X-ENDLIST\n', { duration: 40, seekable: new Ranges([[0, 40]]) }, { start: 22, end: 30 }, true],
      ['a recording, before any join', parts + '#EXT-X-ENDLIST\n', { duration: 40, seekable: new Ranges([[0, 40]]) }, { start: 1, end: 9 }, false],
      ['a live stream, before the last join', parts, { duration: Infinity, seekable: new Ranges([[100, 140]]) }, { start: 102, end: 109 }, true],
      ['a live stream, after the last join', parts, { duration: Infinity, seekable: new Ranges([[100, 140]]) }, { start: 124, end: 130 }, false],
    ])('%s: says the start may be off exactly when it may', async (_, text, video, range, warned) => {
      const ctx = setUp(text, video);
      ctx.video.currentTime = range.start;
      const { bar } = open(ctx);
      await tick(30);
      bar.cb.onRangeChange(range, 'both', 'commit');
      bar.cb.onSave();
      await tick(30);
      if (warned) {
        expect(ctx.clip).not.toHaveBeenCalled();
        expect(bar.model.state).toMatchObject({ kind: 'notice', tone: 'warn', message: 'noticeJoined', actions: [{ id: 'retry', label: 'actionSaveAnyway' }] });
        bar.cb.onAction('retry');
        await tick(30);
      }
      expect(ctx.clip).toHaveBeenCalledTimes(1);
      expect(bar.model.state.kind).toBe('saved');
    });
  });

  it('refuses a video file on this computer in plain words, before Save', async () => {
    const ctx = setup({ allSites: true });
    ctx.video.currentSrc = 'file:///C:/videos/a.mp4';
    const { bar } = open(ctx);
    await tick(20);
    expect(bar.model).toMatchObject({ mode: 'none', state: { kind: 'notice', message: 'popupFileAccess' } });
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
    await tick(30);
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
    vi.advanceTimersByTime(1000);
    bar.cb.onSave();
    bar.cb.onAction('retry');
    await tick();
    ctx.video.duration = 200;
    ctx.video.dispatchEvent(new Event('durationchange'));
    answers[0]!();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    answers[1]!();
    await tick(20);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeNoSourceSettings' });
  });

  it('Save after the player took another file but before it said so copies nothing of either', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    // A busy page: 'emptied' comes while the old address still stands, 'loadstart' long after the new one.
    ctx.video.dispatchEvent(new Event('emptied'));
    ctx.video.currentSrc = 'https://cdn.test/next.mp4';
    bar.cb.onSave();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'stopInterrupted' });
    ctx.video.dispatchEvent(new Event('loadstart'));
    await tick(10);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'stopInterrupted' });
    // Pressed again, it asks. Only the answer is about the video on screen.
    vi.advanceTimersByTime(1000);
    bar.cb.onSave();
    await tick(10);
    expect(ctx.clip).not.toHaveBeenCalled();
    bar.cb.onAction('retry');
    await tick(10);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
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

    it('never copies a request that may be the other player\'s', async () => {
      const ctx = blobPlayer('https://cdn.test/b/movie.mp4');
      const { bar } = open(ctx);
      await tick(10);
      expect(bar.model.mode).toBe('none');
      other.remove();
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(10);
      expect(bar.model.mode).toBe('fast');
    });

    it('copies a playlist as long as the video, and never one of another length', async () => {
      Object.defineProperty(other, 'duration', { value: 90, configurable: true });
      const url = 'https://cdn.test/f/index.m3u8';
      const lists: Record<string, string> = { [url]: '#EXTM3U\n#EXTINF:60,\na.ts\n#EXTINF:60,\nb.ts\n#EXT-X-ENDLIST\n' };
      const ctx = setup({ fetchText: playlists(lists) });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 9 }];
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.mode).toBe('fast');
      lists[url] = '#EXTM3U\n#EXTINF:30,\na.ts\n#EXT-X-ENDLIST\n';
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(20);
      expect(bar.model.mode).toBe('none');
    });

    it('never copies a playlist as long as the video when the other player is as long too: its length cannot tell them apart', async () => {
      const url = 'https://cdn.test/f/index.m3u8';
      const lists: Record<string, string> = { [url]: '#EXTM3U\n#EXTINF:60,\na.ts\n#EXTINF:60,\nb.ts\n#EXT-X-ENDLIST\n' };
      const ctx = setup({ fetchText: playlists(lists) });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 9 }];
      Object.defineProperty(other, 'duration', { value: 120.5, configurable: true });
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.mode).toBe('none');
      Object.defineProperty(other, 'duration', { value: 90, configurable: true });
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(20);
      expect(bar.model.mode).toBe('fast');
    });

    it('refuses if a second player appears after detection but before Save', async () => {
      other.remove();
      const ctx = blobPlayer('https://cdn.test/movie.mp4');
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.mode).toBe('fast');
      document.body.appendChild(other);
      bar.cb.onSave();
      await tick(20);
      expect(ctx.clip).not.toHaveBeenCalled();
      expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeAmbiguousSource' });
      // Once it is gone, Try again saves.
      other.remove();
      bar.cb.onAction('retry');
      await tick(20);
      expect(ctx.clip).toHaveBeenCalledOnce();
    });

    it('checks competing players against the playlist duration, including late metadata', async () => {
      const url = 'https://cdn.test/f/index.m3u8';
      const ctx = setup({ fetchText: playlists({ [url]: '#EXTM3U\n#EXTINF:120.8,\na.ts\n#EXT-X-ENDLIST\n' }) });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url, kind: 'hls', from: 'registry', score: 9 }];
      Object.defineProperty(other, 'duration', { value: 90, configurable: true });
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.mode).toBe('fast');
      // Both players are within one second of 120.8, though 1.5 s apart.
      Object.defineProperty(other, 'duration', { value: 121.5, configurable: true });
      bar.cb.onSave();
      await tick(20);
      expect(ctx.clip).not.toHaveBeenCalled();
      expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeAmbiguousSource' });
      ctx.video.dispatchEvent(new Event('emptied'));
      await tick(20);
      expect(bar.model.mode).toBe('none');
    });

    it('still stops when that request is on a blocked host', async () => {
      const { bar } = open(blobPlayer('https://cdn.blocked.localhost/a.mp4'));
      await tick(10);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
    });
  });

  it('a video with nothing to copy leaves no trace on the next one (#17)', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    const { bar } = open(ctx);
    await tick(20);
    expect(bar.model.mode).toBe('none');
    ctx.video.currentSrc = 'https://cdn.test/lesson2.mp4';
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(20);
    expect(bar.model).toMatchObject({ mode: 'fast', maxClip: 600 });
    vi.advanceTimersByTime(1000);
    bar.cb.onRangeChange({ start: 2, end: 8 }, 'end', 'commit');
    bar.cb.onSave();
    await tick(10);
    expect(bar.model.state.kind).toBe('saved');
  });

  it('a Save meant for the video before the change does not save the next one', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    ctx.video.currentSrc = 'https://cdn.test/next-episode.mp4';
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(20);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeVideoChanged' });
    // The click was on its way when the feed moved on.
    vi.advanceTimersByTime(400);
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeVideoChanged' });
    vi.advanceTimersByTime(600);
    // However often it is pressed: only the button in the notice says that this is the one.
    for (let i = 0; i < 3; i++) bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeVideoChanged', actions: [{ id: 'retry', label: 'actionSaveAnyway' }] });
    bar.cb.onAction('retry');
    await tick(20);
    expect(ctx.clip).toHaveBeenCalledOnce();
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ url: 'https://cdn.test/next-episode.mp4' });
    // That was said of this one. The next one is asked about again.
    ctx.video.currentSrc = 'https://cdn.test/third.mp4';
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(20);
    vi.advanceTimersByTime(1000);
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).toHaveBeenCalledOnce();
  });

  it('a section chosen on the next video is the answer, one let go as it came is not', async () => {
    const ctx = setup();
    const { bar } = open(ctx);
    await tick();
    bar.cb.onRangeChange({ start: 1, end: 7 }, 'end', 'drag');
    ctx.video.currentSrc = 'https://cdn.test/next-episode.mp4';
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick(20);
    bar.cb.onRangeChange({ start: 1, end: 7 }, 'end', 'commit');
    vi.advanceTimersByTime(1000);
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).not.toHaveBeenCalled();
    bar.cb.onRangeChange({ start: 2, end: 8 }, 'end', 'commit');
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).toHaveBeenCalledOnce();
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ start: 2, end: 8 });
  });

  it('a video that changed while the last one was copied is asked about too, though that copy was saved', async () => {
    const ctx = setup();
    let done!: (v: unknown) => void;
    const made = ctx.clip.getMockImplementation()!;
    ctx.clip.mockImplementation((...a: unknown[]) => new Promise((resolve) => { done = () => resolve((made as any)(...a)); }));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick(20);
    ctx.video.currentSrc = 'https://cdn.test/next-episode.mp4';
    ctx.video.dispatchEvent(new Event('emptied'));
    await tick();
    done(0);
    await tick(20);
    expect(bar.model.state.kind).toBe('saved');
    vi.advanceTimersByTime(1000);
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).toHaveBeenCalledOnce();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeVideoChanged' });
  });

  it('explains a cancelled live save if the player disappears', async () => {
    const ctx = setup();
    ctx.video.duration = Infinity;
    ctx.clip.mockImplementation(() => new Promise(() => {}));
    const { bar } = open(ctx);
    await tick();
    bar.cb.onSave();
    await tick();
    ctx.video.isConnected = false;
    ctx.video.width = 0;
    window.dispatchEvent(new Event('resize'));
    await frame();
    await tick();
    expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'interrupted-player' });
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
    it('stops at open when the video itself plays from a blocked host', async () => {
      const ctx = setup();
      ctx.video.currentSrc = 'https://rr1.blocked.localhost./videoplayback?itag=18';
      const { bar } = open(ctx);
      await tick();
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
      bar.cb.onSave();
      await tick(10);
      expect(ctx.clip).not.toHaveBeenCalled();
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
      expect(ctx.clip).not.toHaveBeenCalled();
    });

    it('stops when the source moved to a blocked host', async () => {
      const ctx = setup();
      ctx.video.currentSrc = 'blob:https://site.test/1';
      const { bar } = open(ctx);
      await tick(10);
      ctx.video.currentSrc = 'https://blocked.localhost/b.mp4';
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
    });

    const master = 'https://cdn.test/a/master.m3u8';
    const listing = (variant: string): string => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\n${variant}\n`;

    it('never asks a blocked host for a rendition that an allowed playlist lists', async () => {
      const fetchText = vi.fn(playlists({ [master]: listing('https://cdn.blocked.localhost/index.m3u8') }));
      const ctx = setup({ fetchText });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [{ url: master, kind: 'hls', from: 'registry', score: 9 }];
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
      expect(fetchText.mock.calls.map(([u]) => String(u))).toEqual([master]);
    });

    it('does not read a playlist that was redirected to a blocked host, alone or among others', async () => {
      const cancel = vi.fn();
      const redirected = (async () => ({ ok: true, status: 200, url: 'https://cdn.blocked.localhost/index.m3u8', headers: new Headers(),
        body: { cancel: async () => cancel(), getReader: () => { throw new Error('read'); } } })) as unknown as typeof fetch;
      for (const urls of [[master], [master, 'https://cdn.test/b/master.m3u8']]) {
        cancel.mockClear();
        const ctx = setup({ fetchText: redirected });
        ctx.video.currentSrc = 'blob:https://site.test/1';
        ctx.deps.registry = async () => urls.map((url) => ({ url, kind: 'hls' as const, from: 'registry' as const, score: 9 }));
        const { bar } = open(ctx);
        await tick(20);
        expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
        expect(cancel).toHaveBeenCalledTimes(urls.length);
      }
    });

    it('stops when the page asked a blocked host too: that request may be this video\'s', async () => {
      const fetchText = vi.fn(playlists({}));
      const ctx = setup({ fetchText });
      ctx.video.currentSrc = 'blob:https://site.test/1';
      ctx.deps.registry = async () => [
        { url: master, kind: 'hls', from: 'registry', score: 9 },
        { url: 'https://cdn.blocked.localhost/b.m3u8', kind: 'hls', from: 'registry', score: 8 },
      ];
      const { bar } = open(ctx);
      await tick(20);
      expect(bar.model.state).toMatchObject({ kind: 'stop', reason: 'blocked-host' });
      expect(fetchText.mock.calls.filter(([u]) => String(u).includes('blocked'))).toEqual([]);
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

  describe('cors (#46)', () => {
    it('with all sites on, says that the site does not allow it', async () => {
      const ctx = setup({ allSites: true });
      ctx.clip.mockRejectedValueOnce(new ClipError('cors'));
      ctx.extClip.mockRejectedValueOnce(new ClipError('cors'));
      const { bar } = open(ctx);
      await tick();
      bar.cb.onSave();
      await tick(10);
      expect(bar.model.state).toEqual({ kind: 'notice', tone: 'warn', message: 'noticeCorsNone', actions: [] });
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
    it('says the video is too large to download whole', async () => {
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

  it("'blocked' for a local address is a notice, not the blocked-site stop", async () => {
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
      actions: [],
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

  it('preserves a cut across an empty DVR window, refuses a stale save and recovers', async () => {
    const { ctx } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    const range = { start: 41, end: 48 };
    bar.cb.onRangeChange(range, 'both', 'commit');
    ctx.video.seekable = new Ranges();
    ctx.video.dispatchEvent(new Event('progress'));
    expect(bar.model.range).toEqual(range);
    bar.cb.onSave();
    await tick(20);
    expect(ctx.clip).not.toHaveBeenCalled();
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeLiveMoved' });
    ctx.video.seekable = new Ranges([[0, EDGE]]);
    ctx.video.dispatchEvent(new Event('progress'));
    expect(bar.model.range).toEqual(range);
    bar.cb.onSave();
    await tick(30);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
    expect(ctx.clip.mock.calls[0]![0].start).toBeCloseTo(41 - OFFSET, 6);
  });

  it('does not line up an older disconnected DVR interval with a newer playlist', async () => {
    const { ctx } = rolling();
    ctx.video.currentTime = 44;
    ctx.video.seekable = new Ranges([[30, 48], [54, EDGE]]);
    const { bar } = open(ctx);
    await tick(20);
    expect(bar.model).toMatchObject({ windowStart: 30, windowEnd: 48, mode: 'none' });
    ctx.video.currentTime = 57;
    ctx.video.dispatchEvent(new Event('seeking'));
    expect(bar.model.windowStart).toBe(54);
    expect(bar.model.range.start).toBeGreaterThanOrEqual(54);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeLiveMoved' });
  });

  it('does not copy a disconnected range even if it disappeared during the playlist fetch', async () => {
    const { ctx, hold } = rolling();
    const { bar } = open(ctx);
    await tick(20);
    hold.during = () => { ctx.video.seekable = new Ranges([[0, 44], [47, EDGE]]); };
    await saveRange(bar, 41, 48);
    expect(ctx.clip).not.toHaveBeenCalled();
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

describe('stage 1: the right source, and the problem named before Save', () => {
  const vod = (n: number) =>
    '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + Array.from({ length: n }, (_, i) => `#EXTINF:4,\ns${i}.ts\n`).join('') + '#EXT-X-ENDLIST\n';
  const hls = (url: string, score: number) => ({ url, kind: 'hls', from: 'registry', score }) as const;

  it('copies the master even when its audio rendition was requested first (P02)', async () => {
    const base = 'https://cdn.test/v/';
    const master =
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="audio.m3u8"\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="a"\nv720.m3u8\n';
    const ctx = setup({ fetchText: playlists({ [base + 'audio.m3u8']: vod(30), [base + 'x.m3u8']: master, [base + 'v720.m3u8']: vod(30) }) });
    Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 120, seekable: new Ranges([[0, 120]]) });
    ctx.deps.registry = async () => [hls(base + 'audio.m3u8', 1), hls(base + 'x.m3u8', 2)];
    const { bar } = open(ctx);
    await tick(30);
    expect(bar.model.mode).toBe('fast');
    expect(bar.model.heights).toEqual([720]);
    bar.cb.onSave();
    await tick(30);
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ kind: 'hls', url: base + 'x.m3u8' });
  });

  it('names Work on all sites up front when the page cannot read the playlist (P06)', async () => {
    const ctx = setup({ fetchText: (async () => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch });
    Object.assign(ctx.video, { currentSrc: 'https://cdn.test/live/x.m3u8', duration: 120, seekable: new Ranges([[0, 120]]) });
    const { bar } = open(ctx);
    await tick(30);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeCorsAllSitesOnly', actions: [{ id: 'open-settings' }] });
  });

  it('says nothing up front when Work on all sites is on: Save goes through the extension', async () => {
    const ctx = setup({ allSites: true, fetchText: (async () => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch });
    Object.assign(ctx.video, { currentSrc: 'https://cdn.test/live/x.m3u8', duration: 120, seekable: new Ranges([[0, 120]]) });
    const { bar } = open(ctx);
    await tick(30);
    expect(bar.model.state.kind).toBe('ready');
  });

  it('names the problem up front when nothing can be copied (P07)', async () => {
    const ctx = setup({ fetchText: (async () => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch });
    ctx.video.currentSrc = 'https://cdn.test/media/777';
    const { bar } = open(ctx);
    await tick(30);
    expect(bar.model.mode).toBe('none');
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeNoSourceSettings', actions: [{ id: 'open-settings', primary: true }, { id: 'retry' }] });
  });

  it.each([true, false])('never retries a refused file with another query of its address (all sites: %s)', async (allSites) => {
    const ctx = setup({ allSites });
    ctx.video.currentSrc = 'https://cdn.test/movie.mp4?asset=a';
    ctx.deps.registry = async () => [{ url: 'https://cdn.test/movie.mp4?asset=b', kind: 'mp4', from: 'registry', score: 1 }];
    ctx.clip.mockRejectedValue(new ClipError('refused'));
    const { bar } = open(ctx);
    await tick(10);
    bar.cb.onSave();
    await tick(40);
    expect(ctx.clip).toHaveBeenCalledTimes(1);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeRefused', actions: [{ id: 'retry' }] });
    bar.cb.onAction('retry');
    await tick(40);
    expect(ctx.clip.mock.calls.map(([r]) => r.url)).toEqual(['https://cdn.test/movie.mp4?asset=a', 'https://cdn.test/movie.mp4?asset=a']);
    expect(ctx.saveBlob).not.toHaveBeenCalled();
  });

  it('Try again after a refusal looks for the playlist afresh, and keeps the chosen range (P09)', async () => {
    const [old, renewed] = ['https://cdn.test/x.m3u8?sig=a', 'https://cdn.test/x.m3u8?sig=b'];
    const lists: Record<string, string> = { [old!]: vod(30) };
    const ctx = setup({ fetchText: playlists(lists) });
    Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 120, seekable: new Ranges([[0, 120]]) });
    ctx.deps.registry = async () => Object.keys(lists).map((url, i) => hls(url, i));
    const { bar } = open(ctx);
    await tick(30);
    bar.cb.onRangeChange({ start: 40, end: 50 }, 'start', 'commit');
    ctx.clip.mockRejectedValueOnce(new ClipError('refused'));
    bar.cb.onSave();
    await tick(40);
    expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeRefused' });
    delete lists[old!];
    lists[renewed!] = vod(30);
    bar.cb.onAction('retry');
    await tick(60);
    expect(ctx.clip.mock.calls[1]![0]).toMatchObject({ url: renewed, start: 40, end: 50 });
    expect(bar.model.state.kind).toBe('saved');
  });

  /** What the page's resource timing lists while `run` goes on. */
  async function withRequests(names: string[], run: () => Promise<void>): Promise<void> {
    const spy = vi.spyOn(window.performance, 'getEntriesByType').mockImplementation(() => names.map((name) => ({ name })) as never);
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
  }

  it('two playlists as long as the video: copies the one the page is playing, and none when nothing shows which', async () => {
    const base = 'https://cdn.test/v/';
    const list = (name: string) => vod(30).replace(/^s/gm, `${name}-s`);
    const lists = { [`${base}w.m3u8?id=1`]: list('one'), [`${base}w.m3u8?id=2`]: list('two') };
    const names = Object.keys(lists);
    const detectWith = async (seen: string[]) => {
      const ctx = setup({ fetchText: playlists(lists) });
      Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 120, seekable: new Ranges([[0, 120]]) });
      const { bar, handle } = open(ctx);
      await withRequests([...names, ...seen], () => tick(40));
      bar.cb.onSave();
      await tick(40);
      const url = ctx.clip.mock.calls[0]?.[0].url;
      const { mode } = bar.model;
      handle.close();
      return [mode, url];
    };
    // (id=1 comes with every page: the newer list, id=2, is the next video's.)
    expect(await detectWith([`${base}one-s0.ts`])).toEqual(['fast', names[0]]);
    expect(await detectWith([`${base}one-s0.ts`, `${base}two-s0.ts`])).toEqual(['fast', names[1]]);
    expect(await detectWith([])).toEqual(['none', undefined]);
  });

  it('two MP4 files among the requests of a blob player: takes neither', async () => {
    const ctx = setup();
    ctx.video.currentSrc = 'blob:https://site.test/1';
    ctx.deps.registry = async () => ['a', 'b'].map((id, i) => ({ url: `https://cdn.test/watch.mp4?id=${id}`, kind: 'mp4', from: 'registry', score: i }) as const);
    const { bar } = open(ctx);
    await tick(20);
    expect(bar.model.mode).toBe('none');
    expect(ctx.clip).not.toHaveBeenCalled();
  });

  describe('the file comes from what the page asked for, and may be another film', () => {
    const FILM = { red: 'https://cdn.test/red/index.m3u8', blue: 'https://cdn.test/blue/index.m3u8' };
    const list = (name: string) => vod(30).replace(/^s/gm, `${name}-s`);
    const lists = { [FILM.red]: list('red'), [FILM.blue]: list('blue') };
    const part = (name: 'red' | 'blue', i: number) => `https://cdn.test/${name}/${name}-s${i}.ts`;
    const otherPicture = () => new ClipError('unsupported', ENGINE_MSG.otherPicture);

    /** A player fed from script. `names` is the page's list of requests, and may grow while the bar is open. */
    const player = (gaps = false) => {
      const ctx = setup({ fetchText: playlists(lists) });
      Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 120, seekable: new Ranges([[0, 120]]) });
      const shot = { time: 60, picture: {} as CanvasImageSource };
      const look = vi.fn(() => ({ shots: [shot], shoot: () => shot, playing: () => false }));
      const engine: MomentsnipEngine = { clip: ctx.clip, readHls, look, gaps: () => gaps };
      ctx.deps.getEngine = async () => engine;
      return { ...ctx, look };
    };
    const save = async (bar: FakeBar): Promise<void> => {
      bar.cb.onSave();
      await tick(80);
    };
    const asked = (ctx: Ctx, i: number) => ctx.clip.mock.calls[i]!;

    it('sends what the player shows with the copy', async () => {
      await withRequests([FILM.red, part('red', 0)], async () => {
        const ctx = player();
        const { bar, handle } = open(ctx);
        await tick(40);
        await save(bar);
        expect(asked(ctx, 0)[1]!.check).toMatchObject({ start: 45, sure: true, look: { shots: [{ time: 60 }] } });
        handle.close();
      });
    });

    describe('the video\'s own address, where a site can put another file', () => {
      const SHOW = 'https://cdn.test/show.mp4';
      const marks = { pieces: new Map([[1, 7]]), size: 1000 };
      const own = (o: Parameters<typeof setup>[0] = {}) => {
        const ctx = player();
        ctx.video.currentSrc = SHOW;
        if (o.allSites) ctx.deps.status = async () => ({ allSites: true, settings: { handoffUrl: '' } });
        const reader = Object.assign(vi.fn(async () => null), { marks: vi.fn(async () => marks) });
        const frames = vi.fn(() => reader);
        const engine = ctx.deps.getEngine;
        ctx.deps.getEngine = async () => ({ ...(await engine()), frames });
        return { ...ctx, frames, reader };
      };
      const notice = (message: string) => ({
        kind: 'notice', message, actions: [{ id: 'reload', primary: true }, { id: 'retry', label: 'actionSaveAnyway' }],
      });

      it('reads the file when the bar opens, and holds the copy against that and against the player', async () => {
        const ctx = own();
        const { bar } = open(ctx);
        await tick(40);
        expect(ctx.reader.marks).toHaveBeenCalledTimes(1);
        await save(bar);
        const check = asked(ctx, 0)[1]!.check!;
        expect(check).toMatchObject({ start: 45, sure: false, direct: true, look: { shots: [{ time: 60 }] } });
        expect(await check.marks).toBe(marks);
        expect(bar.model.state.kind).toBe('saved');
      });

      it('saves nothing when the file is another one now, says so, and looks for no other file', async () => {
        for (const [message, key] of [[ENGINE_MSG.changed, 'noticeFileChanged'], [ENGINE_MSG.otherPicture, 'noticeOtherPicture']] as const) {
          const ctx = own();
          const { bar, handle } = open(ctx);
          await tick(40);
          ctx.clip.mockRejectedValue(new ClipError('unsupported', message));
          await save(bar);
          expect(ctx.clip).toHaveBeenCalledTimes(1);
          expect(ctx.saveBlob).not.toHaveBeenCalled();
          expect(ctx.extClip).not.toHaveBeenCalled();
          expect(bar.model.state).toMatchObject(notice(key));
          // Pressing Save again is no way round it.
          await save(bar);
          expect(asked(ctx, 1)[1]!.check).toMatchObject({ sure: false, direct: true });
          handle.close();
        }
      });

      it('saves it on "Save this one anyway", without a check', async () => {
        const ctx = own();
        const { bar } = open(ctx);
        await tick(40);
        ctx.clip.mockRejectedValueOnce(new ClipError('unsupported', ENGINE_MSG.changed));
        await save(bar);
        bar.cb.onAction('retry');
        await tick(80);
        expect(asked(ctx, 1)[1]!.check).toBeUndefined();
        expect(asked(ctx, 1)[0]).not.toHaveProperty('direct');
        expect(bar.model.state.kind).toBe('saved');
      });

      it('warns once when nothing can be compared, and goes on looking after that', async () => {
        const ctx = own();
        const { bar } = open(ctx);
        await tick(40);
        ctx.clip.mockRejectedValueOnce(new ClipError('unsupported', ENGINE_MSG.unchecked));
        await save(bar);
        expect(bar.model.state).toMatchObject(notice('noticeUnchecked'));
        await save(bar);
        expect(asked(ctx, 1)[1]!.check).toMatchObject({ sure: true, direct: true });
        expect(bar.model.state.kind).toBe('saved');
      });

      it('warns the same way when the copy is made outside the page', async () => {
        const ctx = own({ allSites: true });
        const { bar } = open(ctx);
        await tick(40);
        ctx.clip.mockRejectedValue(new ClipError('cors'));
        ctx.extClip.mockRejectedValueOnce(new ClipError('unsupported', ENGINE_MSG.unchecked));
        await save(bar);
        expect(ctx.extClip.mock.calls[0]![0]).toMatchObject({ direct: true });
        expect(bar.model.state).toMatchObject(notice('noticeUnchecked'));
        await save(bar);
        expect(ctx.extClip.mock.calls[1]![0]).not.toHaveProperty('direct');
        expect(bar.model.state.kind).toBe('saved');
      });

      it('reads the file afresh when the player loads the same address again', async () => {
        const ctx = own();
        open(ctx);
        await tick(40);
        ctx.video.dispatchEvent(new Event('emptied'));
        await tick(40);
        expect(ctx.reader.marks).toHaveBeenCalledTimes(2);
      });
    });

    it('finds the file again at Save when the player was given another film under the same address', async () => {
      const names = [FILM.red, part('red', 0)];
      await withRequests(names, async () => {
        const ctx = player();
        const { bar } = open(ctx);
        await tick(40);
        bar.cb.onRangeChange({ start: 40, end: 50 }, 'start', 'commit');
        names.push(FILM.blue, part('blue', 0));
        await save(bar);
        expect(asked(ctx, 0)[0]).toMatchObject({ url: FILM.blue, start: 40, end: 50 });
        expect(bar.model.state.kind).toBe('saved');
      });
    });

    it('tries the page\'s other film when the picture is another one, and saves nothing of the first', async () => {
      await withRequests([FILM.red, FILM.blue, part('blue', 0), part('red', 0)], async () => {
        const ctx = player();
        const { bar } = open(ctx);
        await tick(40);
        ctx.clip.mockRejectedValueOnce(otherPicture());
        await save(bar);
        expect(ctx.clip.mock.calls.map(([r]) => r.url)).toEqual([FILM.red, FILM.blue]);
        expect(ctx.saveBlob).toHaveBeenCalledTimes(1);
        expect(bar.model.state.kind).toBe('saved');
      });
    });

    it('asks when no film of the page fits, and saves it on "Save this one anyway" without looking again', async () => {
      await withRequests([FILM.red, part('red', 0)], async () => {
        const ctx = player();
        const { bar } = open(ctx);
        await tick(40);
        ctx.clip.mockRejectedValueOnce(otherPicture());
        await save(bar);
        expect(ctx.saveBlob).not.toHaveBeenCalled();
        expect(bar.model.state).toMatchObject({
          kind: 'notice',
          message: 'noticeOtherPicture',
          actions: [{ id: 'reload', primary: true }, { id: 'retry', label: 'actionSaveAnyway' }],
        });
        bar.cb.onAction('retry');
        await tick(80);
        expect(asked(ctx, 1)[0]).toMatchObject({ url: FILM.red });
        expect(asked(ctx, 1)[1]!.check).toBeUndefined();
        expect(bar.model.state.kind).toBe('saved');
      });
    });

    it('needs proof when the page\'s list of requests has gaps, and says so when there is none', async () => {
      await withRequests([FILM.red, part('red', 0)], async () => {
        const ctx = player(true);
        const { bar } = open(ctx);
        await tick(40);
        ctx.clip.mockRejectedValueOnce(new ClipError('unsupported', ENGINE_MSG.unsure));
        await save(bar);
        expect(asked(ctx, 0)[1]!.check).toMatchObject({ sure: false });
        expect(bar.model.state).toMatchObject({ message: 'noticeUnsure', actions: [{ id: 'reload' }, { id: 'retry', label: 'actionSaveAnyway' }] });
      });
    });

    it('is proof enough that the player went on loading this film while the bar was open', async () => {
      const names = [FILM.red, part('red', 0)];
      await withRequests(names, async () => {
        const ctx = player(true);
        const { bar } = open(ctx);
        await tick(40);
        names.push(part('red', 5));
        await save(bar);
        expect(asked(ctx, 0)[1]!.check).toMatchObject({ sure: true });
      });
    });

    it('advises to reload, not a permission, when gaps hide the file', async () => {
      await withRequests([], async () => {
        const { bar } = open(player(true));
        await tick(40);
        expect(bar.model.state).toMatchObject({ kind: 'notice', message: 'noticeReloadFirst', actions: [{ id: 'reload' }] });
      });
    });
  });

  it('the <source> of a player that is fed is measured like any other, and is its own', async () => {
    const own = 'https://cdn.test/own.m3u8';
    const other = document.createElement('video');
    Object.defineProperties(other, { currentSrc: { value: 'blob:https://site.test/2' }, duration: { value: 120 } });
    document.body.append(other);
    try {
      for (const [segments, mode] of [[30, 'fast'], [4, 'none']] as const) {
        const ctx = setup({ fetchText: playlists({ [own]: vod(segments) }) });
        Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 120, seekable: new Ranges([[0, 120]]) });
        const tag = Object.assign(document.createElement('source'), { src: own, type: 'application/x-mpegURL' });
        ctx.video.querySelectorAll = () => [tag] as never;
        const { bar, handle } = open(ctx);
        await tick(30);
        expect(bar.model.mode).toBe(mode);
        handle.close();
      }
    } finally {
      other.remove();
    }
  });

  it('a playlist this page may not read is measured by the copy itself', async () => {
    const ctx = setup({ allSites: true, fetchText: (async () => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch });
    Object.assign(ctx.video, { currentSrc: 'blob:https://site.test/1', duration: 120, seekable: new Ranges([[0, 120]]) });
    ctx.deps.registry = async () => [hls('https://cdn.test/x.m3u8', 1)];
    const { bar } = open(ctx);
    await tick(30);
    bar.cb.onSave();
    await tick(30);
    expect(ctx.clip.mock.calls[0]![0]).toMatchObject({ url: 'https://cdn.test/x.m3u8', length: 120 });
  });
});
