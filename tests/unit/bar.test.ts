// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BarCallbacks, BarModel, ClipBar } from '../../src/shared/contracts';
import { t } from '../../src/shared/i18n';
import { formatDuration } from '../../src/shared/time';
import { createClipBar } from '../../src/ui/bar';
import { CHECK, DOWN } from '../../src/ui/icons';
import { createPill } from '../../src/ui/pill';

// jsdom lacks these; the bar needs only their shape.
const roots = new Map<Element, ShadowRoot>();
const realAttach = Element.prototype.attachShadow;
const realGetContext = HTMLCanvasElement.prototype.getContext;
beforeEach(() => {
  roots.clear();
  Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
    const r = realAttach.call(this, init);
    roots.set(this, r);
    return r;
  };
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
});
afterEach(() => {
  vi.useRealTimers();
  Element.prototype.attachShadow = realAttach;
  // A prototype assignment is not a global stub: vi.unstubAllGlobals() would leave it.
  HTMLCanvasElement.prototype.getContext = realGetContext;
  vi.unstubAllGlobals();
  document.documentElement.querySelectorAll('momentsnip-bar,momentsnip-pill').forEach((e) => e.remove());
});

const model = (over: Partial<BarModel> = {}): BarModel => ({
  windowStart: 0,
  windowEnd: 120,
  range: { start: 30, end: 60 },
  playhead: 45,
  mode: 'fast',
  state: { kind: 'ready' },
  buffered: [[0, 120]],
  played: [],
  modeDetail: 'MP4 · 360p',
  marks: {},
  heights: [],
  height: null,
  maxClip: 600,
  ...over,
});

type Spies = { [K in keyof BarCallbacks]: ReturnType<typeof vi.fn> };
function calls(): Spies {
  return {
    onRangeChange: vi.fn(),
    onSave: vi.fn(),
    onCancel: vi.fn(),
    onClose: vi.fn(),
    onAction: vi.fn(),
    onPlaySelection: vi.fn(),
    onHeight: vi.fn(),
  };
}

function open(over: Partial<BarModel> = {}) {
  const cb = calls();
  const bar: ClipBar = createClipBar(model(over), cb as unknown as BarCallbacks);
  const root = roots.get(bar.el)!;
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector(s) as T;
  return { bar, cb, root, $ };
}
const key = (el: EventTarget, k: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, composed: true, cancelable: true, ...init }));

