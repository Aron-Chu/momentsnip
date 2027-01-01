// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filmColumns, filmstrip, previewFrames, videoReader } from '../../src/ui/filmstrip';
import type { Palette } from '../../src/ui/timeline';

function player(paused = true) {
  const video = document.body.appendChild(document.createElement('video'));
  Object.defineProperties(video, {
    currentSrc: {value: 'https://cdn.test/a.mp4', configurable:true}, duration: {value: 120, configurable:true},
    paused: {get: () => paused}, readyState: {value: 3},
    seekable: {value: {length: 1, start: () => 0, end: () => 120}},
  });
  video.currentTime = 33;
  video.pause = vi.fn(() => { paused = true; });
  video.play = vi.fn(async () => { paused = false; });
  return video;
}

/** The scan through the user's own player, with its button pressed by a person. */
function scan(paused = true) {
  const life = new AbortController();
  const video = player(paused);
  const button = document.createElement('button');
  button.textContent = 'Preview';
  const add = vi.spyOn(button, 'addEventListener');
  const stop = previewFrames(video, button, life.signal, () => filmColumns(960), () => true, 'Stop');
  const click = add.mock.calls.find(([type]) => type === 'click')![1] as (e: unknown) => void;
  return {video, button, stop, life, press: (isTrusted = true) => click({ isTrusted })};
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({matches:false}));
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the scan through the page player', () => {
  it('never starts by itself, nor for a click the page makes up', () => {
    const {video, press, life} = scan(false);
    vi.advanceTimersByTime(5000);
    press(false);
    vi.advanceTimersByTime(5000);
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(33);
    life.abort();
  });
  it('retries a stalled Reddit seek once within the cell and restores the player on timeout', () => {
    vi.stubGlobal('location', new URL('https://www.reddit.com/r/test/comments/video'));
    const {video, press, life} = scan();
    press();
    Object.defineProperty(video, 'seeking', {value:true});
    expect(video.currentTime).toBe(6);
    vi.advanceTimersByTime(1250);
    expect(video.currentTime).toBe(6.25);
    vi.advanceTimersByTime(9000);
    expect(video.currentTime).toBe(33);
    life.abort();
  });
  it('lets a playing site settle before seeking and cancels on early input', () => {
    const { video, press, life } = scan(false);
    press();
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(33);
    window.dispatchEvent(new Event('pointerdown'));
    vi.advanceTimersByTime(300);
    expect(video.paused).toBe(false);
    expect(video.currentTime).toBe(33);
    life.abort();
  });
  it('handles a single autoplay rebound before seeking and a small MSE duration correction', async () => {
    const { video, press, life } = scan(false);
    press();
    await video.play();
    video.dispatchEvent(new Event('play'));
    expect(video.paused).toBe(true);
    vi.advanceTimersByTime(140);
    Object.defineProperty(video, 'duration', {value:120.04});
    video.dispatchEvent(new Event('seeked'));
    expect(video.currentTime).toBe(18);
    life.abort();
    expect(video.currentTime).toBe(33);
    expect(video.paused).toBe(false);
  });
  it.each([true, false])('samples each cell once then restores paused=%s', paused => {
    const { video, button, press, life } = scan(paused);
    press();
    vi.advanceTimersByTime(140);
    expect(video.paused).toBe(true);
    expect(button.textContent).toBe('Stop');
    for (let i = 0; i < 10; i++) {
      expect(video.currentTime).toBeCloseTo((i + 0.5) * 120 / 10);
      video.dispatchEvent(new Event('seeked'));
    }
    expect(video.currentTime).toBe(33);
    expect(video.paused).toBe(paused);
    expect(button.textContent).toBe('Preview');
    life.abort();
  });
  it.each(['timeout', 'save', 'close', 'wheel', 'pointerdown', 'keydown', 'second press'])('restores on %s', event => {
    const {video, life, stop, press} = scan(false);
    press();
    vi.advanceTimersByTime(140);
    if (event === 'timeout') vi.advanceTimersByTime(10000);
    else if (event === 'save') stop();
    else if (event === 'close') life.abort();
    else if (event === 'second press') press();
    else window.dispatchEvent(new Event(event));
    video.dispatchEvent(new Event('seeked'));
    expect(video.currentTime).toBe(33);
    expect(video.play).toHaveBeenCalledTimes(1);
    life.abort();
  });
  it.each(['seek', 'source'])('yields to a changed %s', kind => {
    const {video, life, press} = scan(false);
    press();
    vi.advanceTimersByTime(140);
    if (kind === 'seek') video.currentTime = 71;
    else Object.defineProperty(video, 'currentSrc', {value:'blob:next'});
    video.dispatchEvent(new Event('seeking'));
    life.abort();
    expect(video.currentTime).toBe(kind === 'seek' ? 71 : 6);
    expect(video.play).not.toHaveBeenCalled();
  });
  it.each(['DRM', 'live'])('does nothing on %s', kind => {
    const {video, life, press} = scan(false);
    if (kind === 'DRM') Object.defineProperty(video, 'mediaKeys', {value:{}});
    if (kind === 'live') Object.defineProperty(video.seekable, 'start', {value:() => 40});
    press();
    vi.advanceTimersByTime(3000);
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(33);
    life.abort();
  });
});

