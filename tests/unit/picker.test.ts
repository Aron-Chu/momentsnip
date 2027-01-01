// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BarCallbacks, BarModel, StopReason } from '../../src/shared/contracts';
import type { ControllerDeps } from '../../src/content/deps';

vi.mock('../../src/shared/i18n', () => ({
  keepWords: () => {},
  t: (key: string, subs?: string | string[]) => (subs === undefined ? key : `${key}:${([] as string[]).concat(subs).join(',')}`),
}));

/** The no-video toast is a clip bar in its stop layout: keep the model it was created with. */
const bars: { model: BarModel; cb: BarCallbacks; destroyed: boolean; el: HTMLElement }[] = [];
vi.mock('../../src/ui/bar', () => ({
  createClipBar: (model: BarModel, cb: BarCallbacks) => {
    const bar = { model, cb, destroyed: false, el: document.createElement('momentsnip-bar') };
    bars.push(bar);
    return { el: bar.el, update() {}, place() {}, focus() {}, destroy: () => void (bar.destroyed = true) };
  },
}));

interface FakePill {
  el: HTMLElement;
  label: string;
  ariaLabel: string;
  click(): void;
  focused: number;
  destroyed: boolean;
  at?: DOMRectReadOnly;
}
const pills: FakePill[] = [];
const hints: { text: () => string; removed: boolean }[] = [];
vi.mock('../../src/ui/pill', () => ({
  GLASS_SOLID: '',
  above: (e: Element) => e.parentElement,
  createPill: (opts: { label: string; ariaLabel: string; onClick(): void }) => {
    const el = document.createElement('momentsnip-pill');
    el.tabIndex = 0;
    document.documentElement.appendChild(el);
    const pill: FakePill = { el, label: opts.label, ariaLabel: opts.ariaLabel, click: opts.onClick, focused: 0, destroyed: false };
    pills.push(pill);
    return {
      el,
      place(r: DOMRectReadOnly) {
        pill.at = r;
      },
      focus() {
        pill.focused++;
        el.focus();
      },
      destroy() {
        pill.destroyed = true;
        el.remove();
      },
    };
  },
  mountHost: (tag: string, _css: string, html: string) => {
    const el = document.createElement(tag);
    const root = el.attachShadow({ mode: 'open' });
    root.innerHTML = html;
    document.documentElement.appendChild(el);
    const hint = { text: () => root.textContent ?? '', removed: false };
    hints.push(hint);
    return {
      el,
      root,
      set() {},
      raise() {},
      remove() {
        hint.removed = true;
        el.remove();
      },
    };
  },
}));

/** The controller is tested on its own; here only which video it was opened on matters. */
interface FakeHandle {
  video: HTMLVideoElement;
  busy: boolean;
  focused: number;
  focus(): void;
  close(): void;
  closed: Promise<void>;
}
let current: FakeHandle | null = null;
const opened: HTMLVideoElement[] = [];
/** document.activeElement when each bar opened: the real controller returns focus there on close. */
const focusAtOpen: (Element | null)[] = [];
vi.mock('../../src/content/controller', () => ({
  currentController: () => current,
  openController: (video: HTMLVideoElement) => {
    opened.push(video);
    focusAtOpen.push(document.activeElement);
    let closed!: () => void;
    const h: FakeHandle = {
      video,
      busy: false,
      focused: 0,
      focus() {
        h.focused++;
      },
      close() {
        if (current === h) current = null;
        closed();
      },
      closed: new Promise<void>((resolve) => (closed = resolve)),
    };
    current?.close();
    current = h;
    return h;
  },
  stopState: (reason: StopReason) => ({ kind: 'stop', reason, message: `stop:${reason}` }),
}));

const { activatePicker, countVideos, endPicking, showNoVideoNotice } = await import('../../src/content/picker');

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect;
}

/** Not in jsdom. */
globalThis.MediaStream ??= class {} as typeof MediaStream;

/** jsdom has no layout or media: give a <video> a size and a duration. */
function video(opts: { w?: number; h?: number; src?: string } = {}): HTMLVideoElement {
  const v = document.createElement('video');
  Object.defineProperty(v, 'duration', { value: 120 });
  Object.defineProperty(v, 'seekable', { value: { length: 0, start: () => 0, end: () => 0 } });
  Object.defineProperty(v, 'buffered', { value: { length: 0, start: () => 0, end: () => 0 } });
  if (opts.src) Object.defineProperty(v, 'currentSrc', { value: opts.src });
  v.getBoundingClientRect = () => rect(0, 0, opts.w ?? 640, opts.h ?? 360);
  document.body.appendChild(v);
  return v;
}

