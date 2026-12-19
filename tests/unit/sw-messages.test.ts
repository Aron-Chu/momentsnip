import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/shared/i18n', () => ({ t: (key: string) => key }));

type Fn = (...args: any[]) => any;

function event() {
  const listeners = new Set<Fn>();
  return {
    listeners,
    addListener: vi.fn((f: Fn) => void listeners.add(f)),
    removeListener: vi.fn((f: Fn) => void listeners.delete(f)),
    hasListener: (f: Fn) => listeners.has(f),
    fire: (...args: unknown[]) => [...listeners].map((f) => f(...args)),
  };
}

const EXT_ID = 'abcdefghijklmnop';
const BASE = `chrome-extension://${EXT_ID}/`;

function makeChrome(session: Record<string, unknown> = {}) {
  const state = { granted: false, sync: {} as Record<string, unknown>, session };
  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => BASE + p,
      lastError: undefined,
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      onConnect: event(),
      sendMessage: vi.fn(async () => undefined),
    },
    permissions: { contains: vi.fn(async () => state.granted), onAdded: event(), onRemoved: event() },
    commands: { onCommand: event() },
    contextMenus: {
      onClicked: event(),
      removeAll: vi.fn((cb: Fn) => cb()),
      create: vi.fn((_p: unknown, cb: Fn) => cb()),
    },
    tabs: {
      onRemoved: event(),
      onUpdated: event(),
      sendMessage: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
      create: vi.fn(async () => ({})),
      query: vi.fn(async () => [{ id: 9 }]),
      get: vi.fn(async (id: number): Promise<{ id: number; url?: string; active?: boolean; pendingUrl?: string }> => ({ id, url: 'https://site.test/watch' })),
    },
    action: {
      onClicked: event(),
      setBadgeText: vi.fn(async (_d: { tabId: number; text: string }) => undefined),
      setTitle: vi.fn(async (_d: { tabId: number; title: string }) => undefined),
    },
    extension: { isAllowedFileSchemeAccess: vi.fn(async () => false) },
    scripting: {
      executeScript: vi.fn(async (options: { func?: unknown }) => options.func ? [{ result: ['https://player.test', 'https://site.test'] }] as never[] : []),
      getRegisteredContentScripts: vi.fn(async () => []),
      registerContentScripts: vi.fn(async () => undefined),
      unregisterContentScripts: vi.fn(async () => undefined),
    },
    storage: {
      sync: { get: vi.fn(async (k: string) => (k in state.sync ? { [k]: state.sync[k] } : {})) },
      session: {
        get: vi.fn(async (k: string) => (k in state.session ? { [k]: structuredClone(state.session[k]) } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(state.session, structuredClone(items))),
      },
    },
  };
  return { chrome, state };
}

let chrome: ReturnType<typeof makeChrome>['chrome'];
let state: ReturnType<typeof makeChrome>['state'];
let sw: typeof import('../../src/background/sw');

beforeEach(async () => {
  ({ chrome, state } = makeChrome());
  (globalThis as any).chrome = chrome;
  vi.resetModules();
  sw = await import('../../src/background/sw');
});
afterEach(() => delete (globalThis as any).chrome);

const options = { id: EXT_ID, url: BASE + 'popup/popup.html', tab: { id: 22 }, frameId: 0 };
const page = { documentId: 'doc', id: EXT_ID, url: 'https://site.test/watch', tab: { id: 5 } as chrome.tabs.Tab, frameId: 2 };

/** Sends through the registered onMessage listener; resolves with the reply, or 'ignored'. */
function send(msg: unknown, sender: object): Promise<unknown> {
  return new Promise((resolve) => {
    const handled = chrome.runtime.onMessage.fire(msg, sender, resolve).includes(true);
    if (!handled) resolve('ignored');
  });
}

describe('registration', () => {
  it('registers listeners at top level and creates the video menu on install', () => {
    expect(chrome.runtime.onMessage.listeners.size).toBeGreaterThanOrEqual(1);
    expect(chrome.action.onClicked.listeners.size).toBe(1);
    expect(chrome.commands.onCommand.listeners.size).toBe(1);
    expect(chrome.runtime.onConnect.listeners.size).toBe(1);
    chrome.runtime.onInstalled.fire({ reason: 'install' });
    expect(chrome.contextMenus.create).toHaveBeenCalledWith(
      { id: 'pc-clip-video', title: 'menuClip', contexts: ['video', 'page', 'frame'] },
      expect.any(Function),
    );
  });

  it('does not expose the e2e hook in a dev build', () => {
    expect((globalThis as any).__pc).toBeUndefined();
  });
});