describe('createClipBar', () => {
  it('measures only the real initial slot, including a viewport-docked notice', () => {
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    try {
      const { bar, $ } = open();
      const measurements = () => rect.mock.contexts.filter((el) => el === $('.bar')).length;
      expect(measurements()).toBe(0);
      const viewport = { width: 1280, height: 800 };
      bar.place(new DOMRect(0, 0, 640, 360), viewport);
      expect(measurements()).toBe(1);
      expect($('.bar').style.width).toBe('640px');
      bar.place(new DOMRect(0, 801, 0, 0), viewport);
      expect(measurements()).toBe(2);
      expect($('.bar').style.width).toBe('960px');
      // No room below the player. Only measure the inset layout.
      bar.place(new DOMRect(0, 100, 900, 700), viewport);
      expect(measurements()).toBe(3);
      expect($('.bar').style.width).toBe('884px');
    } finally {
      rect.mockRestore();
    }
  });

  it('mounts a <momentsnip-bar> host with a closed shadow root and no custom element', () => {
    const { bar, root } = open();
    expect(bar.el.localName).toBe('momentsnip-bar');
    expect(bar.el.parentNode).toBe(document.documentElement);
    expect(bar.el.shadowRoot).toBeNull();
    expect(root.mode).toBe('closed');
    expect(customElements.get('momentsnip-bar')).toBeUndefined();
  });

  it('distinguishes an exact cut from the 5 ms tail after keyboard nudges', () => {
    const { $, root, bar } = open({ range: { start: 2, end: 8.005 } });
    const end = root.querySelectorAll('[role=slider]')[1]!;
    expect(end.getAttribute('aria-valuenow')).toBe('8.005');
    expect(end.getAttribute('aria-valuetext')).toBe('8.005 seconds');
    expect($('.out bdi').textContent).toBe('0:08.005');
    bar.update({ range: { start: 2, end: 8 } });
    expect(end.getAttribute('aria-valuetext')).toBe('8 seconds');
    expect($('.out bdi').textContent).toBe('0:08.0');
  });

  it('renders the range on two sliders, start first', () => {
    const { $, root } = open();
    const [s, e] = [...root.querySelectorAll('[role=slider]')];
    expect(s!.getAttribute('aria-valuenow')).toBe('30');
    expect(e!.getAttribute('aria-valuenow')).toBe('60');
    expect(s!.getAttribute('aria-valuemax')).toBe('59');
    expect(e!.getAttribute('aria-valuemin')).toBe('31');
    expect($('.save').textContent).toBeTruthy();
  });

  it('slider keys emit a commit for the moved edge', () => {
    const { root, cb } = open();
    const end = root.querySelectorAll<HTMLElement>('[role=slider]')[1]!;
    key(end, 'ArrowRight', { shiftKey: true });
    expect(cb.onRangeChange).toHaveBeenCalledWith({ start: 30, end: 61 }, 'end', 'commit');
    expect(end.getAttribute('aria-valuenow')).toBe('61');
  });

  it('Enter saves, Space plays the selection', () => {
    const { root, cb } = open();
    const start = root.querySelector<HTMLElement>('[role=slider]')!;
    key(start, 'Enter');
    expect(cb.onSave).toHaveBeenCalledTimes(1);
    key(start, ' ');
    expect(cb.onPlaySelection).toHaveBeenCalledTimes(1);
  });

  it('warns before Record instead starts a high-resolution take, even in fast copy mode', () => {
    const { bar, $ } = open({ highResolution: true, mode: 'fast' });
    bar.update({ state: { kind: 'notice', tone: 'warn', message: 'Copy failed.',
      actions: [{ id: 'record-instead', label: 'Record instead' }] } });
    const button = $('[data-id="record-instead"]');
    expect(button.getAttribute('aria-describedby')).toBe('pc-msg');
    expect($('#pc-msg').textContent).toBe('Copy failed. ' + t('recordQualityHint'));
    bar.update({ highResolution: false });
    expect($('#pc-msg').textContent).toBe('Copy failed.');
    expect($('[data-id="record-instead"]')).toBe(button);
    bar.update({ highResolution: true });
    expect($('#pc-msg').textContent).toBe('Copy failed. ' + t('recordQualityHint'));
  });

  it('offers the player quality tip only for high-resolution recording, without hiding rights or errors', () => {
    const { bar, $ } = open({ highResolution: true, mode: 'fast' });
    const message = () => $('#pc-msg').textContent;
    expect(message()).not.toContain('1080p');
    bar.update({ mode: 'record' });
    expect(message()).toContain('1080p');
    expect(message()).toContain(t('rightsLine'));
    bar.update({ highResolution: false });
    expect(message()).not.toContain('1080p');
    bar.update({ highResolution: true, state: { kind: 'notice', tone: 'error', message: 'Try again', actions: [] } });
    expect(message()).toBe('Try again');
  });

  it('the ready bar shows the rights line (R4)', () => {
    const { $ } = open();
    expect($('#pc-msg').textContent).toContain('Only clip video you have the right to use.');
    expect($('#pc-msg').hidden).toBe(false);
  });

  it('a range longer than the mode allows blocks Save and says why', () => {
    const { root, cb, $ } = open({ range: { start: 0, end: 100 }, maxClip: 60, mode: 'record' });
    expect($('.save').getAttribute('aria-disabled')).toBe('true');
    // The exact sentence: the rights line (the default text) must not pass for "says why".
    expect($('#pc-msg').textContent).toBe(t('noticeTooLong', formatDuration(60)));
    key(root.querySelector('[role=slider]')!, 'Enter');
    expect(cb.onSave).not.toHaveBeenCalled();
  });

  it('Esc from inside closes; while saving it cancels', () => {
    const { root, cb, bar } = open();
    const start = root.querySelector<HTMLElement>('[role=slider]')!;
    key(start, 'Escape');
    expect(cb.onClose).toHaveBeenCalledTimes(1);
    bar.update({ state: { kind: 'saving', fraction: 0.3 } });
    key(start, 'Escape');
    expect(cb.onCancel).toHaveBeenCalledTimes(1);
    expect(cb.onClose).toHaveBeenCalledTimes(1);
  });

  it('Esc typed in a page field is left alone', () => {
    const { cb } = open();
    const input = document.body.appendChild(document.createElement('input'));
    key(input, 'Escape');
    expect(cb.onClose).not.toHaveBeenCalled();
    input.remove();
  });

  it('renders every state', () => {
    const { bar, $, root } = open();
    const kind = () => $('.bar').dataset.kind;

    bar.update({ state: { kind: 'saving', fraction: 0.42 } });
    expect(kind()).toBe('saving');
    expect($('.save').textContent).toContain('42');
    expect($('.cancel').hidden).toBe(false);
    expect($('.close').hidden).toBe(true);

    bar.update({ state: { kind: 'recording', fraction: 0.4 } });
    expect(kind()).toBe('recording');
    expect($('.save').getAttribute('aria-disabled')).toBe('true');

    bar.update({ state: { kind: 'saved', filename: 'clip.mp4', actions: [] } });
    expect(kind()).toBe('saved');
    expect($('.toast').hidden).toBe(false);
    expect($('.toast').textContent).toContain('clip.mp4');
    expect($('.cancel').hidden).toBe(true);

    bar.update({ state: { kind: 'notice', tone: 'warn', message: 'Blocked here.', actions: [{ id: 'record', label: 'Record it instead' }] } as never });
    expect(kind()).toBe('notice');
    expect($('#pc-msg').textContent).toContain('Blocked here.');
    expect(root.querySelector('.acts [data-id=record]')).not.toBeNull();

    bar.update({ state: { kind: 'stop', reason: 'drm', message: 'Protected.' } });
    expect(kind()).toBe('stop');
    expect($('.stopm').hidden).toBe(false);
    expect($('.stopm').textContent).toContain('Protected.');
    expect($('[role=alert]').textContent).toContain('Protected.');

    bar.update({ state: { kind: 'ready' } });
    expect(kind()).toBe('ready');
  });

  it('shows the quality menu only when there is more than one height', () => {
    const { bar, root } = open();
    expect(root.querySelector('button.chip')).toBeNull();
    bar.update({ heights: [360, 720, 1080] });
    expect(root.querySelector('button.chip')).not.toBeNull();
  });

  it('destroy() removes the host, stops listening and cancels the frame', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cancelRaf = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);
    const { bar, root, cb } = open();
    const start = root.querySelector<HTMLElement>('[role=slider]')!;
    key(start, 'ArrowRight'); // schedules a frame
    bar.destroy();
    // The 140 ms exit motion runs first (no animationend in jsdom: the fallback timer finishes it).
    vi.advanceTimersByTime(250);
    expect(document.querySelector('momentsnip-bar')).toBeNull();
    expect(bar.el.isConnected).toBe(false);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    key(start, 'Enter');
    expect(cb.onClose).not.toHaveBeenCalled();
    expect(cb.onSave).not.toHaveBeenCalled();
    expect(cancelRaf).toHaveBeenCalled();
    expect(() => bar.destroy()).not.toThrow();
  });

  it.each([1, 10])('open and close %i time(s) leave no listener, observer, timer or node behind', (cycles) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Live registrations on any target (window, document, media queries, the bar's own nodes), including
    // removal through an AbortSignal, which never calls removeEventListener.
    type Reg = { target: EventTarget; type: string; fn: unknown; capture: boolean };
    const regs: Reg[] = [];
    const proto = EventTarget.prototype;
    const realAdd = proto.addEventListener;
    const realRemove = proto.removeEventListener;
    const capOf = (o?: boolean | EventListenerOptions): boolean => (typeof o === 'boolean' ? o : !!o?.capture);
    const drop = (target: EventTarget, type: string, fn: unknown, capture: boolean): void => {
      const i = regs.findIndex((r) => r.target === target && r.type === type && r.fn === fn && r.capture === capture);
      if (i >= 0) regs.splice(i, 1);
    };
    proto.addEventListener = function (this: EventTarget, type: string, fn: never, opts?: boolean | AddEventListenerOptions) {
      const capture = capOf(opts);
      const signal = typeof opts === 'object' ? opts.signal : undefined;
      if (fn && !signal?.aborted && !regs.some((r) => r.target === this && r.type === type && r.fn === fn && r.capture === capture)) {
        regs.push({ target: this, type, fn, capture });
        if (typeof opts === 'object' && opts.once) {
          realAdd.call(this, type, () => drop(this, type, fn, capture), { once: true, capture });
        }
        // Under vitest 4 the signal can be Node's own AbortSignal rather than a
        // jsdom EventTarget, so jsdom's addEventListener refuses it as `this`.
        // Listen through whichever kind it is, without being counted here.
        const onAbort = () => drop(this, type, fn, capture);
        if (signal instanceof EventTarget) realAdd.call(signal, 'abort', onAbort, { once: true });
        else (signal as AbortSignal | undefined)?.addEventListener('abort', onAbort, { once: true });
      }
      realAdd.call(this, type, fn, opts);
    };
    proto.removeEventListener = function (this: EventTarget, type: string, fn: never, opts?: boolean | EventListenerOptions) {
      drop(this, type, fn, capOf(opts));
      realRemove.call(this, type, fn, opts);
    };
    vi.stubGlobal('matchMedia', (q: string) => Object.assign(new EventTarget(), { matches: false, media: q }));
    // Live observations, per observer and target, as the browser keeps them.
    let observing = 0;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private targets = new Set<Element>();
        observe(el: Element) {
          if (!this.targets.has(el)) observing++;
          this.targets.add(el);
        }
        unobserve(el: Element) {
          if (this.targets.delete(el)) observing--;
        }
        disconnect() {
          observing -= this.targets.size;
          this.targets.clear();
        }
      },
    );
    // Every requested frame stays pending until it is cancelled.
    const pending = new Set<number>();
    let frames = 0;
    vi.stubGlobal('requestAnimationFrame', () => {
      pending.add(++frames);
      return frames;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
    try {
      const nodes = document.getElementsByTagName('*').length;
      for (let i = 0; i < cycles; i++) {
        const { bar, root } = open();
        // Exercise what adds work: a key schedules a frame and an announcement, the quality menu adds
        // listeners on its items, a saved toast arms its timer.
        key(root.querySelector('[role=slider]')!, 'ArrowRight');
        bar.update({ heights: [360, 720] });
        bar.update({ state: { kind: 'saved', filename: 'clip.mp4', actions: [] } });
        bar.destroy();
        expect(pending.size).toBe(0);
        vi.advanceTimersByTime(250);
      }
      expect(frames).toBeGreaterThan(0);
      expect(regs.map((r) => `${(r.target as Node).nodeName ?? r.target.constructor.name}:${r.type}`)).toEqual([]);
      expect(observing).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(document.getElementsByTagName('*').length).toBe(nodes);
      expect(document.querySelector('momentsnip-bar')).toBeNull();
    } finally {
      proto.addEventListener = realAdd;
      proto.removeEventListener = realRemove;
    }
  });
});

