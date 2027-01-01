// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../../src/shared/contracts';

type Fn = (...args: any[]) => unknown;

/** Loads content/boot.ts afresh on a page at `url`, with a minimal chrome.runtime. */
async function loadBoot(read: () => Promise<unknown> = async () => ({})) {
  const onMessage = new Set<Fn>();
  (globalThis as any).chrome = {
    runtime: {
      onMessage: { addListener: (f: Fn) => void onMessage.add(f), removeListener: (f: Fn) => void onMessage.delete(f) },
      sendMessage: vi.fn(async () => ({ allSites: true })),
    },
    storage: { local: { get: read, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } } },
    i18n: { getMessage: () => '' },
  };
  const add = vi.spyOn(document, 'addEventListener');
  const remove = vi.spyOn(document, 'removeEventListener');
  vi.resetModules();
  const boot = await import('../../src/content/boot');
  return { boot, onMessage, add, remove };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as any).momentsnipBoot;
  delete (globalThis as any).chrome;
});

describe('content/boot.js', () => {
  it('sizes a video with the same minimum as the picker (LIMITS)', async () => {
    const { boot, onMessage } = await loadBoot();
    expect(boot.MIN_VIDEO_WIDTH).toBe(LIMITS.minVideoWidth);
    expect(boot.MIN_VIDEO_HEIGHT).toBe(LIMITS.minVideoHeight);
    for (const stop of onMessage) stop({ type: 'pc/off' });
  });

  it('stops listening as soon as the worker says "Work on all sites" went off, and on nothing else', async () => {
    const { onMessage, add, remove } = await loadBoot();
    expect(add.mock.calls.map(([type]) => type).sort()).toEqual(['contextmenu', 'pause', 'pointerover']);
    vi.resetModules();
    await import('../../src/content/boot');
    expect(add).toHaveBeenCalledTimes(3);
    expect(onMessage.size).toBe(1);
    const [listener] = onMessage;
    listener!({ type: 'pc/activate' });
    listener!(undefined);
    expect(remove).not.toHaveBeenCalled();
    listener!({ type: 'pc/off' });
    expect(remove.mock.calls.map(([type]) => type)).toEqual(['pointerover', 'pause', 'contextmenu']);
  });
});

describe('pending preferences on a cold tab', () => {
  it.each(['same video', 'player in a shadow tree', 'small scroll', 'scrolled away', 'quiet', 'hidden', 'left', 'pointerdown', 'storage error'])(
    'checks the first hover only after settings arrive — %s',
    async (scenario) => {
      let release!: (value: unknown) => void;
      let reject!: (reason: Error) => void;
      const read = new Promise((yes, no) => {
        release = yes;
        reject = no;
      });
      const { onMessage } = await loadBoot(() => read);
      const video = document.createElement('video');
      // From the document, a player in a shadow tree shows only as its host, and a delivered event has no path left.
      const host = scenario === 'player in a shadow tree' ? document.createElement('main') : video;
      if (host !== video) host.attachShadow({ mode: 'open' }).append(video);
      document.body.append(host);
      const original = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
      const probe = vi.fn(() => [host]);
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: probe });
      vi.spyOn(host, 'matches').mockReturnValue(scenario !== 'left' && scenario !== 'scrolled away');
      vi.spyOn(video, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 648, 364));
      vi.useFakeTimers();
      try {
        video.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, composed: true, clientX: 80, clientY: 112 }));
        expect(probe).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        if (scenario === 'pointerdown') video.dispatchEvent(new Event('pointerdown'));
        if (scenario.includes('scroll')) video.dispatchEvent(new Event('scroll'));
        if (scenario === 'storage error') reject(new Error('unavailable'));
        else release({ barView: { quiet: scenario === 'quiet', hover: scenario !== 'hidden' } });
        await Promise.resolve();
        await Promise.resolve();
        const active = ['same video', 'player in a shadow tree', 'small scroll'].includes(scenario);
        expect(vi.getTimerCount()).toBe(active ? 1 : 0);
        for (const stop of onMessage) stop({ type: 'pc/off' });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        for (const stop of onMessage) stop({ type: 'pc/off' });
        vi.useRealTimers();
        host.remove();
        if (original) Object.defineProperty(document, 'elementsFromPoint', original);
        else Reflect.deleteProperty(document, 'elementsFromPoint');
      }
    },
  );
});