describe('message validation', () => {
  it('ignores other extensions and malformed messages', async () => {
    expect(await send({ type: 'pc/status' }, { id: 'someone-else', url: 'chrome-extension://x/' })).toBe('ignored');
    expect(await send(null, options)).toBe('ignored');
    expect(await send('pc/status', options)).toBe('ignored');
    expect(await send({ type: 'pc/unknown' }, options)).toBe('ignored');
    expect(await send({ source: 'offscreen', type: 'progress', id: 'x', fraction: 0.5 }, options)).toBe('ignored');
  });

  it('does not accept tab activation by message even from settings', async () => {
    expect(await send({ type: 'pc/activate-tab', tabId: 7 }, options)).toBe('ignored');
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('accepts grant updates only from the top-level settings document', async () => {
    for (const sender of [{ ...options, frameId: 1 }, { ...options, url: BASE + 'offscreen/offscreen.html' }, { ...page, frameId: 0 }]) {
      expect(await send({ type: 'pc/power-changed' }, sender)).toBe('ignored');
    }
    expect(await send({ type: 'pc/activate-tab', tabId: 1 }, page)).toBe('ignored');
    expect(await send({ type: 'pc/power-changed' }, page)).toBe('ignored');
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('requires a frame for frame-scoped messages', async () => {
    expect(await send({ type: 'pc/inject-engine' }, options)).toBe('ignored');
    expect(await send({ type: 'pc/registry-get' }, { ...page, frameId: undefined })).toBe('ignored');
  });
});

describe('handlers', () => {
  /** Content replies per frame: pc/count and pc/activate answer with that frame's numbers. */
  function frames(counts: Record<number, { videos: number; tooSmall: number; open?: boolean } | 'gone'>) {
    chrome.scripting.executeScript.mockResolvedValueOnce(Object.keys(counts).map((id) => ({ frameId: Number(id) })) as never);
    chrome.tabs.sendMessage.mockImplementation(async (_tab: unknown, msg: unknown, opts: unknown) => {
      const c = counts[(opts as { frameId: number }).frameId];
      if (c === 'gone' || c === undefined) throw new Error('Could not establish connection');
      const type = (msg as { type: string }).type;
      return type === 'pc/count' || type === 'pc/activate' ? c : { ok: true };
    });
  }
  const sent = () =>
    chrome.tabs.sendMessage.mock.calls.map(([tab, msg, opts]) => [tab, msg, (opts as { frameId: number } | undefined)?.frameId]);
  const ofType = (type: string) => sent().filter(([, m]) => (m as { type: string }).type === type);

  it('a single top document can handle the toolbar count without a second message', async () => {
    chrome.scripting.executeScript.mockResolvedValueOnce([{ frameId: 0 }] as never);
    chrome.tabs.sendMessage.mockResolvedValueOnce({ videos: 1, tooSmall: 0, handled: true } as never);
    expect(await sw.activate(7)).toEqual({ ok: true });
    expect(sent()).toEqual([[7, { type: 'pc/count', single: true }, 0]]);
  });

  it('toolbar: counts every frame, then opens the bar only in the frame with the only video', async () => {
    frames({ 0: { videos: 0, tooSmall: 0 }, 4: { videos: 1, tooSmall: 0 } });
    chrome.action.onClicked.fire({ id: 7 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 7, allFrames: true },
      injectImmediately: true,
      files: ['content/picker.js'],
    });
    expect(sent()).toEqual([
      [7, { type: 'pc/count' }, 0],
      [7, { type: 'pc/count' }, 4],
      [7, { type: 'pc/activate', mode: 'open' }, 4],
    ]);
  });

  it.each(['empty', 'second', 'only', 'cancelled', 'navigated'] as const)(
    'does not delay activation for a slow frame (%s)',
    async (scenario) => {
      const initial = scenario === 'only' ? 0 : 1;
      const counts = [
        { videos: initial, tooSmall: 0, loading: true },
        { videos: 0, tooSmall: 0, loading: true },
      ];
      let release!: (r: { ok: boolean }) => void;
      const wait = new Promise<{ ok: boolean }>((resolve) => { release = resolve; });
      const frames = [{ frameId: 0, documentId: 'original' }, { frameId: 1, documentId: 'child' }];
      chrome.scripting.executeScript.mockResolvedValueOnce(frames as never);
      const nextFrames = scenario === 'navigated' ? [{ frameId: 0, documentId: 'new' }] : frames;
      chrome.scripting.executeScript.mockResolvedValueOnce(nextFrames as never);
      chrome.tabs.sendMessage.mockImplementation(async (_tab, msg, target) => {
        const type = (msg as { type: string }).type;
        if (type === 'pc/settle') return wait;
        return counts[(target as { frameId: number }).frameId];
      });
      expect(await sw.activate(7)).toEqual({ ok: true });
      expect(ofType('pc/activate')).toHaveLength(2);
      expect(ofType('pc/activate')[0]).toEqual([7, { type: 'pc/activate', mode: 'pills', first: 1, total: initial }, 0]);
      expect(ofType('pc/settle')).toEqual([[7, { type: 'pc/settle' }, 0]]);
      expect(ofType('pc/notice')).toHaveLength(0);

      for (const r of counts) r.loading = false;
      if (scenario === 'second' || scenario === 'only') counts[1]!.videos = 1;
      if (scenario === 'navigated') counts.length = 0;
      release({ ok: scenario !== 'cancelled' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(scenario === 'cancelled' ? 1 : 2);
      expect(ofType('pc/notice')).toHaveLength(0);
      const next = ofType('pc/activate').slice(2);
      if (scenario === 'empty' || scenario === 'only') {
        expect(next).toEqual([[7, { type: 'pc/activate', mode: 'open' }, scenario === 'empty' ? 0 : 1]]);
      } else if (scenario === 'second') {
        expect(next).toEqual([
          [7, { type: 'pc/activate', mode: 'pills', first: 1, total: 2 }, 0],
          [7, { type: 'pc/activate', mode: 'pills', first: 2, total: 2 }, 1],
        ]);
      } else expect(next).toEqual([]);
    },
  );

  it('toolbar: one video in each of two frames shows pills in both and opens no bar', async () => {
    frames({ 0: { videos: 1, tooSmall: 0 }, 4: { videos: 1, tooSmall: 0 }, 6: { videos: 0, tooSmall: 2 } });
    expect(await sw.activate(7)).toEqual({ ok: true });
    expect(ofType('pc/activate')).toEqual([
      [7, { type: 'pc/activate', mode: 'pills', first: 1, total: 2 }, 0],
      [7, { type: 'pc/activate', mode: 'pills', first: 2, total: 2 }, 4],
    ]);
    expect(ofType('pc/notice')).toEqual([]);
  });

  it('toolbar: several videos in one frame show pills there', async () => {
    frames({ 0: { videos: 0, tooSmall: 0 }, 4: { videos: 3, tooSmall: 0 } });
    await sw.activate(7);
    expect(ofType('pc/activate')).toEqual([[7, { type: 'pc/activate', mode: 'pills', first: 1, total: 3 }, 4]]);
  });

  it('toolbar: pills are numbered 1..N across frames without repeats', async () => {
    frames({ 0: { videos: 2, tooSmall: 0 }, 3: { videos: 0, tooSmall: 1 }, 4: { videos: 1, tooSmall: 0 }, 6: { videos: 3, tooSmall: 0 } });
    await sw.activate(7);
    expect(ofType('pc/activate')).toEqual([
      [7, { type: 'pc/activate', mode: 'pills', first: 1, total: 6 }, 0],
      [7, { type: 'pc/activate', mode: 'pills', first: 3, total: 6 }, 4],
      [7, { type: 'pc/activate', mode: 'pills', first: 4, total: 6 }, 6],
    ]);
  });

  it('toolbar: a frame with a bar already open is only focused, and no frame shows pills (#12)', async () => {
    frames({ 0: { videos: 1, tooSmall: 0, open: true }, 4: { videos: 1, tooSmall: 0 } });
    expect(await sw.activate(7)).toEqual({ ok: true });
    expect(ofType('pc/activate')).toEqual([[7, { type: 'pc/activate', mode: 'open' }, 0]]);
    expect(ofType('pc/notice')).toEqual([]);
    // Also when the open bar's frame reports no other eligible video, and it is not the top frame.
    chrome.tabs.sendMessage.mockClear();
    frames({ 0: { videos: 2, tooSmall: 0 }, 5: { videos: 0, tooSmall: 0, open: true } });
    await sw.activate(7);
    expect(ofType('pc/activate')).toEqual([[7, { type: 'pc/activate', mode: 'open' }, 5]]);
    expect(ofType('pc/notice')).toEqual([]);
  });

  it('asks the top frame for the no-video notice with the summed too-small count', async () => {
    frames({ 0: { videos: 0, tooSmall: 1 }, 4: { videos: 0, tooSmall: 2 }, 5: 'gone' });
    expect(await sw.activate(7)).toEqual({ ok: true });
    expect(ofType('pc/activate')).toEqual([]);
    expect(sent().at(-1)).toEqual([7, { type: 'pc/notice', reason: 'no-video', tooSmall: 3 }, 0]);
    // The top frame's picker let its listener go after counting nothing (check 10): it is injected again first.
    expect(chrome.scripting.executeScript).toHaveBeenLastCalledWith({ target: { tabId: 7, frameIds: [0] }, files: ['content/picker.js'] });
    chrome.tabs.sendMessage.mockClear();
    frames({ 0: { videos: 0, tooSmall: 0 } });
    await sw.activate(7);
    expect(sent().at(-1)).toEqual([7, { type: 'pc/notice', reason: 'no-video' }, 0]);
  });

  it('a top frame it may not inject into again still gets the notice, and succeeds only if a picker takes it', async () => {
    frames({ 0: { videos: 0, tooSmall: 0 } }); // the first injection
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access contents of the page.')); // the second
    // A picker still listening there answers the notice.
    expect(await sw.activate(7)).toEqual({ ok: true });
    expect(sent().at(-1)).toEqual([7, { type: 'pc/notice', reason: 'no-video' }, 0]);
    // No picker answers it: nothing was shown, so the activation failed.
    chrome.tabs.sendMessage.mockClear();
    frames({ 0: { videos: 0, tooSmall: 0 } });
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access contents of the page.'));
    const counted = chrome.tabs.sendMessage.getMockImplementation()!;
    chrome.tabs.sendMessage.mockImplementation(async (tab: unknown, msg: unknown, opts: unknown) =>
      (msg as { type: string }).type === 'pc/notice' ? undefined : counted(tab, msg, opts),
    );
    expect(await sw.activate(7)).toEqual({ ok: false, error: 'popupActivateFailed' });
    expect(sent().at(-1)).toEqual([7, { type: 'pc/notice', reason: 'no-video' }, 0]);
  });

  it('targets one frame and passes only an http(s) srcUrl', async () => {
    await sw.activate(7, { frameId: 3, srcUrl: 'https://cdn.test/v.mp4' });
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 7, frameIds: [3] },
      files: ['content/picker.js'],
    });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'pc/activate', srcUrl: 'https://cdn.test/v.mp4' }, { frameId: 3 });
    expect(ofType('pc/count')).toEqual([]);
    chrome.tabs.sendMessage.mockClear();
    frames({ 0: { videos: 1, tooSmall: 0 } });
    await sw.activate(7, { srcUrl: 'blob:https://site.test/1' });
    expect(sent().at(-1)).toEqual([7, { type: 'pc/activate', mode: 'open' }, 0]);
  });

  it('pc/picked from a frame ends picking in every frame of its tab; never from settings', async () => {
    expect(await send({ type: 'pc/picked' }, page)).toEqual({ ok: true });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(5, { type: 'pc/cancel-picking' });
    chrome.tabs.sendMessage.mockClear();
    expect(await send({ type: 'pc/picked' }, options)).toBe('ignored');
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    // A tab whose frames are gone is not an error.
    chrome.tabs.sendMessage.mockRejectedValueOnce(new Error('Could not establish connection'));
    expect(await send({ type: 'pc/picked' }, page)).toEqual({ ok: true });
  });

  it('activate-frame activates the sender frame only, from a page', async () => {
    state.granted = true;

    chrome.tabs.sendMessage.mockResolvedValueOnce({ videos: 1, tooSmall: 0 } as never);
    expect(await send({ type: 'pc/activate-frame', srcUrl: 'https://cdn.test/v.mp4' }, page)).toEqual({ ok: true });
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 5, frameIds: [2] },
      files: ['content/picker.js'],
    });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(5, { type: 'pc/activate', srcUrl: 'https://cdn.test/v.mp4' }, { frameId: 2 });
    expect(sw.parseMessage({ type: 'pc/activate-frame', srcUrl: 'javascript:1' })).toEqual({ type: 'pc/activate-frame' });
    expect(await send({ type: 'pc/activate-frame' }, options)).toBe('ignored');
  });

  it('activate-frame does nothing without the all-sites grant (a pill from a page loaded before it was removed)', async () => {
    expect(await send({ type: 'pc/activate-frame', srcUrl: 'https://cdn.test/v.mp4' }, page)).toEqual({
      ok: false,
      error: 'stopNeedsAllSites',
    });
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('fails when the picker that should open the bar or show pills does not answer', async () => {
    // Counted, then gone before the activation reached it (the frame navigated meanwhile).
    const gone = (counts: Record<number, { videos: number; tooSmall: number; open?: boolean }>) => {
      chrome.scripting.executeScript.mockResolvedValueOnce(Object.keys(counts).map((id) => ({ frameId: Number(id) })) as never);
      chrome.tabs.sendMessage.mockImplementation(async (_tab: unknown, msg: unknown, opts: unknown) => {
        if ((msg as { type: string }).type !== 'pc/count') throw new Error('Could not establish connection');
        return counts[(opts as { frameId: number }).frameId];
      });
    };
    const failed = { ok: false, error: 'popupActivateFailed' };
    gone({ 0: { videos: 0, tooSmall: 0 }, 4: { videos: 1, tooSmall: 0 } });
    expect(await sw.activate(7)).toEqual(failed);
    gone({ 0: { videos: 1, tooSmall: 0, open: true } });
    expect(await sw.activate(7)).toEqual(failed);
    gone({ 0: { videos: 2, tooSmall: 0 }, 4: { videos: 1, tooSmall: 0 } });
    expect(await sw.activate(7)).toEqual(failed);
    // A frame-targeted activation (context menu, hover pill) too.
    chrome.scripting.executeScript.mockResolvedValueOnce([{ frameId: 3 }] as never);
    expect(await sw.activate(7, { frameId: 3 })).toEqual(failed);
    // One frame of several showing its pills is enough.
    frames({ 0: { videos: 2, tooSmall: 0 }, 4: { videos: 1, tooSmall: 0 } });
    const answer = chrome.tabs.sendMessage.getMockImplementation()!;
    chrome.tabs.sendMessage.mockImplementation(async (tab: unknown, msg: unknown, opts: unknown) => {
      if ((opts as { frameId: number }).frameId === 4 && (msg as { type: string }).type === 'pc/activate') throw new Error('gone');
      return answer(tab, msg, opts);
    });
    expect(await sw.activate(7)).toEqual({ ok: true });
  });

  it('turns injection failures into a plain reason', async () => {
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
    expect(await sw.activate(1)).toEqual({ ok: false, error: 'popupRestricted' });
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('The extensions gallery cannot be scripted.'));
    expect(await sw.activate(1)).toEqual({ ok: false, error: 'popupRestricted' });
    chrome.scripting.executeScript.mockRejectedValueOnce(
      new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.'),
    );
    expect(await sw.activate(1)).toEqual({ ok: false, error: 'popupActivateFailed' });
    chrome.scripting.executeScript.mockRejectedValueOnce('weird');
    expect(await sw.activate(1)).toEqual({ ok: false, error: 'popupActivateFailed' });
  });

  it('tells a file:// page to allow file access instead of reloading', async () => {
    chrome.scripting.executeScript.mockRejectedValueOnce(
      new Error('Cannot access contents of url "file:///C:/videos/vod.mp4". Extension manifest must request permission to access this host.'),
    );
    expect(await sw.activate(1)).toEqual({ ok: false, error: 'popupFileAccess' });
    // A generic refusal on a tab that shows a local file, with file access off.
    chrome.tabs.get.mockResolvedValueOnce({ id: 1, url: 'file:///C:/videos/page.html' });
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access contents of the page.'));
    expect(await sw.activate(1)).toEqual({ ok: false, error: 'popupFileAccess' });
    // File access on: the generic sentence stays.
    chrome.extension.isAllowedFileSchemeAccess.mockResolvedValueOnce(true);
    chrome.tabs.get.mockResolvedValueOnce({ id: 1, url: 'file:///C:/videos/page.html' });
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access contents of the page.'));
    expect(await sw.activate(1)).toEqual({ ok: false, error: 'popupActivateFailed' });
  });

  it('inject-engine targets the sender frame', async () => {
    expect(await send({ type: 'pc/inject-engine' }, page)).toEqual({ ok: true });
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 5, frameIds: [2] },
      files: ['content/engine.js'],
    });
  });

  it('registry-get answers for the sender frame', async () => {
    expect(await send({ type: 'pc/registry-get' }, page)).toEqual({ candidates: [] });
  });

  it('registry-get returns nothing without the grant, also before the registry is cleared', async () => {
    // A restarted worker reloads what it saw while the grant was on.
    ({ chrome, state } = makeChrome({ 'pc.registry': [[5, [[2, [{ url: 'https://cdn.test/v.mp4', kind: 'mp4' }]]]]] }));
    (globalThis as any).chrome = chrome;
    vi.resetModules();
    sw = await import('../../src/background/sw');
    expect(await send({ type: 'pc/registry-get' }, page)).toEqual({ candidates: [] });
    state.granted = true;
    expect(await send({ type: 'pc/registry-get' }, page)).toEqual({
      candidates: [expect.objectContaining({ url: 'https://cdn.test/v.mp4', kind: 'mp4' })],
    });
  });

  it('a frame of a blocked site, or any frame of a tab showing one, gets no Clip button, no registry and no activation (R8)', async () => {
    // What this worker saw for tab 5 frame 2 while the grant was on.
    ({ chrome, state } = makeChrome({ 'pc.registry': [[5, [[2, [{ url: 'https://cdn.test/v.mp4', kind: 'mp4' }]]]]] }));
    (globalThis as any).chrome = chrome;
    vi.resetModules();
    sw = await import('../../src/background/sw');
    state.granted = true;
    // The unit build blocks blocked.localhost (vitest.config.ts).
    const blockedFrame = { ...page, url: 'https://player.blocked.localhost/embed/1' };
    const inBlockedTab = { ...page, tab: { id: 5, url: 'https://BLOCKED.localhost./watch' } as chrome.tabs.Tab };
    for (const sender of [blockedFrame, inBlockedTab]) {
      expect(await send({ type: 'pc/status' }, sender)).toMatchObject({ allSites: false });
      expect(await send({ type: 'pc/registry-get' }, sender)).toEqual({ candidates: [] });
      expect(await send({ type: 'pc/activate-frame', srcUrl: 'https://cdn.test/v.mp4' }, sender)).toEqual({
        ok: false,
        error: 'stopNeedsAllSites',
      });
    }
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    // Positive control: the same frame on an allowed page.
    const allowed = { ...page, tab: { id: 5, url: 'https://site.test/watch' } as chrome.tabs.Tab };
    expect(await send({ type: 'pc/status' }, allowed)).toMatchObject({ allSites: true });
    expect(await send({ type: 'pc/registry-get' }, allowed)).toEqual({
      candidates: [expect.objectContaining({ url: 'https://cdn.test/v.mp4' })],
    });
  });

  it('status reports grant, settings and build target', async () => {
    state.sync['pc.settings'] = { handoffUrl: 'https://rf.test' };
    expect(await send({ type: 'pc/status' }, options)).toEqual({
      allSites: false,
      settings: { handoffUrl: 'https://rf.test' },
      target: 'dev',
    });
    state.sync['pc.settings'] = { handoffUrl: 'javascript:alert(1)' };
    expect(await send({ type: 'pc/status' }, options)).toMatchObject({ settings: { handoffUrl: '' } });
  });

  it('opens the hand-off editor only for an http(s) URL', async () => {
    expect(await send({ type: 'pc/open-handoff' }, page)).toEqual({ ok: false });
    state.sync['pc.settings'] = { handoffUrl: 'javascript:alert(1)' };
    expect(await send({ type: 'pc/open-handoff' }, page)).toEqual({ ok: false });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    state.sync['pc.settings'] = { handoffUrl: 'https://rf.test/app/?ignore=yes#irrelevant' };
    expect(await send({ type: 'pc/open-handoff' }, page)).toEqual({ ok: true });
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'https://rf.test/app/editor#snip', openerTabId: 5 });
  });

  it('changing the grant from settings never injects an unrelated tab, even with a stale prepare field', async () => {
    expect(sw.parseMessage({ type: 'pc/power-changed', prepare: 7 })).toEqual({ type: 'pc/power-changed' });
    await send({ type: 'pc/power-changed', prepare: 7 }, options);
    state.granted = true;
    chrome.permissions.onAdded.fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await send({ type: 'pc/status' }, options)).toMatchObject({ allSites: true });
    expect(chrome.scripting.registerContentScripts).toHaveBeenCalled();
    expect(chrome.tabs.get).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('power-changed re-syncs and reports the grant', async () => {
    state.granted = true;
    expect(await send({ type: 'pc/power-changed' }, options)).toEqual({ allSites: true });
    expect(chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
  });
});

