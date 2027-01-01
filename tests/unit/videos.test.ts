// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findVideos, matchBySrc, replaced, sameRect, sharesRequests, trackRect } from '../../src/content/videos';
import { above } from '../../src/ui/pill';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}

/** jsdom has no layout or media: give a <video> a size and a duration. */
function video(parent: ParentNode, opts: { x?: number; w?: number; h?: number; duration?: number; src?: string } = {}): HTMLVideoElement {
  const v = document.createElement('video');
  Object.defineProperty(v, 'duration', { value: opts.duration ?? 120 });
  Object.defineProperty(v, 'seekable', { value: { length: 0, start: () => 0, end: () => 0 } });
  Object.defineProperty(v, 'buffered', { value: { length: 0, start: () => 0, end: () => 0 } });
  if (opts.src) Object.defineProperty(v, 'currentSrc', { value: opts.src });
  v.getBoundingClientRect = () => rect(opts.x ?? 0, 0, opts.w ?? 640, opts.h ?? 360);
  parent.appendChild(v);
  return v;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

it('goes up from an element to what is around it, and stops at a link that has left the page', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const inner = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('p'));
  expect(above(inner)).toBe(host);
  expect(above(document.documentElement)).toBeFalsy();
  // A link has a `host` too: the one of its address.
  const link = document.createElement('a');
  link.href = 'https://site.test/video/1';
  expect(above(link)).toBeNull();
});

describe('findVideos', () => {
  it('returns eligible videos and counts the ones that are only too small', () => {
    const a = video(document.body);
    video(document.body, { w: 160, h: 90 });
    video(document.body, { w: 160, h: 90, duration: NaN });
    video(document.body, { w: 0, h: 0 });
    expect(findVideos(document)).toMatchObject({ eligible: [a], tooSmall: 1, covered: [] });
  });

  it('does not count a small video that is entirely off screen as too small', () => {
    video(document.body, { x: -150, w: 100, h: 56 });
    expect(findVideos(document).tooSmall).toBe(0);
    video(document.body, { x: -50, w: 100, h: 56 });
    expect(findVideos(document).tooSmall).toBe(1);
  });

  it('searches open shadow roots, but not Momentsnip hosts', () => {
    const host = document.createElement('my-player');
    document.body.appendChild(host);
    const inner = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('div'));
    const nested = inner.appendChild(document.createElement('x-inner'));
    const v = video(nested.attachShadow({ mode: 'open' }));
    const ours = document.createElement('momentsnip-bar');
    document.documentElement.appendChild(ours);
    video(ours.attachShadow({ mode: 'open' }));
    expect(findVideos(document).eligible).toEqual([v]);
    ours.remove();
  });

  it('leaves a closed shadow root alone', () => {
    const closed = document.body.appendChild(document.createElement('my-player')).attachShadow({ mode: 'closed' });
    video(closed);
    expect(findVideos(document).eligible).toEqual([]);
  });

  it('stops descending after a few shadow levels', () => {
    let parent: ParentNode = document.body;
    for (let i = 0; i < 6; i++) {
      const el = document.createElement(`x-l${i}`);
      parent.appendChild(el);
      parent = el.attachShadow({ mode: 'open' });
    }
    video(parent);
    expect(findVideos(document).eligible).toEqual([]);
  });
});