/** An iframe of a given size; `crossOrigin` makes its document unreachable, as for another site. */
function frame(w: number, h: number, crossOrigin = true): HTMLIFrameElement {
  const f = document.createElement('iframe');
  f.getBoundingClientRect = () => rect(0, 0, w, h);
  document.body.appendChild(f);
  if (crossOrigin) Object.defineProperty(f, 'contentDocument', { value: null });
  return f;
}

function deps(allSites: boolean | 'reject' = false): ControllerDeps {
  return {
    status: () =>
      allSites === 'reject' ? Promise.reject(new Error('gone')) : Promise.resolve({ allSites, settings: { handoffUrl: '' } }),
  } as unknown as ControllerDeps;
}

const esc = (target: EventTarget = window): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
};

beforeEach(() => {
  document.body.innerHTML = '';
  bars.length = 0;
  pills.length = 0;
  hints.length = 0;
  opened.length = 0;
  focusAtOpen.length = 0;
  current = null;
});
afterEach(() => {
  esc(); // end any picking left over
  vi.useRealTimers();
});

describe('pc/count', () => {
  it('counts eligible and too-small videos without showing anything', () => {
    video();
    video();
    video({ w: 160, h: 90 });
    expect(countVideos(document)).toEqual({ videos: 2, tooSmall: 1 });
    expect(pills).toHaveLength(0);
    expect(opened).toHaveLength(0);
    expect(bars).toHaveLength(0);
  });

  it('says open: true when this frame has a bar open, so the worker only focuses it (#12)', () => {
    const v = video();
    expect(countVideos(document)).not.toHaveProperty('open');
    activatePicker(document, deps(), undefined, 'open');
    expect(opened).toEqual([v]);
    expect(countVideos(document)).toEqual({ videos: 1, tooSmall: 0, open: true });
  });
});