describe('bar fixes (review wave)', () => {
  it('Dismiss on a notice moves focus to Save instead of dropping it (#29)', () => {
    const { bar, root, $ } = open({
      state: { kind: 'notice', tone: 'warn', message: 'No range.', actions: [{ id: 'dismiss', label: 'Dismiss' }] },
    });
    const dismiss = root.querySelector<HTMLElement>('.acts [data-id=dismiss]')!;
    dismiss.focus();
    expect(root.activeElement).toBe(dismiss);
    bar.update({ state: { kind: 'ready' } });
    expect(dismiss.isConnected).toBe(false);
    expect(root.activeElement).toBe($('.save'));
  });

  it('keys the bar handles do not reach the page\'s bubble-phase shortcuts (#31)', () => {
    const { root, cb } = open();
    const page = vi.fn();
    document.addEventListener('keydown', page);
    const start = root.querySelector<HTMLElement>('[role=slider]')!;
    for (const k of ['i', 'O', ' ', 'Enter']) key(start, k);
    document.removeEventListener('keydown', page);
    expect(page).not.toHaveBeenCalled();
    expect(cb.onSave).toHaveBeenCalledTimes(1);
    expect(cb.onPlaySelection).toHaveBeenCalledTimes(1);
  });

  it('a saved toast with an action stays; one without hides after 6 s, not while hovered (#34)', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bar, $ } = open();
    bar.update({ state: { kind: 'saved', filename: 'a.mp4', actions: [{ id: 'open-handoff', label: 'Open Tiltup' }] } });
    vi.advanceTimersByTime(30_000);
    expect($('.toast').hidden).toBe(false);
    bar.update({ state: { kind: 'saving', fraction: 0 } });
    expect($('.toast').hidden).toBe(true);

    bar.update({ state: { kind: 'saved', filename: 'b.mp4', actions: [] } });
    $('.toast').dispatchEvent(new Event('pointerenter'));
    vi.advanceTimersByTime(7000);
    expect($('.toast').hidden).toBe(false);
    $('.toast').dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(6100);
    expect($('.toast').hidden).toBe(true);
    expect($('#pc-msg').hidden).toBe(false);
  });

  it('clears a refused-copy alert once the user starts recording', () => {
    const { bar, root } = open();
    const message = t('noticeRefused');
    bar.update({ state: { kind: 'notice', tone: 'error', message, actions: [] } });
    const alert = root.querySelector('[role=alert]')!;
    expect(alert.textContent).toBe(message);
    bar.update({ state: { kind: 'recording', fraction: 0 } });
    expect(alert.textContent).toBe('');
  });

  it('an info notice is announced politely (#36)', () => {
    const { bar, root } = open();
    const message = t('noticeVideoChanged');
    bar.update({ state: { kind: 'notice', tone: 'info', message, actions: [] } });
    expect(root.querySelector('[aria-live=polite]')!.textContent).toBe(message);
    expect(root.querySelector('[role=alert]')!.textContent).toBe('');
  });

  it('save-progress ticks do not re-place the bar (no forced layouts) (#41)', () => {
    let reads = 0;
    const measure = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
      reads++;
      return new DOMRect(0, 0, 640, 40.25);
    });
    try {
      const { bar } = open();
      bar.place(new DOMRect(0, 0, 640, 360), { width: 1280, height: 800 });
      bar.update({ state: { kind: 'saving', fraction: 0 } });
      expect(reads).toBeGreaterThan(0); // a new kind may change the height: placed again
      reads = 0;
      for (const f of [0.1, 0.2, 0.3, 0.4]) bar.update({ state: { kind: 'saving', fraction: f } });
      expect(reads).toBe(0);
    } finally {
      measure.mockRestore();
    }
  });

  it('a same-kind change that can alter the height re-places the bar; a range drag that keeps the line does not', () => {
    let reads = 0;
    const measure = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
      reads++;
      return new DOMRect(0, 0, 640, 40.25);
    });
    try {
      const { bar } = open({ maxClip: 60 });
      bar.place(new DOMRect(0, 0, 640, 360), { width: 1280, height: 800 });
      bar.update({ state: { kind: 'notice', tone: 'info', message: 'Video changed.', actions: [] } });
      reads = 0;
      bar.update({
        state: { kind: 'notice', tone: 'error', message: 'A much longer error sentence.', actions: [{ id: 'retry', label: 'Retry' }] },
      });
      expect(reads).toBeGreaterThan(0); // notice -> notice
      bar.update({ state: { kind: 'stop', reason: 'blocked-host', message: 'Short.' } });
      reads = 0;
      bar.update({ state: { kind: 'stop', reason: 'drm', message: 'A longer stop sentence than before.' } });
      expect(reads).toBeGreaterThan(0); // stop -> stop
      const b2 = open({ maxClip: 60 }).bar;
      b2.place(new DOMRect(0, 0, 640, 360), { width: 1280, height: 800 });
      reads = 0;
      b2.update({ range: { start: 30, end: 50 } });
      expect(reads).toBe(0); // same message line
      b2.update({ range: { start: 0, end: 100 } });
      expect(reads).toBeGreaterThan(0); // the length warning replaced the rights line
    } finally {
      measure.mockRestore();
    }
  });

  it('while the selection plays, the control shows Pause with its name and still calls the same callback', () => {
    const { $, bar, cb } = open();
    const play = $<HTMLButtonElement>('.play');
    const icon = play.innerHTML;
    expect(play.getAttribute('aria-label')).toBe(t('barPlaySelection'));
    bar.update({ playingSelection: true });
    expect(play.getAttribute('aria-label')).toBe(t('barPauseSelection'));
    expect(play.getAttribute('aria-label')).toBe('Pause selection');
    expect(play.title).toBe(t('barPauseSelection'));
    expect(play.innerHTML).not.toBe(icon);
    play.click();
    expect(cb.onPlaySelection).toHaveBeenCalledTimes(1);
    bar.update({ playingSelection: false });
    expect(play.getAttribute('aria-label')).toBe(t('barPlaySelection'));
    expect(play.innerHTML).toBe(icon);
  });

  it('the same range sent again (a live window sliding) is not re-announced (#42)', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bar, root } = open();
    const live = root.querySelector('[aria-live=polite]')!;
    vi.advanceTimersByTime(1000);
    bar.update({ windowStart: 2, windowEnd: 122, range: { start: 30, end: 60 } });
    vi.advanceTimersByTime(1000);
    expect(live.textContent).toBe('');
    bar.update({ range: { start: 31, end: 60 } });
    vi.advanceTimersByTime(1000);
    expect(live.textContent).not.toBe('');
  });

  it('a device-pixel-ratio change without a resize re-sizes the canvas (#44)', () => {
    const mqs = new Map<string, () => void>();
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: false,
      media: q,
      addEventListener: (_: string, fn: () => void) => mqs.set(q, fn),
      removeEventListener() {},
    }));
    const { $ } = open();
    Object.defineProperty($('.tl'), 'clientWidth', { configurable: true, value: 500 });
    vi.stubGlobal('devicePixelRatio', 2);
    mqs.get('(resolution: 1dppx)')!();
    expect($<HTMLCanvasElement>('canvas').width).toBe(1000);
    // Re-armed for the new ratio.
    expect(mqs.has('(resolution: 2dppx)')).toBe(true);
  });

  it('a drag reads the canvas box once, and again after the bar is re-placed mid-drag', () => {
    const { bar, $ } = open();
    bar.place(new DOMRect(0, 0, 640, 360), { width: 1280, height: 800 });
    const tl = $('.tl');
    const canvas = $('canvas');
    let left = 0;
    let reads = 0;
    canvas.getBoundingClientRect = () => (reads++, new DOMRect(left, 0, 600, 40));
    tl.setPointerCapture = () => {};
    const ptr = (type: string, x: number) =>
      tl.dispatchEvent(
        Object.assign(new MouseEvent(type, { clientX: x, clientY: 30, button: 0, bubbles: true, cancelable: true }), {
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
    ptr('pointerdown', 300);
    ptr('pointermove', 310);
    ptr('pointermove', 320);
    expect(reads).toBe(1);
    left = 200; // a scroll or fullscreen change moves the bar during the drag
    bar.place(new DOMRect(200, 0, 640, 360), { width: 1280, height: 800 });
    reads = 0;
    ptr('pointermove', 530);
    ptr('pointermove', 540);
    expect(reads).toBe(1);
    ptr('pointerup', 540);
  });

  it('the saved toast sits in the message row in place of the rights line (#50)', () => {
    const { bar, $ } = open();
    bar.update({ state: { kind: 'saved', filename: 'clip.mp4', actions: [] } });
    expect($('.toast').parentElement!.classList.contains('msgrow')).toBe(true);
    expect($('#pc-msg').hidden).toBe(true);
    expect($('.toast b').title).toBe('clip.mp4');
  });

  it('with a hand-off address, the toast says to choose the file in the editor (#57)', () => {
    const { bar, $ } = open();
    const handoff = [{ id: 'open-handoff' as const, label: t('actionOpenHandoff') }];
    bar.update({ state: { kind: 'saved', filename: 'clip.mp4', actions: handoff, confirmed: true } });
    expect($('.toast .tt').textContent).toBe(t('toastSavedHandoff', 'clip.mp4'));
    expect($('.toast .tt').textContent).toMatch(/choose the file/);
    bar.update({ state: { kind: 'saved', filename: 'clip2.mp4', actions: [], confirmed: true } });
    expect($('.toast .tt').textContent).toBe(t('toastSaved', 'clip2.mp4'));
    bar.update({ state: { kind: 'saved', filename: 'clip3.mp4', actions: handoff } });
    expect($('.toast .tt').textContent).toBe(t('toastStartedHandoff', 'clip3.mp4'));
    expect($('.toast .tt').textContent).toMatch(/choose the file/);
  });

  it('shows the slider and close keys without changing the controls or their names', () => {
    const { $, root } = open();
    expect($('#pc-msg').textContent).toContain('← → Move focused handle · Esc Close');
    for (const h of root.querySelectorAll('[role=slider]')) expect(h.getAttribute('title')).toBe(t('rangeKeys'));
    expect($('.close').title).toBe('Close (Esc)');
  });

  it('the toast and the announcement say saved only when Chrome reported the download complete', () => {
    const { bar, $, root } = open();
    const live = root.querySelector('[aria-live=polite]')!;
    // A page-side save: the page handed the file to the browser and cannot see how the download ends.
    bar.update({ state: { kind: 'saved', filename: 'a.mp4', actions: [] } });
    expect($('.toast .tt').textContent).toBe(t('toastStarted', 'a.mp4'));
    expect($('.toast .tt').textContent).toBe('Download started: a.mp4. Check Downloads.');
    expect($('.toast b').textContent).toBe('a.mp4');
    expect(live.textContent).toBe(t('ariaStarted'));
    bar.update({ state: { kind: 'saving', fraction: 0 } });
    // An extension save: chrome.downloads reported it complete.
    bar.update({ state: { kind: 'saved', filename: 'b.mp4', actions: [], confirmed: true } });
    expect($('.toast .tt').textContent).toBe(t('toastSaved', 'b.mp4'));
    expect(live.textContent).toBe(t('ariaSaved'));
  });

  it('the toast symbol and state follow the download: the green check only for one Chrome reported complete', () => {
    const { bar, $, root } = open();
    const d = (svg: string) => / d="([^"]+)"/.exec(svg)![1];
    const shown = () => root.querySelector('.toast:not([hidden]) .ti path')?.getAttribute('d');
    // A page-side save: the neutral arrow, no done state.
    bar.update({ state: { kind: 'saved', filename: 'a.mp4', actions: [] } });
    expect(shown()).toBe(d(DOWN));
    expect($('.toast').hasAttribute('data-done')).toBe(false);
    bar.update({ state: { kind: 'saving', fraction: 0 } });
    // A managed download Chrome reported complete: the check and the done state.
    bar.update({ state: { kind: 'saved', filename: 'b.mp4', actions: [], confirmed: true } });
    expect(shown()).toBe(d(CHECK));
    expect($('.toast').hasAttribute('data-done')).toBe(true);
    // An interrupted download ends as a notice (ext-clip settle → noticeSaveInterrupted), never as saved.
    bar.update({ state: { kind: 'notice', tone: 'error', message: t('noticeSaveInterrupted'), actions: [] } });
    expect(root.querySelector('.toast:not([hidden])')).toBeNull();
    expect($('#pc-msg').textContent).toBe(t('noticeSaveInterrupted'));
  });

  it('Save is described by the mode and the message, so the mode is named whatever the chip shows', () => {
    const { bar, $ } = open();
    expect($('.save').getAttribute('aria-describedby')).toBe('pc-mode pc-msg');
    expect($('#pc-mode').textContent).toContain(t('modeFast'));
    bar.update({ mode: 'record', modeDetail: t('modeRecordDetail', '30 s') });
    expect($('#pc-mode').textContent).toBe(`${t('modeRecord')} · takes 30 s`);
  });

  it.each([true, false])('a 61 s selection keeps the ordinary save messages (hand-off: %s)', (handoff) => {
    const { bar, $, cb } = open({ handoff, range: { start: 0, end: 61 } });
    expect($('#pc-msg').textContent).toContain(t('rightsLine'));
    expect($('.save').getAttribute('aria-disabled')).toBeNull();
    $('.save').click();
    expect(cb.onSave).toHaveBeenCalledTimes(1);

    const actions = handoff ? [{ id: 'open-handoff' as const, label: t('actionOpenHandoff') }] : [];
    bar.update({ state: { kind: 'saved', filename: 'c.mp4', actions, confirmed: true } });
    expect($('.toast .tt').textContent).toBe(t(handoff ? 'toastSavedHandoff' : 'toastSaved', 'c.mp4'));
    bar.update({ state: { kind: 'saved', filename: 'd.mp4', actions } });
    expect($('.toast .tt').textContent).toBe(t(handoff ? 'toastStartedHandoff' : 'toastStarted', 'd.mp4'));
  });

  it("a notice's primary action is the one lime action: Save goes quiet next to it", () => {
    const { bar, $ } = open();
    bar.update({
      state: { kind: 'notice', tone: 'warn', message: 'x', actions: [{ id: 'record-instead', label: t('actionRecordInstead'), primary: true }] },
    });
    expect($('.act.primary').textContent).toBe(t('actionRecordInstead'));
    expect($('.bar').matches('[data-kind=notice]:has(.act.primary)')).toBe(true);
  });

  it('close plays the exit motion, then leaves nothing; a second destroy and a re-open are safe (#55)', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bar, $, cb } = open();
    bar.destroy();
    expect(bar.el.isConnected).toBe(true);
    expect(bar.el.hasAttribute('inert')).toBe(true);
    expect($('.bar').classList.contains('out')).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(cb.onClose).not.toHaveBeenCalled();
    expect(() => bar.destroy()).not.toThrow();
    const again = open();
    vi.advanceTimersByTime(250);
    expect(bar.el.isConnected).toBe(false);
    expect(again.bar.el.isConnected).toBe(true);
    expect(document.querySelectorAll('momentsnip-bar').length).toBe(1);
    again.bar.destroy();
    vi.advanceTimersByTime(250);
    expect(document.querySelectorAll('momentsnip-bar').length).toBe(0);
  });

  it('close is immediate under reduced motion (#55)', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduced-motion'), media: q, addEventListener() {}, removeEventListener() {} }));
    const { bar } = open();
    bar.destroy();
    expect(bar.el.isConnected).toBe(false);
  });

  it('a stop is a compact message, at most 480 px, centred where the bar would be', () => {
    const { bar, $ } = open({ state: { kind: 'stop', reason: 'no-video', message: 'No video found on this page.' } });
    bar.place(new DOMRect(0, 801, 0, 0), { width: 1280, height: 800 });
    expect($('.bar').style.width).toBe('480px');
    expect($('.bar').style.left).toBe('400px');
    bar.place(new DOMRect(100, 100, 300, 200), { width: 1280, height: 800 });
    expect(parseFloat($('.bar').style.width)).toBeLessThanOrEqual(480);
  });

  it("a second stop replaces the first one's sentence", () => {
    const { bar, $ } = open({ state: { kind: 'stop', reason: 'drm', message: 'Protected.' } });
    bar.update({ state: { kind: 'stop', reason: 'blocked-host', message: 'Off on this site.' } });
    expect($('.stopm').textContent).toBe('Off on this site.');
  });

  it('Save carries only its label; the width sizers are hidden from text and names', () => {
    const { $, root } = open();
    expect($('.save').textContent).toBe(t('barSave'));
    const sizers = [...root.querySelectorAll<HTMLElement>('.save .sz, .szc')];
    expect(sizers.length).toBe(5);
    for (const s of sizers) expect(s.getAttribute('aria-hidden')).toBe('true');
    expect(sizers.map((s) => s.dataset.a)).toContain(t('recordingProgress', ['5:00', '5:00']));
  });

  it('the mode chip keeps its full text in its title when it truncates', () => {
    const { $ } = open({ modeDetail: 'HLS · 1080p', heights: [1080, 720] });
    expect($('.chip').title.startsWith('Fast copy · HLS · 1080p')).toBe(true);
    expect($('.chip').textContent).toContain('Fast copy · HLS · 1080p');
  });

  it('quality menu: Best names the height it resolves to, and only the checked item shows its check', () => {
    const { root } = open({ modeDetail: 'HLS · 1080p', heights: [1080, 720], height: null });
    const items = [...root.querySelectorAll<HTMLElement>('.menu button')];
    expect(items.map((i) => i.textContent)).toEqual([t('qualityBestHeight', '1080'), t('qualityHeight', '1080'), t('qualityHeight', '720')]);
    expect(t('qualityBestHeight', '1080')).toBe('Highest available · 1080p');
    expect(items.map((i) => i.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    // Every item carries the check so the labels line up; CSS hides it unless aria-checked is true.
    for (const i of items) expect(i.querySelector('svg')).not.toBeNull();
  });

  it('quality menu in the closed root: a press on an item keeps it open for the click, a press elsewhere closes it', () => {
    const { root, cb, $ } = open({ modeDetail: 'HLS · 1080p', heights: [1080, 720], height: null });
    const chip = $<HTMLButtonElement>('button.chip');
    const menu = $('.menu');
    const press = (el: EventTarget) => el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true, button: 0 }));
    chip.click();
    expect(menu.hidden).toBe(false);
    const item = root.querySelectorAll<HTMLElement>('.menu button')[2]!;
    press(item);
    expect(menu.hidden).toBe(false);
    item.click();
    expect(cb.onHeight).toHaveBeenCalledWith(720);
    expect(menu.hidden).toBe(true);
    // Inside the bar away from the chip, and outside the bar: both close it.
    chip.click();
    press($('.save'));
    expect(menu.hidden).toBe(true);
    chip.click();
    press(document.body);
    expect(menu.hidden).toBe(true);
    // A press on the chip leaves the toggle to its click, which closes the menu.
    chip.click();
    press(chip);
    chip.click();
    expect(menu.hidden).toBe(true);
  });

  it('quality menu in a scrolling bar: opens below when it does not fit above, capped to the room there', () => {
    const { root, $ } = open({ modeDetail: 'HLS · 1080p', heights: [1080, 720, 360], height: null });
    const rect = (el: Element, top: number, bottom: number) =>
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top, bottom } as DOMRect);
    const menu = $('.menu');
    Object.defineProperty(menu, 'offsetHeight', { configurable: true, value: 130 });
    rect($('.bar'), 8, 192);
    const qw = rect($('.qw'), 65, 91);
    const chip = () => root.querySelector<HTMLButtonElement>('button.chip')!;
    // Not scrolling: the bar does not clip, so the menu opens above as always.
    chip().click();
    expect([menu.classList.contains('down'), menu.style.maxHeight]).toEqual([false, '']);
    chip().click();
    // Scrolling (tight), 49 px above and 93 px below: below, capped to 93 px (it scrolls).
    $('.bar').classList.add('tight');
    chip().click();
    expect([menu.classList.contains('down'), menu.style.maxHeight]).toEqual([true, '93px']);
    chip().click();
    // It fits above: above, as always.
    qw.mockReturnValue({ top: 150, bottom: 176 } as DOMRect);
    chip().click();
    expect([menu.classList.contains('down'), menu.style.maxHeight]).toEqual([false, '134px']);
  });

  it('a height picked from the menu keeps focus on the quality chip after it re-renders', () => {
    const { bar, root, cb, $ } = open({ modeDetail: 'HLS · 1080p', heights: [1080, 720], height: null });
    cb.onHeight.mockImplementation((h: number | null) => bar.update({ height: h, modeDetail: `HLS · ${h ?? 1080}p` }));
    const old = $<HTMLButtonElement>('button.chip');
    old.click();
    expect(root.activeElement?.closest('.menu')).not.toBeNull();
    // Enter on a menu item fires its click.
    root.querySelectorAll<HTMLElement>('.menu button')[2]!.click();
    const chip = $<HTMLButtonElement>('button.chip');
    expect(chip).not.toBe(old);
    expect(root.activeElement).toBe(chip);
    // Focus the user moved elsewhere stays there.
    $('.save').focus();
    bar.update({ height: 1080, modeDetail: 'HLS · 1080p' });
    expect(root.activeElement).toBe($('.save'));
  });

  it('a second pointer cannot move or end the drag the first one started', () => {
    const { $, cb } = open();
    const tl = $('.tl');
    $('canvas').getBoundingClientRect = () => new DOMRect(0, 0, 600, 40);
    tl.setPointerCapture = () => {};
    const ptr = (type: string, x: number, pointerId: number) =>
      tl.dispatchEvent(
        Object.assign(new MouseEvent(type, { clientX: x, clientY: 30, button: 0, bubbles: true, cancelable: true }), {
          pointerId,
          pointerType: 'mouse',
        }),
      );
    ptr('pointerdown', 300, 1);
    ptr('pointerdown', 100, 2);
    ptr('pointermove', 400, 2);
    ptr('pointerup', 400, 2);
    ptr('lostpointercapture', 400, 2);
    expect(cb.onRangeChange).not.toHaveBeenCalled();
    ptr('pointermove', 350, 1);
    expect(cb.onRangeChange).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 'drag');
    ptr('pointerup', 350, 1);
    expect(cb.onRangeChange).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 'commit');
  });

  it('with the handles close together a press takes the handle whose pill is nearer, not the one on top', () => {
    const { $, root } = open();
    const tl = $('.tl');
    tl.setPointerCapture = () => {};
    const [hs, he] = [...root.querySelectorAll<HTMLElement>('.h')] as [HTMLElement, HTMLElement];
    // 44 px touch targets on pills 16 px apart: the end handle's box covers the start pill's centre.
    hs.getBoundingClientRect = () => new DOMRect(100 - 22, 18, 44, 44);
    he.getBoundingClientRect = () => new DOMRect(116 - 22, 18, 44, 44);
    const ptr = (el: HTMLElement, type: string, x: number) =>
      el.dispatchEvent(
        Object.assign(new MouseEvent(type, { clientX: x, clientY: 40, button: 0, bubbles: true, cancelable: true }), {
          pointerId: 1,
          pointerType: 'touch',
        }),
      );
    ptr(he, 'pointerdown', 101);
    expect(root.activeElement).toBe(hs);
    ptr(tl, 'pointerup', 101);
    ptr(he, 'pointerdown', 112);
    expect(root.activeElement).toBe(he);
    ptr(tl, 'pointerup', 112);
  });

  it('"Whole video" is reachable by keyboard, so the zoom can be undone without a mouse', () => {
    const { $ } = open();
    expect($('.whole').hasAttribute('tabindex')).toBe(false);
  });
});

describe('createPill', () => {
  it('is a tiny closed-shadow button over the video that calls onClick', () => {
    const onClick = vi.fn();
    const pill = createPill({ label: 'Clip', ariaLabel: 'Clip this video', onClick });
    expect(pill.el.localName).toBe('momentsnip-pill');
    expect(pill.el.shadowRoot).toBeNull();
    const btn = roots.get(pill.el)!.querySelector('button')!;
    expect(btn.getAttribute('aria-label')).toBe('Clip this video');
    expect(btn.textContent).toContain('Clip');
    pill.place({ left: 5, top: 6, width: 300, height: 200 } as DOMRectReadOnly);
    expect(pill.el.style.left).toBe('5px');
    expect(pill.el.style.width).toBe('300px');
    btn.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    pill.focus();
    expect(roots.get(pill.el)!.activeElement).toBe(btn);
    pill.destroy();
    expect(pill.el.isConnected).toBe(false);
    btn.click();
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