describe('findVideos: another player in front', () => {
  /** What the page paints at the sample point, front first. */
  const stack = (doc: Document, ...els: Element[]): void => {
    Object.defineProperty(doc, 'elementsFromPoint', { configurable: true, value: () => els });
  };
  afterEach(() => {
    Reflect.deleteProperty(document, 'elementsFromPoint');
  });

  it('sets a player aside when another one hides it', () => {
    const under = video(document.body);
    const over = video(document.body);
    stack(document, over, under);
    expect(findVideos(document)).toMatchObject({ eligible: [over], covered: [under] });
  });

  it('keeps a player under a layer that is not a player: a page often lays its own controls over it', () => {
    const v = video(document.body);
    const layer = document.body.appendChild(document.createElement('div'));
    const frame = document.body.appendChild(document.createElement('iframe'));
    stack(document, layer, frame, v);
    expect(findVideos(document)).toMatchObject({ eligible: [v], covered: [] });
  });

  it('keeps both when the front one lets the other show through', () => {
    const under = video(document.body);
    const box = document.body.appendChild(document.createElement('div'));
    box.style.opacity = '0.4';
    const over = video(box);
    stack(document, over, box, under);
    expect(findVideos(document).covered).toEqual([]);
  });

  it('keeps both when the front one only covers a corner', () => {
    const under = video(document.body);
    const over = video(document.body, { w: 220, h: 124 });
    stack(document, over, under);
    expect(findVideos(document).covered).toEqual([]);
  });

  it('keeps both when the hit test leaves one out (pointer-events: none): the order is unknown', () => {
    const through = video(document.body);
    const under = video(document.body);
    stack(document, under);
    expect(findVideos(document)).toMatchObject({ eligible: [through, under], covered: [] });
    expect(replaced(through)).toBe(false);
    expect(replaced(under)).toBe(false);
  });

  it('sets a player aside that has faded out where another one shows, whichever lies on top', () => {
    const box = document.body.appendChild(document.createElement('div'));
    const [a, b] = [video(box), video(document.body)];
    for (const order of [[a, b], [b, a], [b]]) {
      stack(document, ...order);
      box.style.opacity = '';
      a.style.opacity = '0.6';
      expect(replaced(b)).toBe(false);
      expect(replaced(a)).toBe(order[0] === b && order.includes(a));
      a.style.opacity = '';
      box.style.opacity = '0.01';
      expect(findVideos(document)).toMatchObject({ eligible: [b], covered: [a] });
      // Its own opacity: it is no longer offered at all, and Save on a bar that is open on it still asks.
      box.style.opacity = '';
      a.style.opacity = '0';
      expect(findVideos(document)).toMatchObject({ eligible: [b], covered: [] });
      expect(replaced(a)).toBe(true);
      a.style.opacity = '';
    }
  });

  it('a player that fades out with nothing in its place has not been replaced', () => {
    const [a, b] = [video(document.body), video(document.body, { w: 220, h: 124 })];
    a.style.opacity = '0';
    stack(document, a);
    expect(replaced(a)).toBe(false);
    // Nor one with a small player over a corner of it.
    stack(document, b, a);
    expect(replaced(a)).toBe(false);
  });

  it('sets a framed player aside when a player of the page above hides its frame', () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    frame.getBoundingClientRect = () => rect(0, 0, 640, 360);
    const inner = frame.contentDocument!;
    const v = video(inner.body);
    stack(inner, v);
    const over = video(document.body);
    stack(document, over, frame);
    expect(findVideos(inner)).toMatchObject({ eligible: [], covered: [v] });
    expect(replaced(v)).toBe(true);
    // The page lets the pointer through its frame: a pill in a frame that may be hidden would be out of sight.
    stack(document, over);
    expect(findVideos(inner)).toMatchObject({ eligible: [], covered: [v] });
    stack(document, frame, over);
    expect(findVideos(inner)).toMatchObject({ eligible: [v], covered: [] });
    expect(replaced(v)).toBe(false);
    // Even a small one, where the frame would show its pill: the pill cannot rise above the page.
    stack(document, video(document.body, { w: 220, h: 124 }), frame);
    expect(findVideos(inner)).toMatchObject({ eligible: [], covered: [v] });
    // Scrolled out of the page's view: not offered, but a bar that is open on it need not ask.
    frame.getBoundingClientRect = () => rect(0, -900, 640, 360);
    stack(document);
    expect(findVideos(inner)).toMatchObject({ eligible: [], covered: [v] });
    expect(replaced(v)).toBe(false);
  });
});

describe('matchBySrc', () => {
  it('matches currentSrc or a <source>, ignoring fragments', () => {
    const a = video(document.body, { src: 'https://cdn.test/a.mp4' });
    const b = video(document.body);
    const s = document.createElement('source');
    s.src = 'https://cdn.test/b.mp4';
    b.appendChild(s);
    expect(matchBySrc([a, b], 'https://cdn.test/a.mp4#t=3')).toEqual([a]);
    expect(matchBySrc([a, b], 'https://cdn.test/b.mp4')).toEqual([b]);
    expect(matchBySrc([a, b], 'https://cdn.test/c.mp4')).toEqual([]);
  });

  it('returns every video playing the URL: the URL cannot say which one was right-clicked', () => {
    const a = video(document.body, { src: 'https://cdn.test/a.mp4' });
    video(document.body, { src: 'https://cdn.test/b.mp4' });
    const c = video(document.body, { src: 'https://cdn.test/a.mp4' });
    expect(matchBySrc([...document.querySelectorAll('video')], 'https://cdn.test/a.mp4')).toEqual([a, c]);
  });

  it('prefers the video playing the URL over one that only lists it as a <source>', () => {
    const a = video(document.body, { src: 'https://cdn.test/a.webm' });
    const s = document.createElement('source');
    s.src = 'https://cdn.test/b.mp4';
    a.appendChild(s);
    const b = video(document.body, { src: 'https://cdn.test/b.mp4' });
    expect(matchBySrc([a, b], 'https://cdn.test/b.mp4')).toEqual([b]);
  });
});