describe('activatePicker', () => {
  it("mode 'open' (or none) opens the bar on the only video", () => {
    const v = video();
    expect(activatePicker(document, deps(), undefined, 'open')).toEqual({ videos: 1, tooSmall: 0 });
    expect(opened).toEqual([v]);
    expect(pills).toHaveLength(0);
  });

  it("mode 'pills' shows a pill even for one video, so one activation never opens two bars (#12)", () => {
    video();
    expect(activatePicker(document, deps(), undefined, 'pills')).toEqual({ videos: 1, tooSmall: 0 });
    expect(opened).toHaveLength(0);
    expect(pills).toHaveLength(1);
  });

  it('several videos: pills with distinct names, focus on the first, one sentence (#30, #51)', () => {
    vi.useFakeTimers();
    const [a, b] = [video(), video()];
    activatePicker(document, deps());
    expect(pills.map((p) => p.ariaLabel)).toEqual(['pillClipAriaIndex:1,2', 'pillClipAriaIndex:2,2']);
    expect(pills.map((p) => p.label)).toEqual(['pillClip', 'pillClip']);
    expect(pills[0]!.focused).toBe(1);
    expect(pills[1]!.focused).toBe(0);
    vi.advanceTimersByTime(200);
    expect(hints).toHaveLength(1);
    expect(hints[0]!.text()).toBe('pickingHint');
    pills[1]!.click();
    expect(opened).toEqual([b]);
    expect(opened).not.toContain(a);
    expect(pills.every((p) => p.destroyed)).toBe(true);
    expect(hints[0]!.removed).toBe(true);
  });

  it('a srcUrl picks that video directly (context menu, #60)', () => {
    video({ src: 'https://cdn.test/a.mp4' });
    const b = video({ src: 'https://cdn.test/b.mp4' });
    expect(activatePicker(document, deps(), 'https://cdn.test/b.mp4#t=3')).toEqual({ videos: 1, tooSmall: 0 });
    expect(opened).toEqual([b]);
    expect(pills).toHaveLength(0);
  });

  it('a srcUrl that several videos play shows pills on just those, and opens none', () => {
    const a = video({ src: 'https://cdn.test/a.mp4' });
    video({ src: 'https://cdn.test/b.mp4' });
    const c = video({ src: 'https://cdn.test/a.mp4' });
    expect(activatePicker(document, deps(), 'https://cdn.test/a.mp4')).toEqual({ videos: 2, tooSmall: 0 });
    expect(opened).toHaveLength(0);
    expect(pills.map((p) => p.ariaLabel)).toEqual(['pillClipAriaIndex:1,2', 'pillClipAriaIndex:2,2']);
    pills[1]!.click();
    expect(opened).toEqual([c]);
    expect(opened).not.toContain(a);
  });

  it('a srcUrl for another video switches an open bar to it, unless that bar is busy (#13)', () => {
    const a = video({ src: 'https://cdn.test/a.mp4' });
    const b = video({ src: 'https://cdn.test/b.mp4' });
    activatePicker(document, deps(), 'https://cdn.test/a.mp4');
    expect(opened).toEqual([a]);
    activatePicker(document, deps(), 'https://cdn.test/b.mp4');
    expect(opened).toEqual([a, b]);

    current!.busy = true;
    activatePicker(document, deps(), 'https://cdn.test/a.mp4');
    expect(opened).toEqual([a, b]);
    expect(current!.video).toBe(b);
    expect(current!.focused).toBe(1);
  });

  it('the clicked video (hover pill) wins over the first video with the same source, and over pills', () => {
    video({ src: 'https://cdn.test/a.mp4' });
    const b = video({ src: 'https://cdn.test/a.mp4' });
    expect(activatePicker(document, deps(), 'https://cdn.test/a.mp4', undefined, undefined, b)).toEqual({ videos: 1, tooSmall: 0 });
    expect(opened).toEqual([b]);
    // blob: sources send no URL: without the element, two videos would show pills.
    document.body.innerHTML = '';
    current = null;
    video({ src: 'blob:https://site.test/1' });
    const d = video({ src: 'blob:https://site.test/2' });
    activatePicker(document, deps(), undefined, undefined, undefined, d);
    expect(opened).toEqual([b, d]);
    expect(pills).toHaveLength(0);
    // A clicked video that is gone meanwhile counts for nothing: the source decides.
    const e = video({ src: 'https://cdn.test/e.mp4' });
    activatePicker(document, deps(), 'https://cdn.test/e.mp4', undefined, undefined, b);
    expect(opened).toEqual([b, d, e]);
  });

  it('never opens another player in place of the right-clicked one, which left or changed file', () => {
    const v = video({ src: 'https://cdn.test/new.mp4' });
    expect(activatePicker(document, deps(), 'https://cdn.test/old.mp4')).toEqual({ videos: 1, tooSmall: 0 });
    expect(opened).toHaveLength(0);
    expect(pills).toHaveLength(0);
    expect(bars.at(-1)!.model.state).toMatchObject({ kind: 'stop', message: 'stop:interrupted-player' });
    // The same for a player the page feeds itself.
    activatePicker(document, deps(), 'blob:https://site.test/1');
    expect(opened).toHaveLength(0);
    // It was too small to clip: that is the reason, and the other one is still not opened.
    video({ src: 'https://cdn.test/small.mp4', w: 120, h: 60 });
    activatePicker(document, deps(), 'https://cdn.test/small.mp4');
    expect(opened).toHaveLength(0);
    expect(bars.at(-1)!.model.state).toMatchObject({ kind: 'stop', message: 'stop:too-small' });
    // A file it lists itself still names it.
    const source = document.createElement('source');
    source.src = 'https://cdn.test/old.mp4';
    v.appendChild(source);
    activatePicker(document, deps(), 'https://cdn.test/old.mp4');
    expect(opened).toEqual([v]);
  });

  it('a stale right-click ends an open choice too, and its pills do nothing after', () => {
    video({ src: 'https://cdn.test/a.mp4' });
    video({ src: 'https://cdn.test/b.mp4' });
    activatePicker(document, deps());
    activatePicker(document, deps(), 'https://cdn.test/old.mp4');
    expect(pills.every((p) => p.destroyed)).toBe(true);
    pills[0]!.click();
    expect(opened).toHaveLength(0);
  });

  it('a pill opens nothing after its player changed file, or after the choice was cancelled', () => {
    const a = video({ src: 'https://cdn.test/a.mp4' });
    video({ src: 'https://cdn.test/b.mp4' });
    activatePicker(document, deps());
    a.src = 'https://cdn.test/new.mp4';
    pills[0]!.click();
    expect(opened).toHaveLength(0);
    expect(pills.every((p) => p.destroyed)).toBe(true);
    activatePicker(document, deps());
    endPicking();
    pills.at(-1)!.click();
    expect(opened).toHaveLength(0);
  });

  it('gives players stacked on one spot a pill each, one under the other', () => {
    video();
    video();
    activatePicker(document, deps());
    expect(pills.map((p) => p.at!.y)).toEqual([0, 36]);
  });

  it('opens from a pill whose player moved a little under the pointer, not from one that left', () => {
    const [a, b] = [video(), video()];
    activatePicker(document, deps());
    a.getBoundingClientRect = () => rect(0, 20, 640, 360);
    pills[0]!.click();
    expect(opened).toEqual([a]);
    current = null;
    activatePicker(document, deps());
    b.getBoundingClientRect = () => rect(0, 900, 640, 360);
    pills.at(-1)!.click();
    expect(opened).toEqual([a]);
  });

  it('a plain activation with a bar open focuses it', () => {
    video();
    video();
    activatePicker(document, deps(), undefined, 'open');
    expect(pills).toHaveLength(2);
    pills[0]!.click();
    activatePicker(document, deps());
    expect(current!.focused).toBe(1);
    expect(opened).toHaveLength(1);
  });
});