describe('context menu and shortcut', () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const badge = () => chrome.action.setBadgeText.mock.calls.map(([d]) => d);

  it('the video context menu activates the clicked video in its own frame', async () => {
    chrome.scripting.executeScript.mockResolvedValueOnce([{ frameId: 3 }] as never);
    chrome.tabs.sendMessage.mockResolvedValueOnce({ videos: 1, tooSmall: 0 });
    chrome.contextMenus.onClicked.fire({ menuItemId: 'pc-clip-video', frameId: 3, srcUrl: 'https://cdn.test/v.mp4' }, { id: 7 });
    await settle();
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 7, frameIds: [3] }, files: ['content/picker.js'] });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'pc/activate', srcUrl: 'https://cdn.test/v.mp4' }, { frameId: 3 });
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('ignores other menu items and clicks without a tab', async () => {
    chrome.contextMenus.onClicked.fire({ menuItemId: 'other', frameId: 0 }, { id: 7 });
    chrome.contextMenus.onClicked.fire({ menuItemId: 'pc-clip-video', frameId: 0 }, undefined);
    await settle();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('the shortcut activates every frame of its tab, or of the active tab', async () => {
    chrome.commands.onCommand.fire('clip-video', { id: 7 });
    await settle();
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 7, allFrames: true }, files: ['content/picker.js'], injectImmediately: true });
    chrome.commands.onCommand.fire('clip-video', undefined);
    await settle();
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: 9, allFrames: true }, files: ['content/picker.js'], injectImmediately: true });
    chrome.scripting.executeScript.mockClear();
    chrome.commands.onCommand.fire('something-else', { id: 7 });
    await settle();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('the shortcut command name matches the manifest', async () => {
    const { readFileSync } = await import('node:fs');
    const manifest = JSON.parse(readFileSync(new URL('../../manifest.base.json', import.meta.url), 'utf8'));
    expect(manifest.action).not.toHaveProperty('default_popup');
    expect(manifest.options_ui).toEqual({ page: 'popup/popup.html', open_in_tab: true });
    expect(Object.keys(manifest.commands)).toContain('clip-video');
  });

  it('a failed shortcut or menu click shows a badge and the reason; success and navigation clear it', async () => {
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
    chrome.commands.onCommand.fire('clip-video', { id: 7 });
    await settle();
    expect(badge()).toEqual([{ tabId: 7, text: '!' }]);
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith({ tabId: 7, title: 'popupRestricted' });

    // The next successful activation clears it: the page's picker counts one video and opens its bar.
    chrome.tabs.sendMessage.mockResolvedValueOnce({ videos: 1, tooSmall: 0 }).mockResolvedValueOnce({ videos: 1, tooSmall: 0 });
    chrome.commands.onCommand.fire('clip-video', { id: 7 });
    await settle();
    expect(badge().at(-1)).toEqual({ tabId: 7, text: '' });
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith({ tabId: 7, title: 'actionTitle' });

    // A failed context-menu click too; settings do not clear it.
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('boom'));
    chrome.contextMenus.onClicked.fire({ menuItemId: 'pc-clip-video', frameId: 0 }, { id: 7 });
    await settle();
    expect(badge().at(-1)).toEqual({ tabId: 7, text: '!' });
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith({ tabId: 7, title: 'popupActivateFailed' });
    await send({ type: 'pc/status' }, options);
    await settle();
    expect(badge().at(-1)).toEqual({ tabId: 7, text: '!' });
    chrome.tabs.onUpdated.fire(7, { status: 'loading' });
    await settle();

    // Navigating the tab clears it; other updates and other tabs leave it.
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('boom'));
    chrome.commands.onCommand.fire('clip-video', { id: 8 });
    await settle();
    chrome.tabs.onUpdated.fire(8, { title: 'x' });
    chrome.tabs.onUpdated.fire(3, { status: 'loading' });
    await settle();
    expect(badge().at(-1)).toEqual({ tabId: 8, text: '!' });
    chrome.tabs.onUpdated.fire(8, { status: 'loading' });
    await settle();
    expect(badge().at(-1)).toEqual({ tabId: 8, text: '' });
    // A page load on a tab without a badge does nothing.
    const calls = chrome.action.setBadgeText.mock.calls.length;
    chrome.tabs.onUpdated.fire(8, { status: 'loading' });
    await settle();
    expect(chrome.action.setBadgeText.mock.calls.length).toBe(calls);
  });

  it('a restarted worker still clears the failure badge when the tab loads a new page (#56)', async () => {
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
    chrome.commands.onCommand.fire('clip-video', { id: 8 });
    await settle();
    expect(badge()).toEqual([{ tabId: 8, text: '!' }]);

    // The worker idles out and restarts: fresh module, same session storage.
    ({ chrome, state } = makeChrome(state.session));
    (globalThis as any).chrome = chrome;
    vi.resetModules();
    sw = await import('../../src/background/sw');
    expect(chrome.tabs.onUpdated.listeners.size).toBe(1);
    chrome.tabs.onUpdated.fire(8, { status: 'loading' });
    await settle();
    expect(badge()).toEqual([{ tabId: 8, text: '' }]);
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith({ tabId: 8, title: 'actionTitle' });
    expect(state.session['pc.flagged']).toEqual([]);
  });

  it('a failure found while the tab began loading another page is not shown on that page', async () => {
    // The tab starts loading page B while the worker still looks at why page A refused.
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('boom'));
    chrome.tabs.get.mockImplementationOnce(async (id: number) => {
      chrome.tabs.onUpdated.fire(id, { status: 'loading' });
      return { id, url: 'https://site.test/a' };
    });
    chrome.commands.onCommand.fire('clip-video', { id: 8 });
    await settle();
    expect(badge()).toEqual([]);
    // With the page unchanged, the badge shows as before.
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('boom'));
    chrome.commands.onCommand.fire('clip-video', { id: 8 });
    await settle();
    expect(badge()).toEqual([{ tabId: 8, text: '!' }]);
  });

  it('a load that begins while the badge is being set takes it off again', async () => {
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('boom'));
    chrome.action.setBadgeText.mockImplementationOnce(async ({ tabId }) => {
      chrome.tabs.onUpdated.fire(tabId, { status: 'loading' });
    });
    chrome.commands.onCommand.fire('clip-video', { id: 8 });
    await settle();
    expect(badge().at(-1)).toEqual({ tabId: 8, text: '' });
    expect(state.session['pc.flagged']).toEqual([]);
  });

  it('ignores a toolbar click without a tab id and never retargets another tab', () => {
    chrome.action.onClicked.fire({});
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('shows a toolbar failure and clears it on the next successful toolbar click', async () => {
    chrome.scripting.executeScript.mockRejectedValueOnce(new Error('boom'));
    chrome.action.onClicked.fire({ id: 7 });
    await settle();
    expect(badge()).toEqual([{ tabId: 7, text: '!' }]);
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith({ tabId: 7, title: 'popupActivateFailed' });
    chrome.tabs.sendMessage.mockResolvedValueOnce({ videos: 1, tooSmall: 0, handled: true });
    chrome.action.onClicked.fire({ id: 7 });
    await settle();
    expect(badge().at(-1)).toEqual({ tabId: 7, text: '' });
    expect(chrome.action.setTitle).toHaveBeenLastCalledWith({ tabId: 7, title: 'actionTitle' });
  });
});