describe('sharesRequests', () => {
  it('rules out another blob: player only when its length is known and different', () => {
    const a = video(document.body, { src: 'blob:https://site.test/a', duration: 60 });
    expect(sharesRequests(a)).toBe(false);
    const other = video(document.body, { src: 'blob:https://site.test/b', duration: 90 });
    expect(sharesRequests(a)).toBe(true);
    expect(sharesRequests(a, 1)).toBe(false);
    other.remove();
    video(document.body, { src: 'blob:https://site.test/c', duration: 60.8 });
    expect(sharesRequests(a, 1)).toBe(true);
    document.body.innerHTML = '';
    const d = video(document.body, { src: 'blob:https://site.test/d', duration: 60 });
    video(document.body, { src: 'blob:https://site.test/e', duration: NaN });
    video(document.body, { src: 'https://cdn.test/f.mp4', duration: 60 });
    expect(sharesRequests(d)).toBe(true);
    expect(sharesRequests(d, 1)).toBe(true);
  });
});

describe('trackRect', () => {
  let frames: FrameRequestCallback[] = [];
  beforeEach(() => {
    frames = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());
  const runFrame = (): void => {
    const now = frames;
    frames = [];
    for (const f of now) f(0);
  };

  it('reports now, follows scroll with a rAF loop that stops when stable, and cleans up', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let r = rect(0, 100, 300, 200);
    el.getBoundingClientRect = () => r;
    const seen: number[] = [];
    const stop = trackRect(el, (x) => seen.push(x.top));
    expect(seen).toEqual([100]);
    expect(frames.length).toBe(0);

    window.dispatchEvent(new Event('scroll'));
    expect(frames.length).toBe(1);
    r = rect(0, 80, 300, 200);
    runFrame();
    expect(seen).toEqual([100, 80]);
    for (let i = 0; i < 5; i++) runFrame();
    expect(frames.length).toBe(0);

    stop();
    window.dispatchEvent(new Event('scroll'));
    expect(frames.length).toBe(0);
  });

  it('reports the same rect again after a viewport resize, so placement sees the new viewport', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    el.getBoundingClientRect = () => rect(0, 100, 300, 200);
    const seen: number[] = [];
    const stop = trackRect(el, (x) => seen.push(x.top));
    window.dispatchEvent(new Event('resize'));
    runFrame();
    expect(seen).toEqual([100, 100]);
    for (let i = 0; i < 5; i++) runFrame();
    expect(seen).toEqual([100, 100]);
    expect(frames.length).toBe(0);
    stop();
  });

  it('follows a move by a CSS transition or animation, which resizes nothing', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let r = rect(0, 100, 300, 200);
    el.getBoundingClientRect = () => r;
    const seen: number[] = [];
    const stop = trackRect(el, (x) => seen.push(x.left));
    for (const type of ['transitionstart', 'animationend']) {
      el.dispatchEvent(new Event(type, { bubbles: true }));
      expect(frames.length).toBe(1);
      r = rect(r.left + 40, 100, 300, 200);
      for (let i = 0; i < 5; i++) runFrame();
      expect(frames.length).toBe(0);
    }
    expect(seen).toEqual([0, 40, 80]);
    stop();
    el.dispatchEvent(new Event('transitionstart', { bubbles: true }));
    expect(frames.length).toBe(0);
  });

  it('compares rects by position and size', () => {
    expect(sameRect(null, rect(0, 0, 1, 1))).toBe(false);
    expect(sameRect(rect(0, 0, 1, 1), rect(0, 0, 1, 1))).toBe(true);
    expect(sameRect(rect(0, 0, 1, 1), rect(0, 1, 1, 1))).toBe(false);
  });
});