describe('pills in several frames (one activation, one bar)', () => {
  const sendMessage = vi.fn(async (_m: unknown) => undefined);
  beforeEach(() => {
    sendMessage.mockClear();
    (globalThis as any).chrome = { runtime: { id: 'ext', sendMessage } };
  });
  afterEach(() => delete (globalThis as any).chrome);

  it("choosing a pill shown in mode 'pills' tells the worker, so the other frames end their picking", () => {
    const v = video();
    activatePicker(document, deps(), undefined, 'pills');
    pills[0]!.click();
    expect(opened).toEqual([v]);
    expect(sendMessage).toHaveBeenCalledWith({ type: 'pc/picked' });
  });

  it('pills from a single-frame activation do not message the worker', () => {
    video();
    video();
    activatePicker(document, deps());
    pills[1]!.click();
    current = null;
    activatePicker(document, deps());
    esc();
    activatePicker(document, deps());
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('Esc in pills mode ends picking in the other frames too', () => {
    video();
    activatePicker(document, deps(), undefined, 'pills');
    esc();
    expect(pills.every((p) => p.destroyed)).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith({ type: 'pc/picked' });
  });

  it('a click outside in pills mode ends picking in the other frames too', () => {
    video();
    activatePicker(document, deps(), undefined, 'pills');
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(pills.every((p) => p.destroyed)).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith({ type: 'pc/picked' });
  });

  it("'pc/cancel-picking' from the worker does not echo back", () => {
    video();
    activatePicker(document, deps(), undefined, 'pills');
    endPicking();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("'pc/cancel-picking' removes this frame's pills and hint and opens nothing", () => {
    video();
    activatePicker(document, deps(), undefined, 'pills');
    expect(pills).toHaveLength(1);
    endPicking();
    expect(pills.every((p) => p.destroyed)).toBe(true);
    expect(hints.every((h) => h.removed)).toBe(true);
    expect(opened).toHaveLength(0);
    // Nothing left to choose: no second bar can come from this activation.
    endPicking();
    expect(opened).toHaveLength(0);
  });
});

describe('pill numbering across frames', () => {
  it("numbers pills from 'first' out of 'total' in pills mode", () => {
    video();
    video();
    activatePicker(document, deps(), undefined, 'pills', { first: 2, total: 3 });
    expect(pills.map((p) => p.ariaLabel)).toEqual(['pillClipAriaIndex:2,3', 'pillClipAriaIndex:3,3']);
  });

  it('numbers locally without them, or when they do not fit this frame', () => {
    video();
    video();
    activatePicker(document, deps(), undefined, 'pills');
    expect(pills.map((p) => p.ariaLabel)).toEqual(['pillClipAriaIndex:1,2', 'pillClipAriaIndex:2,2']);
    endPicking();
    pills.length = 0;
    activatePicker(document, deps(), undefined, 'pills', { first: 3, total: 3 });
    expect(pills.map((p) => p.ariaLabel)).toEqual(['pillClipAriaIndex:1,2', 'pillClipAriaIndex:2,2']);
  });

  it('only the frame holding pill 1 takes focus, so frames do not race for it', () => {
    video();
    const b = document.body.appendChild(document.createElement('button'));
    b.focus();
    activatePicker(document, deps(), undefined, 'pills', { first: 2, total: 2 });
    expect(pills).toHaveLength(1);
    expect(document.activeElement).toBe(b);
    endPicking();
    pills.length = 0;
    activatePicker(document, deps(), undefined, 'pills', { first: 1, total: 2 });
    expect(document.activeElement).toBe(pills[0]!.el);
  });
});

describe('picking gives focus back', () => {
  const button = (): HTMLButtonElement => {
    const b = document.body.appendChild(document.createElement('button'));
    b.focus();
    return b;
  };

  it('Esc returns focus to where the user was', () => {
    video();
    video();
    const b = button();
    activatePicker(document, deps());
    expect(document.activeElement).toBe(pills[0]!.el);
    esc(pills[0]!.el);
    expect(document.activeElement).toBe(b);
  });

  it('a click outside returns focus too', () => {
    video();
    video();
    const b = button();
    activatePicker(document, deps());
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(document.activeElement).toBe(b);
  });

  it('choosing a pill opens the bar with the original element focused, so Close returns there', () => {
    video();
    const v = video();
    const b = button();
    activatePicker(document, deps());
    pills[1]!.click();
    expect(opened).toEqual([v]);
    expect(focusAtOpen).toEqual([b]);
  });

  it("picking ended by another frame leaves this frame's focus alone", () => {
    video();
    video();
    const b = button();
    activatePicker(document, deps());
    const other = document.body.appendChild(document.createElement('input'));
    other.focus();
    endPicking();
    expect(document.activeElement).toBe(other);
    expect(b).not.toBe(document.activeElement);
  });
});

describe('picking: Esc and clicks', () => {
  it('Esc cancels picking and removes every pill', () => {
    video();
    video();
    activatePicker(document, deps());
    const e = esc();
    expect(e.defaultPrevented).toBe(true);
    expect(pills.every((p) => p.destroyed)).toBe(true);
    // The listener is gone with the pills: a later Esc is the page's.
    expect(esc().defaultPrevented).toBe(false);
  });

  it('Esc in a page input or dialog stays with the page (#32)', () => {
    video();
    video();
    const input = document.body.appendChild(document.createElement('input'));
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    const inDialog = dialog.appendChild(document.createElement('button'));
    activatePicker(document, deps());
    expect(esc(input).defaultPrevented).toBe(false);
    expect(esc(inDialog).defaultPrevented).toBe(false);
    expect(pills.some((p) => p.destroyed)).toBe(false);
    expect(esc(pills[0]!.el).defaultPrevented).toBe(true);
    expect(pills.every((p) => p.destroyed)).toBe(true);
  });

  it('Esc in an input inside a page shadow root stays with the page', () => {
    video();
    video();
    const host = document.body.appendChild(document.createElement('div'));
    const input = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('input'));
    activatePicker(document, deps());
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, composed: true });
    input.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(pills.some((p) => p.destroyed)).toBe(false);
  });

  it('a click outside the pills cancels picking', () => {
    video();
    video();
    activatePicker(document, deps());
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(pills.every((p) => p.destroyed)).toBe(true);
  });
});

describe('no-video notice (#14, #47, #61)', () => {
  const reason = (): StopReason | undefined => {
    const s = bars.at(-1)?.model.state;
    return s?.kind === 'stop' ? s.reason : undefined;
  };

  it('no video and only an ad-sized or reachable frame: no video found', async () => {
    frame(300, 250 / 3); // a banner: under the minimum height
    frame(640, 360, false); // same-site: this frame could reach it
    const status = vi.fn();
    await showNoVideoNotice(document, { status } as unknown as ControllerDeps);
    expect(reason()).toBe('no-video');
    expect(bars.at(-1)!.model.state).toMatchObject({ message: 'stop:no-video' });
    expect(status).not.toHaveBeenCalled();
  });

  it('a camera, a call or a drawing: says there is no video to clip', async () => {
    const v = video({ w: 640, h: 360 });
    Object.defineProperty(v, 'srcObject', { value: new MediaStream() });
    await showNoVideoNotice(document, deps(false));
    expect(reason()).toBe('no-video');
  });

  it('a big frame from another site with all-sites off: suggests Work on all sites', async () => {
    frame(640, 360);
    await showNoVideoNotice(document, deps(false));
    expect(reason()).toBe('needs-all-sites');
  });

  it('recognises a cross-site player nested in open web components, without opening the frame', async () => {
    const outer = document.body.appendChild(document.createElement('section')).attachShadow({ mode: 'open' });
    const inner = outer.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    inner.appendChild(frame(305, 370));
    await showNoVideoNotice(document, deps(false));
    expect(reason()).toBe('needs-all-sites');
    await showNoVideoNotice(document, deps(true));
    expect(reason()).toBe('no-video');
  });

  it('a status that fails counts as all-sites off', async () => {
    frame(640, 360);
    await showNoVideoNotice(document, deps('reject'));
    expect(reason()).toBe('needs-all-sites');
  });

  it('with all-sites on, that frame was searched too: no video found', async () => {
    frame(640, 360);
    await showNoVideoNotice(document, deps(true));
    expect(reason()).toBe('no-video');
  });

  it('too small wins over the all-sites sentence, from this frame or as the worker counted it', async () => {
    frame(640, 360);
    video({ w: 160, h: 90 });
    await showNoVideoNotice(document, deps(false));
    expect(reason()).toBe('too-small');
    document.body.innerHTML = '';
    frame(640, 360);
    await showNoVideoNotice(document, deps(false), 2);
    expect(reason()).toBe('too-small');
  });

  it('a notice still waiting for the worker is dropped when an activation came meanwhile', async () => {
    frame(640, 360);
    const answers: ((s: { allSites: boolean }) => void)[] = [];
    const slow = { status: () => new Promise((r) => answers.push(r)) } as unknown as ControllerDeps;
    // The activation shows pills (no bar opens): only the turn tells the notice it is out of date.
    let notice = showNoVideoNotice(document, slow);
    video();
    video();
    activatePicker(document, deps());
    expect(pills).toHaveLength(2);
    answers[0]!({ allSites: false });
    await notice;
    expect(bars).toHaveLength(0);
    esc();
    // The activation opens a bar.
    document.body.innerHTML = '';
    frame(640, 360);
    notice = showNoVideoNotice(document, slow);
    const v = video();
    activatePicker(document, deps(), undefined, 'open');
    expect(opened).toEqual([v]);
    answers[1]!({ allSites: false });
    await notice;
    expect(bars).toHaveLength(0);
  });

  it('does not offer permissions for a blocked embed', async () => {
    vi.useFakeTimers();
    frame(640, 360).src = 'https://blocked.localhost/embed/1';
    await showNoVideoNotice(document, deps(false));
    expect(reason()).toBe('blocked-player');
    vi.advanceTimersByTime(9000);
    expect(bars.at(-1)!.destroyed).toBe(false);
  });

  it('offers a player that its page shut in a tab of its own, which the worker opens', async () => {
    const sendMessage = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    await showNoVideoNotice(document, deps(), 0, 'blocked-host');
    bars.at(-1)!.cb.onAction('open-player');
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'pc/open-player' });
    expect(bars.at(-1)!.destroyed).toBe(true);
    vi.unstubAllGlobals();
  });

  it('its Settings button opens settings and takes the notice away', async () => {
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', { runtime: { id: 'ext', sendMessage } });
    frame(640, 360);
    await showNoVideoNotice(document, deps(false));
    bars.at(-1)!.cb.onAction('open-settings');
    expect(sendMessage).toHaveBeenCalledWith({ type: 'pc/open-settings' });
    expect(bars.at(-1)!.destroyed).toBe(true);
    vi.unstubAllGlobals();
  });

  it('points to a video outside the viewport', async () => {
    video().getBoundingClientRect = () => rect(0, 5000, 640, 360);
    await showNoVideoNotice(document, deps(false));
    expect(reason()).toBe('offscreen');
  });

  it('holds a timed notice until both pointer and focus have left', async () => {
    vi.useFakeTimers();
    await showNoVideoNotice(document, deps());
    const b = bars.at(-1)!;
    for (const name of ['pointerenter', 'focusin', 'pointerleave']) {
      b.el.dispatchEvent(new Event(name));
      vi.advanceTimersByTime(6001);
      expect(b.destroyed).toBe(false);
    }
    b.el.dispatchEvent(new Event('focusout'));
    vi.advanceTimersByTime(6001);
    expect(b.destroyed).toBe(true);
  });

  it('dismisses itself after a few seconds', async () => {
    vi.useFakeTimers();
    await showNoVideoNotice(document, deps());
    expect(bars.at(-1)!.destroyed).toBe(false);
    vi.advanceTimersByTime(6000);
    expect(bars.at(-1)!.destroyed).toBe(true);
  });
});