describe('ext-clip validation', () => {
  it('validates engine requests', async () => {
    const { validateEngineRequest } = await import('../../src/background/ext-clip');
    const ok = { url: 'https://cdn.test/a.m3u8', kind: 'hls', start: 1, end: 31 };
    expect(validateEngineRequest(ok)).toEqual(ok);
    expect(validateEngineRequest({ ...ok, maxHeight: 720 })).toEqual({ ...ok, maxHeight: 720 });
    const anchor = { sequence: 1523, time: 6.006 };
    expect(validateEngineRequest({ ...ok, anchor })).toEqual({ ...ok, anchor });
    // Only the two fields cross into the engine.
    expect(validateEngineRequest({ ...ok, anchor: { ...anchor, extra: 'x' } })).toEqual({ ...ok, anchor });
    for (const bad of [
      { ...ok, url: 'file:///etc/passwd' },
      { ...ok, url: 'blob:https://x/1' },
      { ...ok, kind: 'dash' },
      { ...ok, start: 5, end: 5 },
      { ...ok, start: -1 },
      { ...ok, end: Infinity },
      { ...ok, start: Number.NaN },
      { ...ok, start: '1' },
      { ...ok, end: 1 + 601 },
      { ...ok, maxHeight: -1 },
      { ...ok, maxHeight: 1.5 },
      { ...ok, anchor: null },
      { ...ok, anchor: 7 },
      { ...ok, anchor: { sequence: -1, time: 0 } },
      { ...ok, anchor: { sequence: 1.5, time: 0 } },
      { ...ok, anchor: { sequence: '3', time: 0 } },
      { ...ok, anchor: { sequence: 3, time: -1 } },
      { ...ok, anchor: { sequence: 3, time: Infinity } },
      { ...ok, anchor: { sequence: 3 } },
      null,
      'x',
    ]) {
      expect(validateEngineRequest(bad)).toBeNull();
    }
  });

  it('sanitizes file names to a base name ending in .mp4', async () => {
    const { sanitizeFilename } = await import('../../src/background/ext-clip');
    expect(sanitizeFilename('clip-My Show-0_10-0_40.mp4')).toBe('clip-My Show-0_10-0_40.mp4');
    expect(sanitizeFilename('../../evil/../x.exe')).toBe('x.exe.mp4');
    expect(sanitizeFilename('C:\\Windows\\a:b*c?.MP4')).toBe('abc.mp4');
    expect(sanitizeFilename('...')).toBe('clip.mp4');
    expect(sanitizeFilename(42)).toBe('clip.mp4');
    expect(sanitizeFilename('a'.repeat(500)).length).toBe(124);
  });

  it('refuses a port clip when all-sites is off', async () => {
    const posted: unknown[] = [];
    const onMessage = event();
    const port = {
      name: 'pc/ext-clip',
      sender: { id: EXT_ID, tab: { id: 5 }, url: 'https://site.test/' },
      postMessage: (m: unknown) => posted.push(m),
      disconnect: vi.fn(),
      onMessage,
      onDisconnect: event(),
    };
    chrome.runtime.onConnect.fire(port);
    onMessage.fire({ type: 'start', filename: 'a.mp4', req: { url: 'https://cdn.test/a.mp4', kind: 'mp4', start: 0, end: 5 } });
    await new Promise((r) => setTimeout(r, 0));
    expect(posted).toEqual([{ type: 'error', code: 'unsupported', message: 'stopNeedsAllSites' }]);
  });

  it('drops ports from other extensions', () => {
    const port = { name: 'pc/ext-clip', sender: { id: 'other' }, disconnect: vi.fn(), onMessage: event(), onDisconnect: event() };
    chrome.runtime.onConnect.fire(port);
    expect(port.disconnect).toHaveBeenCalled();
    expect(port.onMessage.listeners.size).toBe(0);
  });
});

it.each(['toolbar', 'shortcut'])('dispatches a cold %s activation before any settings or badge read', async (entry) => {
  chrome.scripting.executeScript.mockResolvedValueOnce([{ frameId: 0 }] as never);
  chrome.tabs.sendMessage.mockResolvedValueOnce({ videos: 1, tooSmall: 0, handled: true });
  if (entry === 'toolbar') chrome.action.onClicked.fire({ id: 7 });
  else chrome.commands.onCommand.fire('clip-video', { id: 7 });

  // No await here. A worker with the tab in hand can inject in the event turn.
  expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
  expect(chrome.tabs.query).not.toHaveBeenCalled();
  expect(chrome.storage.sync.get).not.toHaveBeenCalled();
  expect(chrome.storage.session.get).not.toHaveBeenCalled();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1);
  expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'pc/count', single: true }, { frameId: 0 });
  expect(chrome.storage.session.get).toHaveBeenCalledWith('pc.flagged');
  expect(chrome.tabs.sendMessage.mock.invocationCallOrder[0]).toBeLessThan(chrome.storage.session.get.mock.invocationCallOrder[0]!);
});
