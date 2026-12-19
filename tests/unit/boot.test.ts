// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../../src/shared/contracts';

type Fn = (...args: any[]) => unknown;

/** Loads content/boot.ts afresh on a page at `url`, with a minimal chrome.runtime. */
async function loadBoot() {
  const onMessage = new Set<Fn>();
  (globalThis as any).chrome = {
    runtime: { onMessage: { addListener: (f: Fn) => void onMessage.add(f), removeListener: (f: Fn) => void onMessage.delete(f) }, sendMessage: vi.fn(async () => ({ allSites: true })) },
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
    const { boot } = await loadBoot();
    expect(boot.MIN_VIDEO_WIDTH).toBe(LIMITS.minVideoWidth);
    expect(boot.MIN_VIDEO_HEIGHT).toBe(LIMITS.minVideoHeight);
  });

  it('stops listening as soon as the worker says "Work on all sites" went off, and on nothing else', async () => {
    const { onMessage, add, remove } = await loadBoot();
    expect(add.mock.calls.map(([type]) => type)).toEqual(['pointerover', 'contextmenu']);
    vi.resetModules();
    await import('../../src/content/boot');
    expect(add).toHaveBeenCalledTimes(2);
    expect(onMessage.size).toBe(1);
    const [listener] = onMessage;
    listener!({ type: 'pc/activate' });
    listener!(undefined);
    expect(remove).not.toHaveBeenCalled();
    listener!({ type: 'pc/off' });
    expect(remove.mock.calls.map(([type]) => type)).toEqual(['pointerover', 'contextmenu']);
  });
});