describe('the message listener goes with the last Momentsnip UI in its frame (check 10)', () => {
  type Listener = (msg: unknown, sender: { id: string }, respond: (r: unknown) => void) => unknown;
  const GUARD = Symbol.for('momentsnip.picker');
  const g = globalThis as unknown as Record<symbol, unknown>;
  let listeners: Set<Listener>;

  /** Runs picker.js in this frame again, as the worker's executeScript does. */
  async function inject(): Promise<void> {
    vi.resetModules();
    await import('../../src/content/picker');
  }
  /** A message from the worker; undefined when no listener answered it. */
  function send(msg: object): unknown {
    let reply: unknown;
    for (const l of [...listeners]) l(msg, { id: 'ext' }, (r) => (reply = r));
    return reply;
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  beforeEach(async () => {
    listeners = new Set();
    // Chromium exposes the frame ancestry. jsdom omits it even on a top-level document.
    Object.defineProperty(location, 'ancestorOrigins', { value: [], configurable: true });
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'ext',
        sendMessage: vi.fn(async () => ({ allSites: false, settings: { handoffUrl: '' } })),
        onMessage: { addListener: (l: Listener) => listeners.add(l), removeListener: (l: Listener) => listeners.delete(l) },
      },
    };
    delete g[GUARD];
    await inject();
  });
  afterEach(() => {
    Reflect.deleteProperty(location, 'ancestorOrigins');
    delete (globalThis as { chrome?: unknown }).chrome;
    delete g[GUARD];
  });

  it('opens once during a single-frame count and leaves the context-menu target alone', async () => {
    const target = video();
    const clicked = Symbol.for('momentsnip.clicked');
    g[clicked] = target;
    try {
      const walk = vi.spyOn(document, 'querySelectorAll');
      try {
        expect(send({ type: 'pc/count', single: true })).toEqual({ videos: 1, tooSmall: 0, handled: true });
        expect(walk.mock.calls.filter(([query]) => query === '*')).toHaveLength(1);
      } finally {
        walk.mockRestore();
      }
      expect(g[clicked]).toBe(target);
      expect(opened).toEqual([target]);
      current!.close();
      await settle();
      expect(listeners.size).toBe(0);
    } finally {
      delete g[clicked];
    }
  });

  it('leaves a single frame with a visible player provisional until it loads', () => {
    const ready = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    try {
      video();
      expect(send({ type: 'pc/count', single: true })).toEqual({ videos: 1, tooSmall: 0, loading: true });
      expect(opened).toHaveLength(0);
    } finally {
      ready.mockRestore();
    }
  });

  it('a bar: the listener stays while it is open and goes with it; the next injection installs it again', async () => {
    video();
    expect(listeners.size).toBe(1);
    expect(send({ type: 'pc/activate', mode: 'open' })).toEqual({ videos: 1, tooSmall: 0 });
    await settle();
    expect(send({ type: 'pc/ping' })).toEqual({ ok: true });
    current!.close();
    await settle();
    expect(listeners.size).toBe(0);
    expect(g[GUARD]).toBeUndefined();
    expect(send({ type: 'pc/ping' })).toBeUndefined();

    await inject();
    expect(listeners.size).toBe(1);
    expect(send({ type: 'pc/activate', mode: 'open' })).toEqual({ videos: 1, tooSmall: 0 });
    expect(opened).toHaveLength(2);
  });

  it('the video boot.js left (a right-click) opens only on an activation aimed at this frame', async () => {
    const CLICKED = Symbol.for('momentsnip.clicked');
    const a = video({ src: 'https://cdn.test/a.mp4' });
    const b = video({ src: 'https://cdn.test/a.mp4' });
    send({ type: 'pc/activate', srcUrl: 'https://cdn.test/a.mp4' });
    pills[0]!.click();
    expect(opened).toEqual([a]);
    // A right-click on b that did not choose Momentsnip, then the toolbar: the open bar is only focused.
    g[CLICKED] = b;
    send({ type: 'pc/activate', mode: 'open' });
    expect(opened).toEqual([a]);
    expect(current!.focused).toBe(1);
    // A right-click on b that chose Momentsnip: the menu's activation switches to b, and takes it.
    send({ type: 'pc/activate', srcUrl: 'https://cdn.test/a.mp4' });
    expect(opened).toEqual([a, b]);
    expect(g[CLICKED]).toBeUndefined();
  });

  it('pills: Esc ends picking and the listener goes; a chosen pill keeps it for its bar', async () => {
    video();
    video();
    send({ type: 'pc/activate' });
    expect(pills).toHaveLength(2);
    esc();
    await settle();
    expect(listeners.size).toBe(0);

    await inject();
    send({ type: 'pc/activate' });
    pills.at(-1)!.click();
    await settle();
    expect(current).not.toBeNull();
    expect(listeners.size).toBe(1);
  });

  it.each(['escape', 'loaded'] as const)('cleans up waiting for a late player (%s)', async (outcome) => {
    const ready = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    try {
      expect(send({ type: 'pc/count' })).toEqual({ videos: 0, tooSmall: 0, loading: true });
      send({ type: 'pc/activate', mode: 'pills', first: 1, total: 0 });
      const reply = vi.fn();
      for (const listener of listeners) {
        expect(listener({ type: 'pc/settle' }, { id: 'ext' }, reply)).toBe(true);
      }
      expect(reply).not.toHaveBeenCalled();
      if (outcome === 'escape') esc();
      ready.mockReturnValue('complete');
      window.dispatchEvent(new Event('load'));
      await Promise.resolve();
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply).toHaveBeenCalledWith({ ok: outcome === 'loaded' });
      if (outcome === 'loaded') send({ type: 'pc/count' });
      await settle();
      expect(listeners.size).toBe(0);
      expect(g[GUARD]).toBeUndefined();
    } finally {
      ready.mockRestore();
    }
  });

  it('Escape between load and the recount prevents a stale reply', async () => {
    const ready = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    try {
      send({ type: 'pc/count' });
      send({ type: 'pc/activate', mode: 'pills', first: 1, total: 0 });
      const reply = vi.fn();
      for (const listener of listeners) listener({ type: 'pc/settle' }, { id: 'ext' }, reply);
      ready.mockReturnValue('complete');
      window.dispatchEvent(new Event('load'));
      esc();
      await settle();
      expect(reply).toHaveBeenCalledExactlyOnceWith({ ok: false });
      expect(listeners.size).toBe(0);
    } finally {
      ready.mockRestore();
    }
  });

  it('a frame that counted nothing lets it go; one that counted a video keeps it for the activation', async () => {
    expect(send({ type: 'pc/count' })).toEqual({ videos: 0, tooSmall: 0 });
    await settle();
    expect(listeners.size).toBe(0);

    await inject();
    video();
    expect(send({ type: 'pc/count' })).toEqual({ videos: 1, tooSmall: 0 });
    await settle();
    expect(listeners.size).toBe(1);
    send({ type: 'pc/cancel-picking' }); // pills were chosen in another frame: nothing is left here
    await settle();
    expect(listeners.size).toBe(0);
  });

  it('the no-video notice keeps it until the notice goes', async () => {
    vi.useFakeTimers();
    expect(send({ type: 'pc/notice', reason: 'no-video' })).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(bars).toHaveLength(1);
    expect(listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(bars[0]!.destroyed).toBe(true);
    expect(listeners.size).toBe(0);
  });

  it('a notice waiting for the worker keeps it; an activation that makes it out of date and shows nothing lets it go', async () => {
    frame(800, 450); // a big frame from another site: the notice asks the worker first
    let answer!: (v: unknown) => void;
    (globalThis as unknown as { chrome: { runtime: { sendMessage: unknown } } }).chrome.runtime.sendMessage = vi.fn(
      () => new Promise((r) => (answer = r)),
    );
    send({ type: 'pc/notice', reason: 'no-video' });
    await settle();
    expect(listeners.size).toBe(1);
    send({ type: 'pc/activate' });
    await settle();
    expect(listeners.size).toBe(0);
    answer({ allSites: false, settings: { handoffUrl: '' } });
    await settle();
    expect(bars).toHaveLength(0);
  });
});
