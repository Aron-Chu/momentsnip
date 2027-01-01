// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BarCallbacks, BarModel, ClipBar } from '../../src/shared/contracts';
import { t } from '../../src/shared/i18n';
import { formatDuration } from '../../src/shared/time';
import { createClipBar } from '../../src/ui/bar';
import { CHECK, DOWN } from '../../src/ui/icons';
import { barCSS } from '../../src/ui/styles.js';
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

function open(over: Partial<BarModel> = {}, player?: HTMLVideoElement) {
  const cb = calls();
  const bar: ClipBar = createClipBar(model(over), cb as unknown as BarCallbacks, player);
  const root = roots.get(bar.el)!;
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector(s) as T;
  return { bar, cb, root, $ };
}
const key = (el: EventTarget, k: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, composed: true, cancelable: true, ...init }));

describe('createClipBar', () => {
  it('at rest the dock is placed without being measured; with its line open it is measured once a time', () => {
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    try {
      const { bar, $ } = open();
      const measurements = () => rect.mock.contexts.filter((el) => el === $('.bar')).length;
      const viewport = { width: 1280, height: 800 };
      bar.place(new DOMRect(0, 0, 640, 360), viewport);
      expect($('.bar').style.width).toBe('640px');
      bar.place(new DOMRect(0, 801, 0, 0), viewport);
      expect($('.bar').style.width).toBe('960px');
      bar.place(new DOMRect(0, 100, 900, 700), viewport);
      expect($('.bar').style.width).toBe('884px');
      expect(measurements()).toBe(0);
      $('.more').click();
      expect(measurements()).toBe(1);
      bar.place(new DOMRect(0, 0, 640, 360), viewport);
      expect(measurements()).toBe(2);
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

  it('Enter opens the line that says what will be saved, then saves; Space plays the selection', () => {
    const { root, cb, $ } = open();
    const start = root.querySelector<HTMLElement>('[role=slider]')!;
    expect($('.bar').classList.contains('slim')).toBe(true);
    key(start, 'Enter');
    expect(cb.onSave).not.toHaveBeenCalled();
    expect($('.bar').classList.contains('slim')).toBe(false);
    key(start, 'Enter');
    expect(cb.onSave).toHaveBeenCalledTimes(1);
    key(start, ' ');
    expect(cb.onPlaySelection).toHaveBeenCalledTimes(1);
  });

  it('a held Space plays or pauses once', () => {
    const { root, cb } = open();
    const start = root.querySelector<HTMLElement>('[role=slider]')!;
    key(start, ' ');
    for (let i = 0; i < 5; i++) key(start, ' ', { repeat: true });
    expect(cb.onPlaySelection).toHaveBeenCalledTimes(1);
  });

  it('I and O take the frame on show, not the last position the bar was told', () => {
    const video = document.body.appendChild(document.createElement('video'));
    let at = 47.25;
    Object.defineProperty(video, 'currentTime', { get: () => at, set() {} });
    const cb = calls();
    const bar = createClipBar(model(), cb as unknown as BarCallbacks, undefined, video);
    const start = roots.get(bar.el)!.querySelector<HTMLElement>('[role=slider]')!;
    key(start, 'i');
    expect(cb.onRangeChange).toHaveBeenLastCalledWith({ start: 47.25, end: 60 }, 'start', 'commit');
    at = 52.5;
    key(start, 'o');
    expect(cb.onRangeChange).toHaveBeenLastCalledWith({ start: 47.25, end: 52.5 }, 'end', 'commit');
    video.remove();
  });

  describe('a written time can be typed over', () => {
    const field = (over: Partial<BarModel> = {}, which = '.in bdi') => {
      const o = open({ range: { start: 30, end: 90 }, windowEnd: 7200, maxClip: 600, ...over });
      const el = o.$(which);
      el.tabIndex = 0;
      const type = (text: string, k = 'Enter') => {
        el.focus();
        el.textContent = text;
        key(el, k);
      };
      return { ...o, el, type, shown: () => el.textContent };
    };

    it('names each time after its edge and offers it as a text field', () => {
      const { root } = open();
      const fields = [...root.querySelectorAll('.ro bdi')].slice(0, 2) as HTMLElement[];
      expect(fields.map((f) => f.ariaLabel)).toEqual([t('ariaStart'), t('ariaEnd')]);
      expect(fields.map((f) => f.role)).toEqual(['textbox', 'textbox']);
      expect(fields.map((f) => f.contentEditable)).toEqual(['plaintext-only', 'plaintext-only']);
    });

    it.each([
      ['45', 45],
      ['0:45.5', 45.5],
      ['0:45,25', 45.25],
      ['1:02.125', 62.125],
      ['0:01:02', 62],
    ])('Enter sets the start to %s and goes back to its handle', (text, start) => {
      const { type, cb, root } = field();
      type(text);
      expect(cb.onRangeChange).toHaveBeenLastCalledWith({ start, end: 90 }, 'start', 'commit');
      expect(root.activeElement).toBe(root.querySelector('[role=slider]'));
      expect(cb.onSave).not.toHaveBeenCalled();
    });

    it('sets the end, hours and all', () => {
      const { type, cb } = field({ range: { start: 3600, end: 3700 } }, '.out bdi');
      type('1:02:03.5');
      expect(cb.onRangeChange).toHaveBeenLastCalledWith({ start: 3600, end: 3723.5 }, 'end', 'commit');
    });

    it('leaves the clip alone for something that is no time, for Esc and on leaving', () => {
      const { type, cb, shown, el, root } = field();
      const before = shown();
      type('soon');
      expect(shown()).toBe(before);
      type('55', 'Escape');
      expect(shown()).toBe(before);
      expect(root.activeElement).toBe(root.querySelector('[role=slider]'));
      el.focus();
      el.textContent = '55';
      el.blur();
      expect(shown()).toBe(before);
      expect(cb.onRangeChange).not.toHaveBeenCalled();
      expect(cb.onClose).not.toHaveBeenCalled();
    });

    it('is not overwritten while the page plays on, and hides its keys from the page and the bar', () => {
      const { el, bar, cb } = field();
      const seen = vi.fn();
      window.addEventListener('keydown', seen);
      el.focus();
      el.textContent = '1:';
      bar.update({ playhead: 46, range: { start: 31, end: 90 } });
      expect(el.textContent).toBe('1:');
      for (const k of ['1', 'k', 'i', 'o', ' ', 'ArrowRight']) key(el, k);
      expect(seen).not.toHaveBeenCalled();
      expect(cb.onPlaySelection).not.toHaveBeenCalled();
      expect(cb.onRangeChange).not.toHaveBeenCalled();
      window.removeEventListener('keydown', seen);
    });

    it('does nothing while the clip is being saved', () => {
      const { type, bar, cb } = field();
      bar.update({ state: { kind: 'saving', fraction: 0.2 } });
      type('45');
      expect(cb.onRangeChange).not.toHaveBeenCalled();
    });
  });

  describe('until a first clip is saved', () => {
    const start = async (saved: Record<string, unknown>, over: Partial<BarModel> = {}, set = vi.fn(async () => {})) => {
      vi.stubGlobal('chrome', { storage: { local: { get: vi.fn(async () => saved), set } } });
      const o = open(over, document.createElement('video'));
      await vi.waitFor(() => expect(o.$('.bar').classList.contains('wait')).toBe(false));
      return { ...o, set, unfolded: () => !o.$('.bar').classList.contains('slim') };
    };
    const saved = { state: { kind: 'saved', filename: 'a.mp4', actions: [] } } as Partial<BarModel>;

    it('opens with its line and says what to do', async () => {
      const { $, unfolded } = await start({});
      expect(unfolded()).toBe(true);
      expect($('.msg').textContent).toContain(t('firstSteps'));
    });

    it('says it no more afterwards, here and in the next bar', async () => {
      const { $, bar, set } = await start({});
      bar.update(saved);
      expect(set).toHaveBeenCalledExactlyOnceWith({ clipped: true });
      bar.update({ state: { kind: 'ready' } });
      expect($('.msg').textContent).not.toContain(t('firstSteps'));
      const next = await start({ clipped: true });
      expect(next.unfolded()).toBe(false);
      expect(next.$('.msg').textContent).not.toContain(t('firstSteps'));
    });

    it('says a clip was saved also when the extension was updated meanwhile', async () => {
      const { bar, $ } = await start({}, {}, vi.fn(() => { throw new Error('Extension context invalidated.'); }));
      expect(() => bar.update(saved)).not.toThrow();
      await new Promise((r) => setTimeout(r));
      expect($('.bar').textContent).toContain('a.mp4');
    });
  });

  it.each([true, false])('a stop has its settings, its Close and what helps in one place, also with a film strip (%s)', (strip) => {
    const { $, bar } = open({}, strip ? document.createElement('video') : undefined);
    bar.update({ state: { kind: 'stop', reason: 'blocked-host', message: 'no', actions: [{ id: 'open-player', label: 'Open', primary: true }] } });
    expect([...$('.row').children].slice(-3)).toEqual([$('.settings'), $('.end'), $('.acts')]);
    expect($('.acts').textContent).toBe('Open');
  });

  describe('the gear turns the bar over', () => {
    const turnOver = async (over: Partial<BarModel> = {}, view: Record<string, unknown> = {}) => {
      const store: Record<string, unknown> = { barView: { quiet: true, width: 500, ...view } };
      const set = vi.fn(async (v: object) => void Object.assign(store, v));
      vi.stubGlobal('chrome', { storage: { local: { get: vi.fn(async () => ({ ...store })), set } } });
      const o = open(over);
      await vi.waitFor(() => expect(o.$('.bar').classList.contains('wait')).toBe(false));
      o.$('.settings').focus();
      o.$('.settings').click();
      await vi.waitFor(() => expect(o.$('.back')).not.toBeNull());
      const [hover, quiet, detail, mascot] = o.root.querySelectorAll<HTMLInputElement>('.back input');
      return { ...o, store, set, hover: hover!, quiet: quiet!, mascot: mascot!, detail: detail!, corner: o.$<HTMLSelectElement>('.back select') };
    };

    it('shows what is changed most, as it is set now, and starts there', async () => {
      const { $, root, cb, quiet, detail, hover } = await turnOver({ allSites: true });
      expect(cb.onAction).not.toHaveBeenCalled();
      expect($('.bar').classList.contains('turned')).toBe(true);
      expect([...$('.back').querySelectorAll('label')].map((l) => l.querySelector('span')!.textContent)).toEqual(
        ['hoverLabel', 'sideLabel', 'quietLabel', 'viewMode', 'mascotLabel'].map((k) => t(k as never)));
      expect([hover.checked, quiet.checked, detail.checked]).toEqual([true, true, false]);
      // Quiet mode hides the Clip button, so its two settings wait.
      expect(hover.disabled).toBe(true);
      expect(root.activeElement).toBe(quiet);
    });

    it('saves a change at once, keeps the rest of the view, and applies quiet to the bar on show', async () => {
      const { $, store, quiet } = await turnOver({}, { follow: false });
      expect($('.bar').hasAttribute('data-quiet')).toBe(true);
      quiet.click();
      await vi.waitFor(() => expect((store.barView as { quiet: boolean }).quiet).toBe(false));
      expect(store.barView).toMatchObject({ width: 500, follow: false, hover: true, right: false, detail: false });
      expect($('.bar').hasAttribute('data-quiet')).toBe(false);
    });

    it('the mascot is off until someone turns it on, and quiet mode puts it away without forgetting that', async () => {
      // Turned over at once: jsdom has no animations.
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: /reduced-motion/.test(q), media: q, addEventListener() {}, removeEventListener() {} }));
      const { $, store, quiet, mascot } = await turnOver({}, { quiet: false });
      const view = () => store.barView as { mascot?: boolean };
      expect([mascot.checked, $('.pet').hasAttribute('hidden')]).toEqual([false, true]);
      mascot.click();
      await vi.waitFor(() => expect(view().mascot).toBe(true));
      expect($('.pet').hasAttribute('hidden')).toBe(false);
      quiet.click();
      await vi.waitFor(() => expect($('.pet').hasAttribute('hidden')).toBe(true));
      expect([mascot.checked, mascot.disabled, view().mascot]).toEqual([true, true, true]);
    });

    it('puts a switch back and says so when it could not be saved', async () => {
      const { $, set, detail } = await turnOver();
      set.mockRejectedValueOnce(new Error('full'));
      detail.click();
      await vi.waitFor(() => expect($('.back [role=status]').textContent).toBe(t('viewError')));
      expect(detail.checked).toBe(false);
    });

    it('leaves out the Clip button on videos while it has no access to pages', async () => {
      const { hover, corner } = await turnOver({ allSites: false });
      expect(hover.closest('label')!.hidden).toBe(true);
      expect(corner.closest('label')!.hidden).toBe(true);
    });

    it('Done and Escape turn it back, to the gear, without closing the bar', async () => {
      const { $, root, cb } = await turnOver();
      [...$('.back').querySelectorAll('button')].at(-1)!.click();
      expect($('.back')).toBeNull();
      expect($('.bar').classList.contains('turned')).toBe(false);
      expect(root.activeElement).toBe($('.settings'));
      $('.settings').click();
      await vi.waitFor(() => expect($('.back')).not.toBeNull());
      key($('.back input'), 'Escape');
      expect($('.back')).toBeNull();
      expect(cb.onClose).not.toHaveBeenCalled();
      key($('.settings'), 'Escape');
      expect(cb.onClose).toHaveBeenCalledOnce();
    });

    it('the clip keys do nothing there, and a stop shows its message', async () => {
      const { $, bar, cb, detail } = await turnOver();
      for (const k of ['i', 'o', ' ', 'Enter']) key(detail, k);
      expect(cb.onRangeChange).not.toHaveBeenCalled();
      expect(cb.onSave).not.toHaveBeenCalled();
      expect(cb.onPlaySelection).not.toHaveBeenCalled();
      bar.update({ state: { kind: 'stop', reason: 'drm', message: t('stopDrm') } });
      expect($('.back')).toBeNull();
      expect($('.stopm').hidden).toBe(false);
    });

    it('a message that sends people to settings: the gear opens the page with the switch, not the back', async () => {
      const { $, bar, cb } = await turnOver();
      bar.update({ state: { kind: 'notice', tone: 'warn', message: 'x', actions: [{ id: 'open-settings', label: 'y', primary: true }] } });
      expect($('.back')).toBeNull();
      $('.settings').click();
      await vi.waitFor(() => expect(cb.onAction).toHaveBeenCalledWith('open-settings'));
      expect($('.back')).toBeNull();
    });

    it('All settings opens the page', async () => {
      const { $, cb } = await turnOver();
      $('.back .act').click();
      expect(cb.onAction).toHaveBeenCalledWith('open-settings');
    });
  });

  it('settings sit on the first row, named, and open their page when the switches cannot be read', async () => {
    const { $, cb } = open();
    const settings = $<HTMLButtonElement>('.row .settings');
    expect(settings.closest('[hidden]')).toBeNull();
    expect(settings.getAttribute('aria-label')).toBe(t('actionSettings'));
    settings.click();
    await vi.waitFor(() => expect(cb.onAction).toHaveBeenCalledWith('open-settings'));
  });

  it('settings can be opened from a video Momentsnip will not save', async () => {
    const { $, cb } = open({ state: { kind: 'stop', reason: 'drm', message: t('stopDrm') } });
    const settings = $<HTMLButtonElement>('.settings');
    expect(settings.closest('[hidden]')).toBeNull();
    expect(settings.getAttribute('aria-label')).toBe(t('actionSettings'));
    settings.click();
    await vi.waitFor(() => expect(cb.onAction).toHaveBeenCalledWith('open-settings'));
  });

  it('shows the rights line alone, with keyboard guidance, whether or not the video can be copied', () => {
    const { bar, $ } = open();
    const msg = $('#pc-msg');
    expect(msg.firstChild?.textContent).toBe(t('rightsLine'));
    expect(msg.tabIndex).toBe(0);
    expect($('.guide').textContent).toContain(t('rangeKeys'));
    expect($('.acts').children).toHaveLength(0);
    bar.update({ mode: 'none', modeDetail: '' });
    expect(msg.textContent).toContain(t('rightsLine'));
    expect($('.acts').children).toHaveLength(0);
  });

  it('the ready bar shows the rights line (R4)', () => {
    const { $ } = open();
    expect($('#pc-msg').textContent).toContain('Only clip video you have the right to use.');
    expect($('#pc-msg').hidden).toBe(false);
  });

  it('a range longer than the mode allows blocks Save and says why', () => {
    const { root, cb, $ } = open({ range: { start: 0, end: 100 }, maxClip: 60 });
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

  it('a save that goes on by itself: Esc and Close leave it alone, only Cancel stops it', () => {
    const { root, cb, bar, $ } = open();
    bar.update({ state: { kind: 'saving', fraction: 0.3, free: true } });
    expect($('.close').hidden).toBe(false);
    expect($('.cancel').hidden).toBe(false);
    key(root.querySelector('[role=slider]')!, 'Escape');
    $('.close').click();
    expect(cb.onClose).toHaveBeenCalledTimes(2);
    expect(cb.onCancel).not.toHaveBeenCalled();
    $('.cancel').click();
    expect(cb.onCancel).toHaveBeenCalledTimes(1);
  });

  it('opens with the focus shown; a pointer takes the ring away, a key brings it back', () => {
    const { root, $ } = open({}, document.createElement('video'));
    expect($('.bar').classList.contains('keys')).toBe(true);
    window.dispatchEvent(new Event('pointermove'));
    expect($('.bar').classList.contains('keys')).toBe(false);
    key(root.querySelector('[role=slider]')!, 'ArrowRight');
    expect($('.bar').classList.contains('keys')).toBe(true);
    $('.bar').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect($('.bar').classList.contains('keys')).toBe(false);
  });

  it('a clip that failed on the side is said once, in every state, and in the warning colour', () => {
    const { bar, $, root } = open();
    const alert = root.querySelector('[role=alert]')!;
    bar.update({ state: { kind: 'saving', fraction: .2, free: true }, waiting: 1 });
    bar.update({ waiting: -1 });
    expect($('#pc-msg').textContent).toBe(t('setAsideFailed'));
    expect($('#pc-msg').dataset.tone).toBe('error');
    expect(alert.textContent).toBe(t('setAsideFailed'));
    alert.textContent = '';
    bar.update({ waiting: -1 });
    expect(alert.textContent).toBe('');
    bar.update({ state: { kind: 'ready' } });
    expect($('#pc-msg').textContent).toContain(t('setAsideFailed'));
    expect($('#pc-msg').dataset.tone).toBe('error');
    bar.update({ waiting: 0 });
    expect($('#pc-msg').dataset.tone).toBeUndefined();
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

    expect($('.save').getAttribute('aria-disabled')).toBe('true');

    bar.update({ state: { kind: 'saved', filename: 'clip.mp4', actions: [] } });
    expect(kind()).toBe('saved');
    expect($('.toast').hidden).toBe(false);
    expect($('.toast').textContent).toContain('clip.mp4');
    expect($('.cancel').hidden).toBe(true);

    bar.update({ state: { kind: 'notice', tone: 'warn', message: 'Blocked here.', actions: [{ id: 'retry', label: 'Try again' }] } });
    expect(kind()).toBe('notice');
    expect($('#pc-msg').textContent).toContain('Blocked here.');
    expect(root.querySelector('.acts [data-id=retry]')).not.toBeNull();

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

  it('a plain wheel over the strip is the page\'s own; with Ctrl it zooms', () => {
    const { $ } = open({ windowEnd: 40, range: { start: 0, end: 40 } });
    const wheel = (init: WheelEventInit) => {
      const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100, ...init });
      $('.tl').dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(wheel({})).toBe(false);
    expect(wheel({ deltaY: 0, deltaX: 100 })).toBe(false);
    expect(wheel({ ctrlKey: true })).toBe(true);
    expect(wheel({})).toBe(false);
    // Zoomed in, a sideways wheel moves the strip.
    expect(wheel({ deltaY: 0, deltaX: 100 })).toBe(true);
  });

  it('player shortcuts typed on the bar stay there; the browser\'s own do not', () => {
    const { root } = open();
    const page = vi.fn();
    document.addEventListener('keydown', page);
    for (const k of ['k', 'F', 'm', 'j', 'ArrowUp']) key(root.querySelector('.save')!, k);
    expect(page).not.toHaveBeenCalled();
    key(root.querySelector('.save')!, 'f', { ctrlKey: true });
    expect(page).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', page);
  });

  it('a save that goes on by itself leaves the strip free, and the line says what becomes of it', () => {
    const { bar, cb, root, $ } = open();
    const start = root.querySelector<HTMLElement>('[role=slider]')!;
    bar.update({ state: { kind: 'saving', fraction: .2 } });
    key(start, 'ArrowRight');
    expect(cb.onRangeChange).not.toHaveBeenCalled();
    bar.update({ state: { kind: 'saving', fraction: .2, free: true } });
    expect($('#pc-msg').textContent).toBe(t('savingNext'));
    key(start, 'ArrowRight');
    expect(cb.onRangeChange).toHaveBeenCalled();
    bar.update({ state: { kind: 'saving', fraction: -1, free: true } });
    expect($('.lbl').textContent).toBe(t('savingWait'));
    bar.update({ state: { kind: 'ready' }, waiting: 1 });
    expect($('#pc-msg').textContent).toContain(t('stillSaving'));
    bar.update({ waiting: -1 });
    expect($('#pc-msg').textContent).toContain(t('setAsideFailed'));
    bar.update({ waiting: 0 });
    expect($('#pc-msg').textContent).not.toContain(t('setAsideFailed'));
  });

  it('"Saved" stays until the clip changes, with or without an action', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { bar, $ } = open();
    bar.update({ state: { kind: 'saved', filename: 'a.mp4', actions: [{ id: 'open-handoff', label: 'Open Tiltup' }] } });
    vi.advanceTimersByTime(30_000);
    expect($('.toast').hidden).toBe(false);
    bar.update({ state: { kind: 'saving', fraction: 0 } });
    expect($('.toast').hidden).toBe(true);

    bar.update({ state: { kind: 'saved', filename: 'b.mp4', actions: [] } });
    vi.advanceTimersByTime(60_000);
    expect($('.toast').hidden).toBe(false);
    bar.update({ state: { kind: 'ready' } });
    expect($('.toast').hidden).toBe(true);
    expect($('.bar').dataset.kind).toBe('ready');
  });

  it('clears a refused-copy alert once the user tries again', () => {
    const { bar, root } = open();
    const message = t('noticeRefused');
    bar.update({ state: { kind: 'notice', tone: 'error', message, actions: [] } });
    const alert = root.querySelector('[role=alert]')!;
    expect(alert.textContent).toBe(message);
    bar.update({ state: { kind: 'saving', fraction: 0 } });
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
      const o2 = open({ maxClip: 60 }), b2 = o2.bar;
      b2.place(new DOMRect(0, 0, 640, 360), { width: 1280, height: 800 });
      o2.$('.more').click(); // the line is on show, so its height counts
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
    $('.more').click(); // already open: at rest the first pull opens the line, which places the bar again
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

  it('a quick release ends where the pointer let go, not at the frame the drag last previewed', () => {
    const { bar, cb, $ } = open({ range: { start: 0, end: 10 } });
    Object.defineProperty($('.tl'), 'clientWidth', { configurable: true, value: 600 });
    bar.place(new DOMRect(0, 0, 640, 360), { width: 1280, height: 800 });
    const tl = $('.tl');
    tl.setPointerCapture = () => {};
    const ptr = (type: string, x: number) =>
      tl.dispatchEvent(
        Object.assign(new MouseEvent(type, { clientX: x, clientY: 30, button: 0, bubbles: true, cancelable: true }), {
          pointerId: 1,
          pointerType: 'mouse',
        }),
      );
    const end = (): number => (cb.onRangeChange.mock.lastCall![0] as { end: number }).end;
    ptr('pointerdown', 200);
    ptr('pointermove', 300);
    ptr('pointermove', 304);
    const letGo = end();
    ptr('pointermove', 300);
    expect(letGo - end()).toBeGreaterThan(0.2);
    // The preview seek of that move lands, then the pointer goes 4 px on and lets go at once.
    bar.update({ playhead: end() });
    ptr('pointerup', 304);
    expect(cb.onRangeChange.mock.lastCall![2]).toBe('commit');
    expect(Math.abs(end() - letGo)).toBeLessThanOrEqual(0.05 + 1e-6);
  });

  it('a saved toast with a note about the file says it, shown and spoken, and stays', () => {
    vi.useFakeTimers();
    const { bar, $ } = open();
    bar.update({ state: { kind: 'saved', filename: 'a.mp4', actions: [], note: t('savedLead', '4.4') } });
    expect($('.toast').textContent).toContain('4.4 s from before your start');
    vi.advanceTimersByTime(20_000);
    expect($<HTMLElement>('.toast').hidden).toBe(false);
    bar.destroy();
    vi.useRealTimers();
  });

  it('the saved toast sits in the message row in place of the rights line (#50)', () => {
    const { bar, $ } = open();
    bar.update({ state: { kind: 'saved', filename: 'clip.mp4', actions: [] } });
    expect($('.toast').parentElement!.classList.contains('msgrow')).toBe(true);
    // The style sheet hides the rights line; a clip that failed is told beside the saved one.
    expect(barCSS()).toContain('.bar[data-kind=saved] .msg:not([data-tone=error]){display:none}');
    expect($('#pc-msg').dataset.tone).toBeUndefined();
    bar.update({ waiting: -1 });
    expect($('#pc-msg').dataset.tone).toBe('error');
    expect($('#pc-msg').textContent).toBe(t('setAsideFailed'));
    expect($('.toast').hidden).toBe(false);
    expect($('.toast b').title).toBe('clip.mp4');
  });

  it.runIf(__PC_HANDOFF__)('with a hand-off address, the toast says to choose the file in the editor (#57)', () => {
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
    expect($('#pc-msg').textContent).toContain('← → Move this end · Esc Close');
    for (const h of root.querySelectorAll('[role=slider]')) expect(h.getAttribute('title')).toBe(t('rangeKeys'));
    expect($('.close').dataset.tip).toBe('Close (Esc)');
    expect($('.close').getAttribute('aria-label')).toBe('Close Momentsnip');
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
    bar.update({ mode: 'none', modeDetail: '' });
    expect($('#pc-mode')).toBeNull();
  });

  it.each([true, false])('a 61 s selection keeps the ordinary save messages (hand-off: %s)', (handoff) => {
    const { bar, $, cb } = open({ handoff, range: { start: 0, end: 61 } });
    expect($('#pc-msg').textContent).toContain(t('rightsLine'));
    expect($('.save').getAttribute('aria-disabled')).toBeNull();
    $('.save').click();
    expect(cb.onSave).toHaveBeenCalledTimes(1);

    const actions = handoff ? [{ id: 'open-handoff' as const, label: t('actionOpenHandoff') }] : [];
    bar.update({ state: { kind: 'saved', filename: 'c.mp4', actions, confirmed: true } });
    expect($('.toast .tt').textContent).toBe(t(handoff && __PC_HANDOFF__ ? 'toastSavedHandoff' : 'toastSaved', 'c.mp4'));
    bar.update({ state: { kind: 'saved', filename: 'd.mp4', actions } });
    expect($('.toast .tt').textContent).toBe(t(handoff && __PC_HANDOFF__ ? 'toastStartedHandoff' : 'toastStarted', 'd.mp4'));
  });

  it("a notice's primary action is the one lime action: Save goes quiet next to it", () => {
    const { bar, $ } = open();
    bar.update({
      state: { kind: 'notice', tone: 'warn', message: 'x', actions: [{ id: 'retry', label: t('actionRetry'), primary: true }] },
    });
    expect($('.act.primary').textContent).toBe(t('actionRetry'));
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

  it('Save says what it does and how long the clip is, once each, and More opens the tools', () => {
    const { $, bar } = open();
    expect($('.save .lbl').textContent).toBe(t('barSave'));
    expect($('.save .len').textContent).toContain('30 s');
    bar.update({ range: { start: 30, end: 42 } });
    expect($('.save .len').textContent).toContain('12 s');
    const more = $('.more');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect($('.precision').hidden).toBe(true);
    more.click();
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect($('.precision').hidden).toBe(false);
    expect(more.getAttribute('aria-label')).toBe(t('barLess'));
    more.click();
    expect($('.precision').hidden).toBe(true);
  });

  it('the mascot is decoration: unnamed, out of the way of the pointer, and still for people who ask for that', () => {
    const { $, bar } = open();
    const pet = $('.pet');
    expect(pet.getAttribute('aria-hidden')).toBe('true');
    const moves = (pet.animate = vi.fn(() => ({}) as Animation));
    bar.update({ state: { kind: 'saving', fraction: 0 } });
    bar.update({ state: { kind: 'saved', filename: 'a.mp4', actions: [] } });
    expect(moves).toHaveBeenCalled();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: /reduced-motion/.test(q), media: q, addEventListener() {}, removeEventListener() {} }));
    const calm = open(), still = (calm.$('.pet').animate = vi.fn(() => ({}) as Animation));
    calm.bar.update({ state: { kind: 'saving', fraction: 0 } });
    calm.bar.update({ state: { kind: 'saved', filename: 'a.mp4', actions: [] } });
    expect(still).not.toHaveBeenCalled();
  });

  it('changes width within the viewport without committing a different cut', () => {
    const { bar, $, cb } = open();
    const rect = new DOMRect(30, 20, 640, 300);
    bar.place(rect, {width: 880, height: 800});
    $('.more').click();
    const width = $<HTMLInputElement>('.precision input');
    width.value = '800';
    width.dispatchEvent(new Event('input'));
    expect($('.bar').style.width).toBe('640px');
    expect(width.getAttribute('aria-valuetext')).toBe('800 px');
    width.dispatchEvent(new Event('change'));
    expect($('.bar').style.width).toBe('800px');
    expect($('.bar').style.left).toBe('8px');
    bar.place(rect, {width: 390, height: 600});
    expect($('.bar').style.width).toBe('374px');
    bar.place(rect, {width: 880, height: 800});
    $('.precision button').click();
    expect($('.bar').style.width).toBe('640px');
    expect(cb.onRangeChange).not.toHaveBeenCalled();
    expect(cb.onSave).not.toHaveBeenCalled();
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

  describe('the two times are the handles', () => {
    const tags = (over: Partial<BarModel> = {}) => {
      const o = open(over);
      const tl = o.$('.tl');
      o.$('canvas').getBoundingClientRect = () => new DOMRect(0, 0, 632, 60);
      Object.defineProperty(tl, 'clientWidth', { configurable: true, value: 632 });
      tl.setPointerCapture = () => {};
      // jsdom does not know that an editable element takes the focus.
      for (const el of o.root.querySelectorAll<HTMLElement>('.ro bdi')) el.tabIndex = 0;
      const ptr = (el: HTMLElement, type: string, x: number) =>
        el.dispatchEvent(
          Object.assign(new MouseEvent(type, { clientX: x, clientY: -10, button: 0, bubbles: true, cancelable: true }), {
            pointerId: 1,
            pointerType: 'mouse',
          }),
        );
      /** The range that was reported last, and how. */
      const last = () => o.cb.onRangeChange.mock.lastCall as [{ start: number; end: number }, string, string];
      return { ...o, tl, ptr, last };
    };

    it.each([
      ['.in bdi', 'start', 'end', -40],
      ['.out bdi', 'end', 'start', 40],
    ] as const)('pulling %s moves that end of the clip and leaves the other', (which, edge, other, by) => {
      const { $, tl, ptr, last } = tags();
      const from = edge === 'start' ? 166 : 316;
      ptr($(which), 'pointerdown', from);
      for (const x of [by / 4, by / 2, by]) ptr(tl, 'pointermove', from + x);
      ptr(tl, 'pointerup', from + by);
      const [range, moved, how] = last();
      const was = { start: 30, end: 60 };
      expect([moved, how, range[other]]).toEqual([edge, 'commit', was[other]]);
      expect(Math.sign(range[edge] - was[edge])).toBe(Math.sign(by));
    });

    it('a click on a time moves nothing and starts typing there', () => {
      const { $, root, tl, ptr, cb } = tags();
      for (const x of [317, 316]) {
        ptr($('.out bdi'), 'pointerdown', 316);
        ptr(tl, 'pointermove', x);
        ptr(tl, 'pointerup', x);
        expect(root.activeElement).toBe($('.out bdi'));
        $('.out bdi').blur();
      }
      expect(cb.onRangeChange).not.toHaveBeenCalled();
    });

    it('a press on the time being typed places the caret and is no drag', () => {
      const { $, tl, ptr, cb } = tags();
      $('.in bdi').focus();
      ptr($('.in bdi'), 'pointerdown', 166);
      ptr(tl, 'pointermove', 266);
      ptr(tl, 'pointerup', 266);
      expect(cb.onRangeChange).not.toHaveBeenCalled();
    });

    it('nothing moves while a clip is being saved', () => {
      const { $, tl, ptr, cb } = tags({ state: { kind: 'saving', fraction: 0.2 } });
      ptr($('.in bdi'), 'pointerdown', 166);
      ptr(tl, 'pointermove', 66);
      ptr(tl, 'pointerup', 66);
      expect(cb.onRangeChange).not.toHaveBeenCalled();
    });

    it('each time says what pressing it does', () => {
      const { root } = open();
      expect([...root.querySelectorAll<HTMLElement>('.ro bdi')].map((e) => e.title || e.parentElement!.title)).toEqual([t('timeHint'), t('timeHint')]);
    });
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
    pill.place(new DOMRect(5, 6, 300, 200));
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