describe('the reader beside the player', () => {
  /** The hidden element, once the reader has made it. */
  function hidden(duration = 120) {
    const create = vi.spyOn(document, 'createElement');
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    return {load, element: () => {
      const el = create.mock.results.map(r => r.value as HTMLElement).filter(e => e.localName === 'video').at(-1) as HTMLVideoElement;
      if (!('mine' in el.dataset)) Object.defineProperty(el, 'duration', {value: duration, configurable: true});
      el.dataset.mine = '';
      return el;
    }};
  }
  it('reads through a second muted element and leaves the player alone', async () => {
    const video = player(false), life = new AbortController();
    const {element, load} = hidden();
    const read = videoReader(video, life.signal);
    const first = read(57);
    const el = element();
    expect([el.muted, el.src, el.isConnected]).toEqual([true, video.currentSrc, false]);
    el.dispatchEvent(new Event('loadedmetadata'));
    await vi.advanceTimersByTimeAsync(0);
    expect(el.currentTime).toBe(57);
    el.dispatchEvent(new Event('seeked'));
    expect(await first).toBe(el);
    // The next one uses the same connection.
    const second = read(80);
    await vi.advanceTimersByTimeAsync(0);
    expect(element()).toBe(el);
    el.dispatchEvent(new Event('seeked'));
    expect(await second).toBe(el);
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(33);
    // Quiet for a while: the connection and the decoder go back.
    await vi.advanceTimersByTimeAsync(16000);
    expect(el.hasAttribute('src')).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    life.abort();
  });
  it('never shows pictures of a file with another length, and stops asking', async () => {
    const video = player(), life = new AbortController();
    const {element} = hidden(90);
    const read = videoReader(video, life.signal);
    const got = read(5);
    const el = element();
    el.dispatchEvent(new Event('loadedmetadata'));
    expect(await got).toBeNull();
    expect(el.hasAttribute('src')).toBe(false);
    expect(await read(6)).toBeNull();
    expect(element()).toBe(el);
    life.abort();
  });
  it('gives up on a server that never answers', async () => {
    const video = player(), life = new AbortController();
    hidden();
    const got = videoReader(video, life.signal)(5);
    await vi.advanceTimersByTimeAsync(6100);
    expect(await got).toBeNull();
    life.abort();
  });
});

describe('the strip', () => {
  const pal = new Proxy({ forced: false }, { get: (o, k) => (k in o ? o[k as 'forced'] : '#123456') }) as unknown as Palette;
  const map = { x0: 0, width: 400, view: { start: 0, end: 120 } };
  const ctx = new Proxy({}, { get: (o: Record<PropertyKey, unknown>, k) => (o[k] ??= vi.fn()), set: () => true }) as unknown as CanvasRenderingContext2D;
  function strip() {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    const life = new AbortController(), video = player();
    // A MediaSource blob: only the reader handed over can open it.
    Object.defineProperty(video, 'currentSrc', {value: 'blob:https://site.test/1'});
    const film = filmstrip(video, life.signal, () => paint(), () => 4);
    const paint = () => film(ctx, map as never, pal, 0, 100, 33, null);
    return {film, video, life, paint};
  }
  const picture = () => {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 180;
    return c;
  };
  it('fills the empty cells one request at a time, the pointer first', async () => {
    const {film, life, paint, video} = strip();
    const asked: number[] = [];
    let answer: (() => void) | undefined;
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(0);
    film.use(time => new Promise(r => {
      asked.push(time);
      answer = () => r(picture());
    }));
    paint();
    // The hidden element cannot open the blob: its turn ends on the timeout.
    await vi.advanceTimersByTimeAsync(6200);
    expect(asked).toEqual([15]);
    film.look(71, 0.5);
    paint();
    expect(asked).toEqual([15]);
    answer!();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual([15, 71]);
    expect(film.at(71, 0.5)).toBeUndefined();
    answer!();
    await vi.advanceTimersByTimeAsync(0);
    expect(film.at(71, 0.5)).toBeInstanceOf(HTMLCanvasElement);
    // That picture also covers its own cell of the strip (60 to 90). The next
    // cell waits as long as the strip's last read took, so the film can play.
    expect(asked).toEqual([15, 71]);
    await vi.advanceTimersByTimeAsync(520);
    expect(asked).toEqual([15, 71, 45]);
    expect(film.at(20, 0.5)).toBeUndefined();
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(33);
    life.abort();
  });
  it('asks for nothing with Data Saver on', async () => {
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    const {film, life, paint} = strip();
    const read = vi.fn(async () => picture());
    film.use(read);
    paint();
    film.look(10, 1);
    await vi.advanceTimersByTimeAsync(8000);
    expect(read).not.toHaveBeenCalled();
    life.abort();
  });
});
