import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Fn = (...args: any[]) => unknown;

type Filter = { urls: string[]; types?: string[] };

/** A Chrome match pattern ('<all_urls>' or scheme://host/path, '*' as a wildcard) as a RegExp. */
function patternRe(p: string): RegExp {
  if (p === '<all_urls>') return /^(https?|wss?|ftp|file):/;
  const m = /^(\*|[a-z]+):\/\/([^/]*)(\/.*)$/.exec(p)!;
  const glob = (g: string) => g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const scheme = m[1] === '*' ? 'https?' : m[1]!;
  const host = m[2] === '*' ? '[^/]*' : glob(m[2]!);
  return new RegExp(`^${scheme}://${host}${glob(m[3]!)}$`);
}

/** Like chrome.events.Event; `fire` delivers only to listeners whose webRequest filter matches. */
function event() {
  const listeners = new Map<Fn, Filter | undefined>();
  const matches = (f: Filter | undefined, d: { url?: string; type?: string }) =>
    !f || ((!f.types || f.types.includes(d.type!)) && f.urls.some((u) => patternRe(u).test(d.url!)));
  return {
    listeners,
    addListener: vi.fn((f: Fn, filter?: Filter, _extra?: string[]) => void listeners.set(f, filter)),
    removeListener: vi.fn((f: Fn) => void listeners.delete(f)),
    hasListener: (f: Fn) => listeners.has(f),
    fire: (d: { url?: string; type?: string; [k: string]: unknown }) => [...listeners].forEach(([f, filter]) => matches(filter, d) && f(d)),
  };
}

function makeChrome(opts: { granted: boolean; webRequest?: boolean; session?: Record<string, unknown>; registered?: string[] }) {
  const state = {
    granted: opts.granted,
    registered: new Set<string>(opts.registered),
    session: { ...opts.session },
    closed: new Set<number>(),
    /** What chrome.tabs.get reports for a tab (url, pendingUrl). */
    tabs: {} as Record<number, { url?: string; pendingUrl?: string }>,
    open: [4, 5] as number[],
  };
  const chrome = {
    permissions: { contains: vi.fn(async () => state.granted) },
    scripting: {
      executeScript: vi.fn(async () => [{ result: ['https://player.test', 'https://site.test'] }]),
      getRegisteredContentScripts: vi.fn(async ({ ids }: { ids: string[] }) =>
        ids.filter((id) => state.registered.has(id)).map((id) => ({ id })),
      ),
      registerContentScripts: vi.fn(async (scripts: { id: string }[]) => {
        for (const s of scripts) {
          if (state.registered.has(s.id)) throw new Error(`Duplicate script ID '${s.id}'`);
          state.registered.add(s.id);
        }
      }),
      updateContentScripts: vi.fn(async (scripts: { id: string }[]) => {
        for (const s of scripts) if (!state.registered.has(s.id)) throw new Error(`No script with ID '${s.id}'`);
      }),
      unregisterContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => ids.forEach((id) => state.registered.delete(id))),
    },
    storage: {
      local: { get: vi.fn(async () => ({} as Record<string, unknown>)), onChanged: event() },
      session: {
        get: vi.fn(async (key: string) => (key in state.session ? { [key]: state.session[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(state.session, structuredClone(items))),
        remove: vi.fn(async (key: string) => void delete state.session[key]),
      },
    },
    webRequest: opts.webRequest === false ? undefined : { onHeadersReceived: event(), onBeforeRedirect: event() },
    tabs: {
      get: vi.fn(async (id: number) => {
        if (state.closed.has(id)) throw new Error(`No tab with id: ${id}.`);
        return { id, url: 'https://site.test', ...state.tabs[id] };
      }),
      query: vi.fn(async () => state.open.map((id) => ({ id }))),
      sendMessage: vi.fn(async (_id: number, _msg: unknown) => undefined),
    },
  };
  return { chrome, state };
}

async function load(opts: Parameters<typeof makeChrome>[0]) {
  const mock = makeChrome(opts);
  (globalThis as any).chrome = mock.chrome;
  vi.resetModules();
  const power = await import('../../src/background/power');
  return { ...mock, power };
}

const settle = () => vi.advanceTimersByTimeAsync(200);

function headers(type: string, url: string, extra: Record<string, unknown> = {}) {
  return { tabId: 4, frameId: 0, documentId: extra.frameId || type === 'xmlhttprequest' || type === 'other' ? 'doc' : undefined, type, url, statusCode: 200, timeStamp: 10, responseHeaders: [], ...extra };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as any).chrome;
});

it('leaves the registry asleep on startup and restores once for concurrent readers', async () => {
  const { chrome, power } = await load({ granted: false });
  await power.resumeRequests();
  expect(chrome.webRequest!.onHeadersReceived.addListener).not.toHaveBeenCalled();
  expect(chrome.storage.session.get).not.toHaveBeenCalled();
  await Promise.all([power.registryGet(4, 0), power.registryClearTab(5)]);
  expect(chrome.storage.session.get).toHaveBeenCalledExactlyOnceWith('pc.registry');
});

it('never registers a host listener on a failed grant check or a stale grant', async () => {
  const { chrome, power } = await load({ granted: true });
  const ev = chrome.webRequest!.onHeadersReceived;
  chrome.permissions.contains.mockRejectedValueOnce(new Error('unavailable'));
  await power.resumeRequests();
  const starting = power.resumeRequests();
  power.invalidateDiscovery();
  await starting;
  expect(ev.addListener).not.toHaveBeenCalled();
  await power.resumeRequests();
  expect(ev.listeners.size).toBe(3);
  power.invalidateDiscovery();
  expect(ev.listeners.size).toBe(0);
});

it('uses the restored registry before probing recurring playlists or their MP4 fragments', async () => {
  const url = 'https://cdn.test/stream/main.m3u8';
  const session = { 'pc.registry': [[4, [[0, [{ url, kind: 'hls', documentId: 'doc' }]]]]] };
  const { chrome, power } = await load({ granted: true, session });
  await power.resumeRequests();
  const fire = chrome.webRequest!.onHeadersReceived.fire;
  fire(headers('xmlhttprequest', url));
  fire(headers('xmlhttprequest', 'https://cdn.test/stream/1.mp4'));
  await settle();
  expect(chrome.tabs.get).not.toHaveBeenCalled();
  expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  expect(chrome.storage.session.set).not.toHaveBeenCalled();
  expect((await power.registryGet(4, 0, 'doc')).map(c => c.url)).toEqual([url]);
  fire(headers('xmlhttprequest', 'https://cdn.test/new.m3u8'));
  await settle();
  expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
});

describe('syncPower', () => {
  it('requires the same complete grant as the settings switch', async () => {
    const { power, chrome } = await load({ granted: false });
    expect(await power.isAllSites()).toBe(false);
    expect(chrome.permissions.contains).toHaveBeenCalledWith({ origins: ['<all_urls>'], permissions: ['downloads'] });
  });

  it('registers boot.js once and attaches the request listener when granted', async () => {
    const { chrome, state, power } = await load({ granted: true });
    const [a, b] = await Promise.all([power.syncPower(), power.syncPower()]);
    expect(a && b).toBe(true);
    expect(chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    expect(chrome.scripting.registerContentScripts.mock.calls[0]![0]).toEqual([
      {
        id: 'pc-boot',
        js: ['content/boot.js'],
        matches: ['<all_urls>'],
        allFrames: true,
        runAt: 'document_start',
        // persistAcrossSessions is left out on purpose: Chrome's default is true.
        excludeMatches: ['*://*.blocked.localhost/*'],
      },
    ]);
    expect(state.registered.has('pc-boot')).toBe(true);
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(3);
    const calls = chrome.webRequest!.onHeadersReceived.addListener.mock.calls as unknown as [
      Fn,
      { urls: string[]; types: string[] },
      string[]?,
    ][];
    // Document loads on every URL, for clearing frames; no headers needed.
    const frame = calls.find(([, f]) => f.types.includes('main_frame'))!;
    expect(frame[1]).toEqual({ urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] });
    expect(frame[2]).toBeUndefined();
    // Script fetches only for URLs that look like an HLS playlist or an MP4, never <all_urls>.
    const media = calls.find(([, f]) => f.types.includes('xmlhttprequest'))!;
    expect(media[1].types).toEqual(['xmlhttprequest', 'other']);
    expect(media[1].urls).not.toContain('<all_urls>');
    expect(media[1].urls).toEqual(expect.arrayContaining(['*://*/*.m3u*', '*://*/*.webm*', '*://*/*.mp4*', '*://*/*.m4v*', '*://*/*.mov*']));
    expect(media[1].urls.every((u) => u.startsWith('*://*/*.'))).toBe(true);
    expect(media[2]).toEqual(['responseHeaders']);
    // Requests by <video>/<audio> elements themselves: any URL, judged by Content-Type.
    const element = calls.find(([, f]) => f.types.includes('media'))!;
    expect(element[1]).toEqual({ urls: ['<all_urls>'], types: ['media'] });
    expect(element[2]).toEqual(['responseHeaders']);
    expect(calls.filter(([, f]) => f.types.includes('media'))).toHaveLength(1);
    await power.syncPower();
    expect(chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(3);
  });

  it('reattaches discovery on a fresh optional grant', async () => {
    const { chrome, state, power } = await load({ granted: false });
    await power.syncPower();
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(0);
    state.granted = true;
    await power.syncPower();
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(3);
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/first.mp4'));
    await settle();
    expect((await power.registryGet(4, 0)).map(c => c.url)).toEqual(['https://cdn.test/first.mp4']);
  });

  it('drops delayed script checks across revocation and immediate regrant', async () => {
    const { chrome, state, power } = await load({ granted: true });
    await power.syncPower();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    fire(headers('xmlhttprequest', 'https://cdn.test/old.m3u8'));
    await vi.advanceTimersByTimeAsync(30);
    state.granted = false;
    await power.syncPower();
    state.granted = true;
    await power.syncPower();
    fire(headers('media', 'https://cdn.test/new.mp4'));
    await settle();
    expect((await power.registryGet(4, 0)).map(c => c.url)).toEqual(['https://cdn.test/new.mp4']);
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.get).toHaveBeenCalledTimes(1);
  });

  it('does not reinstall network listeners after revocation during the boot update', async () => {
    const { chrome, state, power } = await load({ granted: true });
    chrome.scripting.registerContentScripts.mockImplementationOnce(async () => {
      state.granted = false;
      power.invalidateDiscovery();
    });
    await power.syncPower();
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(0);
  });

  it('unregisters, detaches and wipes the registry when revoked', async () => {
    const { chrome, state, power } = await load({ granted: true });
    await power.syncPower();
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/v.mp4'));
    await settle();
    expect(await power.registryGet(4, 0)).toHaveLength(1);

    state.granted = false;
    expect(await power.syncPower()).toBe(false);
    expect(state.registered.size).toBe(0);
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(0);
    expect(await power.registryGet(4, 0)).toEqual([]);
    await settle();
    expect(state.session['pc.registry']).toEqual([]);
  });

  it('reconciles a transient registration failure even when the settings tab is gone', async () => {
    const { chrome, state, power } = await load({ granted: true });
    chrome.scripting.registerContentScripts.mockRejectedValueOnce(new Error('registration failed'));
    expect(await power.syncPower()).toBe(true);
    expect(state.registered.has('pc-boot')).toBe(true);
    expect(chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(2);
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(3);
  });

  it('rechecks the grant before retrying a failed registration', async () => {
    const { chrome, state, power } = await load({ granted: true });
    chrome.scripting.registerContentScripts.mockImplementationOnce(async () => {
      state.granted = false;
      throw new Error('revoked during registration');
    });
    expect(await power.syncPower()).toBe(false);
    expect(chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
    expect(state.registered.size).toBe(0);
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(0);
  });

  it('reads registrations again when an older persisted script vanishes during update', async () => {
    const { chrome, state, power } = await load({ granted: true, registered: ['pc-boot'] });
    chrome.scripting.updateContentScripts.mockImplementationOnce(async () => {
      state.registered.clear();
      throw new Error('script no longer registered');
    });
    await power.syncPower();
    expect(state.registered.has('pc-boot')).toBe(true);
    expect(chrome.scripting.updateContentScripts).toHaveBeenCalledTimes(1);
    expect(chrome.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
  });

  it('recovers a failed unregister and notifies each open tab once', async () => {
    const { chrome, state, power } = await load({ granted: false, registered: ['pc-boot'] });
    chrome.scripting.unregisterContentScripts.mockRejectedValueOnce(new Error('unregister failed'));
    expect(await power.syncPower()).toBe(false);
    expect(state.registered.size).toBe(0);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(state.open.length);
  });

  it('bounds persistent scripting failures and still removes active controls on revocation', async () => {
    const { chrome, state, power } = await load({ granted: true });
    await power.syncPower();
    state.granted = false;
    chrome.scripting.unregisterContentScripts.mockRejectedValue(new Error('unregister failed'));
    expect(await power.syncPower()).toBe(false);
    expect(chrome.scripting.unregisterContentScripts).toHaveBeenCalledTimes(2);
    expect(chrome.webRequest!.onHeadersReceived.listeners.size).toBe(0);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(state.open.length);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(4, { type: 'pc/off' });
  });

  it('does nothing to unregister when never granted', async () => {
    const { chrome, power } = await load({ granted: false });
    expect(await power.syncPower()).toBe(false);
    expect(chrome.scripting.unregisterContentScripts).not.toHaveBeenCalled();
  });

  it('copes without the webRequest API', async () => {
    const { power } = await load({ granted: true, webRequest: false });
    expect(() => power.attachRequestListener()).not.toThrow();
    expect(await power.syncPower()).toBe(true);
  });

  it('reports false when permissions.contains throws', async () => {
    const { chrome, power } = await load({ granted: true });
    chrome.permissions.contains.mockRejectedValueOnce(new Error('boom'));
    expect(await power.isAllSites()).toBe(false);
  });
});

describe('request registry', () => {
  it('records media responses, resets on navigation and mirrors to session storage', async () => {
    const { chrome, state, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    fire(headers('xmlhttprequest', 'https://cdn.test/master.m3u8', {
      responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
    }));
    fire(headers('xmlhttprequest', 'https://cdn.test/seg1.ts'));
    fire(headers('media', 'https://cdn.test/v.mp4', { statusCode: 404 }));
    fire(headers('media', 'https://cdn.test/bg.mp4', { tabId: -1 }));
    await settle(); // Script discovery waits for the resource timing entry.
    fire(headers('media', 'https://embed.test/e.mp4', { frameId: 3 }));
    await settle();

    const top = await power.registryGet(4, 0);
    expect(top.map((c) => [c.url, c.kind, c.contentType])).toEqual([
      ['https://cdn.test/master.m3u8', 'hls', 'application/vnd.apple.mpegurl'],
    ]);
    expect(await power.registryGet(4, 3)).toHaveLength(1);
    expect(state.session['pc.registry']).toEqual([[4, [[0, expect.any(Array)], [3, expect.any(Array)]]]]);

    fire(headers('sub_frame', 'https://embed.test/player.html', { frameId: 3 }));
    await settle();
    expect(await power.registryGet(4, 3)).toEqual([]);
    expect(await power.registryGet(4, 0)).toHaveLength(1);

    fire(headers('main_frame', 'https://site.test/next'));
    await settle();
    expect(await power.registryGet(4, 0)).toEqual([]);
    expect(state.session['pc.registry']).toEqual([]);
  });

  it('coalesces a burst into fewer storage writes than events', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    for (let i = 0; i < 10; i++) chrome.webRequest!.onHeadersReceived.fire(headers('media', `https://cdn.test/${i}.mp4`));
    await settle();
    expect(chrome.storage.session.set.mock.calls.length).toBeLessThan(10);
    const last = chrome.storage.session.set.mock.calls.at(-1)![0] as Record<string, any>;
    expect(last['pc.registry'][0][1][0][1]).toHaveLength(10);
  });

  it('drops the stored copy when a write fails, so a restarted worker starts empty', async () => {
    const { chrome, state, power } = await load({ granted: true });
    power.attachRequestListener();
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/a.mp4'));
    await settle();
    expect(state.session['pc.registry']).toBeDefined();
    chrome.storage.session.set.mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'));
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/b.mp4'));
    await settle();
    expect(chrome.storage.session.remove).toHaveBeenCalledWith('pc.registry');
    expect(state.session['pc.registry']).toBeUndefined();
    // The in-memory registry still has both.
    expect((await power.registryGet(4, 0)).map((c) => c.url)).toEqual(['https://cdn.test/b.mp4', 'https://cdn.test/a.mp4']);
  });

  it('does not write storage again when the same playlist or MP4 is fetched again', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const live = headers('xmlhttprequest', 'https://cdn.test/live/chunklist.m3u8', {
      responseHeaders: [{ name: 'content-type', value: 'application/vnd.apple.mpegurl' }],
    });
    chrome.webRequest!.onHeadersReceived.fire(live);
    await settle();
    const writes = chrome.storage.session.set.mock.calls.length;
    expect(writes).toBe(1);
    for (let i = 0; i < 5; i++) chrome.webRequest!.onHeadersReceived.fire({ ...live, timeStamp: 20 + i });
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/v.mp4', { statusCode: 206, responseHeaders: [{ name: 'Content-Range', value: 'bytes 0-999/1000' }] }));
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/v.mp4', { statusCode: 206, responseHeaders: [{ name: 'Content-Range', value: 'bytes 0-999/1000' }] }));
    await settle();
    expect(chrome.storage.session.set.mock.calls.length).toBe(writes + 1);
  });

  it('runs the page script once for a live playlist that keeps refreshing, and never for its segments', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    const live = headers('xmlhttprequest', 'https://cdn.test/live/chunklist.m3u8', {
      responseHeaders: [{ name: 'content-type', value: 'application/vnd.apple.mpegurl' }],
    });
    fire(live);
    await settle();
    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      fire({ ...live, timeStamp: 20 + i });
      fire(headers('xmlhttprequest', `https://cdn.test/live/fileSequence${i}.mp4`, { timeStamp: 20 + i }));
    }
    await settle();
    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
    expect((await power.registryGet(4, 0)).map((e) => e.url)).toEqual(['https://cdn.test/live/chunklist.m3u8']);
  });

  it('finds an extension-less MP4 a <video> element loads, by its Content-Type (#7)', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/media/12345?sig=abc', {
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }],
    }));
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/music/77', {
      responseHeaders: [{ name: 'Content-Type', value: 'audio/mpeg' }],
    }));
    await settle();
    expect((await power.registryGet(4, 0)).map((c) => [c.url, c.kind])).toEqual([['https://cdn.test/media/12345?sig=abc', 'mp4']]);
  });

  it('does not see an extension-less playlist a script player fetches (that video is recorded instead)', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const ct = { responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }] };
    chrome.webRequest!.onHeadersReceived.fire(headers('xmlhttprequest', 'https://cdn.test/live/playlist?id=3', ct));
    chrome.webRequest!.onHeadersReceived.fire(headers('xmlhttprequest', 'https://cdn.test/live/playlist.m3u8?id=3', ct));
    await settle();
    expect((await power.registryGet(4, 0)).map((c) => c.url)).toEqual(['https://cdn.test/live/playlist.m3u8?id=3']);
  });

  it('keeps frame order across a worker restart, so the top frame is not evicted first', async () => {
    const first = await load({ granted: true });
    first.power.attachRequestListener();
    for (let f = 1; f < 16; f++) first.chrome.webRequest!.onHeadersReceived.fire(headers('media', `https://ads.test/${f}.mp4`, { frameId: f }));
    await settle(); // Frame eligibility is asynchronous. Establish the eviction order explicitly.
    first.chrome.webRequest!.onHeadersReceived.fire(headers('xmlhttprequest', 'https://cdn.test/master.m3u8'));
    await settle();

    const second = await load({ granted: true, session: first.state.session });
    second.power.attachRequestListener();
    second.chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://ads.test/new.mp4', { frameId: 99 }));
    await settle();
    expect((await second.power.registryGet(4, 0)).map((c) => c.url)).toEqual(['https://cdn.test/master.m3u8']);
    expect(await second.power.registryGet(4, 1)).toEqual([]);
  });

  it('restores the registry after a worker restart and clears closed tabs', async () => {
    const first = await load({ granted: true });
    first.power.attachRequestListener();
    first.chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/v.mp4'));
    await settle();

    const second = await load({ granted: true, session: first.state.session });
    expect((await second.power.registryGet(4, 0)).map((c) => c.url)).toEqual(['https://cdn.test/v.mp4']);
    await second.power.registryClearTab(4);
    expect(await second.power.registryGet(4, 0)).toEqual([]);
  });

  it('drops a response that arrives after its tab was removed (a request in flight as the tab closed)', async () => {
    const { chrome, state, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    fire(headers('media', 'https://cdn.test/v.mp4', { statusCode: 206, responseHeaders: [{ name: 'Content-Range', value: 'bytes 0-999/1000' }], requestId: '49' }));
    fire(headers('media', 'https://other.test/w.mp4', { tabId: 5 }));
    await settle();
    expect(await power.registryGet(4, 0)).toHaveLength(1);

    // Chrome's order: tabs.onRemoved, then the headers of a range request the closing tab had started.
    state.closed.add(4);
    await power.registryClearTab(4);
    fire(headers('media', 'https://cdn.test/v.mp4', { statusCode: 206, responseHeaders: [{ name: 'Content-Range', value: 'bytes 0-999/1000' }], requestId: '50' }));
    await settle();
    expect(await power.registryGet(4, 0)).toEqual([]);
    expect(state.session['pc.registry']).toEqual([[5, [[0, expect.any(Array)]]]]);
    // Open tabs keep what they record; the check runs only when a response adds something.
    expect(await power.registryGet(5, 0)).toHaveLength(1);
    expect(chrome.tabs.get.mock.calls.map(([id]) => id)).toEqual([4, 5, 4]);
  });
});

describe('request registry and documents', () => {
  const OLD = 'A'.repeat(32);
  const NEW = 'B'.repeat(32);

  it('does not serve the next page a response of the old page that arrives after the load cleared the tab', async () => {
    const { chrome, state, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    fire(headers('xmlhttprequest', 'https://old.test/v/index.m3u8', { documentId: OLD }));
    await settle();
    // Chrome's order: the next page's headers (the load clears the tab), then a keepalive fetch of
    // the old page answers, then the new page asks. The new page's video is MSE (blob:).
    fire(headers('main_frame', 'https://new.test/watch'));
    fire(headers('xmlhttprequest', 'https://old.test/v/late.mp4', { documentId: OLD }));
    await settle();
    expect((await power.registryGet(4, 0)).map((c) => c.url)).toEqual(['https://old.test/v/late.mp4']);
    expect(await power.registryGet(4, 0, NEW)).toEqual([]);

    // A worker restart between the record and the question keeps the document id.
    const second = await load({ granted: true, session: state.session });
    expect(await second.power.registryGet(4, 0, NEW)).toEqual([]);
    expect((await second.power.registryGet(4, 0, OLD)).map((c) => c.url)).toEqual(['https://old.test/v/late.mp4']);

    // A script request without a document cannot be verified. Element media still works.
    second.power.attachRequestListener();
    const again = second.chrome.webRequest!.onHeadersReceived.fire;
    again(headers('media', 'https://new.test/v.mp4', { documentId: NEW }));
    again(headers('xmlhttprequest', 'https://new.test/nodoc.m3u8', { documentId: undefined }));
    again(headers('media', 'https://new.test/nodoc.mp4'));
    await settle();
    expect((await second.power.registryGet(4, 0, NEW)).map((c) => c.url)).toEqual([
      'https://new.test/nodoc.mp4',
      'https://new.test/v.mp4',
    ]);
    // Nothing a content script gets names a document.
    expect(JSON.stringify(await second.power.registryGet(4, 0, NEW))).not.toContain(NEW);
  });

  it('keeps the page in view when a prerendered page loads (a main_frame with its own frame id)', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    fire(headers('xmlhttprequest', 'https://site.test/v/index.m3u8', { documentId: OLD }));
    fire(headers('media', 'https://next.test/early.mp4', { frameId: 7, documentId: NEW }));
    await settle();
    // The prerender's document load clears its own frame only.
    fire(headers('main_frame', 'https://next.test/watch', { frameId: 7 }));
    await settle();
    expect((await power.registryGet(4, 0, OLD)).map((c) => c.url)).toEqual(['https://site.test/v/index.m3u8']);
    expect(await power.registryGet(4, 7, NEW)).toEqual([]);
    // A load in the top frame still clears the tab.
    fire(headers('main_frame', 'https://next.test/watch'));
    await settle();
    expect(await power.registryGet(4, 0, OLD)).toEqual([]);
  });

  it('files a frame request under that frame and its document, as the asking frame sends them', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    fire(headers('media', 'https://embed.test/e.mp4', { frameId: 3, documentId: NEW }));
    fire(headers('media', 'https://top.test/t.mp4', { frameId: 0, documentId: OLD }));
    await settle();
    expect((await power.registryGet(4, 3, NEW)).map((c) => c.url)).toEqual(['https://embed.test/e.mp4']);
    expect(await power.registryGet(4, 3, OLD)).toEqual([]);
    expect((await power.registryGet(4, 0, OLD)).map((c) => c.url)).toEqual(['https://top.test/t.mp4']);
  });
});

describe('blocked hosts (R8)', () => {
  // The unit build blocks blocked.localhost (vitest.config.ts); the store build's list comes from scripts/build-config.mjs.
  const BOOT = {
    id: 'pc-boot',
    js: ['content/boot.js'],
    matches: ['<all_urls>'],
    allFrames: true,
    runAt: 'document_start',
    // persistAcrossSessions is left out on purpose: Chrome's default is true.
    excludeMatches: ['*://*.blocked.localhost/*'],
  };

  it('keeps boot.js off blocked hosts at registration: the bare domain and every subdomain', async () => {
    const { chrome, power } = await load({ granted: true });
    await power.syncPower();
    expect(chrome.scripting.registerContentScripts.mock.calls[0]![0]).toEqual([BOOT]);
    expect(chrome.scripting.updateContentScripts).not.toHaveBeenCalled();
  });

  it('brings a registration kept from an older version up to date instead of leaving it as it was', async () => {
    // Registered by 0.1 before this change (persistAcrossSessions), without the exclusions.
    const { chrome, state, power } = await load({ granted: true, registered: ['pc-boot'] });
    expect(await power.syncPower()).toBe(true);
    expect(chrome.scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(chrome.scripting.updateContentScripts).toHaveBeenCalledWith([BOOT]);
    expect(state.registered.has('pc-boot')).toBe(true);
  });

  it('requires a live document with known allowed ancestors before mirroring an embedded player', async () => {
    const { chrome, power, state } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    const request = headers('media', 'https://cdn.test/embed.mp4', { frameId: 9 });
    fire({ ...request, documentId: undefined });
    const probe = chrome.scripting.executeScript;
    expect(probe).not.toHaveBeenCalled();
    probe.mockRejectedValueOnce(new Error('navigated'));
    fire(request);
    for (const ancestor of ['null', 'https://blocked.localhost', '']) {
      probe.mockResolvedValueOnce([{ result: ['https://player.test', ancestor, 'https://top.test'] }]);
      fire(request);
    }
    await settle();
    expect(state.session['pc.registry']).toBeUndefined();
    fire(request);
    await settle();
    expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ target: { tabId: 4, documentIds: ['doc'] } }));
    expect(await power.registryGet(4, 9, 'doc')).toHaveLength(1);
  });

  it('keeps the first MP4 range and HLS requests but ignores redirected continuations with new IDs', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    const range = (requestId: string, start: number) => ({
      requestId, statusCode: 206, responseHeaders: [{ name: 'Content-Range', value: `bytes ${start}-999/1000` }],
    });
    fire(headers('media', 'https://blocked.localhost/hop', { statusCode: 302, requestId: 'a' }));
    fire(headers('media', 'https://cdn.test/hop', { statusCode: 307, requestId: 'a' }));
    fire(headers('media', 'https://cdn.test/drop.mp4', range('a', 0)));
    fire(headers('media', 'https://cdn.test/drop.mp4', range('b', 500)));
    fire(headers('media', 'https://cdn.test/keep.mp4', range('c', 0)));
    fire(headers('xmlhttprequest', 'https://cdn.test/other.m3u8', range('d', 0)));
    await settle();
    expect((await power.registryGet(4, 0)).map((e) => e.url)).toEqual(['https://cdn.test/other.m3u8', 'https://cdn.test/keep.mp4']);
  });

  it('cannot repopulate the mirror after revocation during a script check', async () => {
    const { chrome, power, state } = await load({ granted: true });
    power.attachRequestListener();
    chrome.webRequest!.onHeadersReceived.fire(headers('xmlhttprequest', 'https://cdn.test/video.m3u8'));
    state.granted = false;
    await power.syncPower();
    await settle();
    expect(await power.registryGet(4, 0)).toEqual([]);
    expect(state.session['pc.registry']).toBeUndefined();
  });

  it('looks again for a list that finishes loading late, and gives up in the end', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const list = { responseHeaders: [{ name: 'content-type', value: 'application/x-mpegurl' }] };
    const look = chrome.scripting.executeScript;
    // The page has no record of it until its last byte is in.
    look.mockResolvedValueOnce([{ result: [] }]).mockResolvedValueOnce([{ result: [] }]);
    chrome.webRequest!.onHeadersReceived.fire(headers('xmlhttprequest', 'https://cdn.test/play?list=1.m3u8', list));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await power.registryGet(4, 0)).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await power.registryGet(4, 0)).map((c) => c.url)).toEqual(['https://cdn.test/play?list=1.m3u8']);
    look.mockClear().mockResolvedValue([{ result: [] }]);
    chrome.webRequest!.onHeadersReceived.fire(headers('xmlhttprequest', 'https://cdn.test/play?list=2.m3u8', list));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(look).toHaveBeenCalledTimes(3);
    expect(await power.registryGet(4, 0)).toHaveLength(1);
  });

  it('checks only the exact script URL and rejects missing, indirect or stale resource timing', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const url = 'https://cdn.test/video.m3u8';
    chrome.webRequest!.onHeadersReceived.fire(headers('xmlhttprequest', url, { timeStamp: 1000 }));
    await settle();
    const probe = chrome.scripting.executeScript.mock.calls[0] as unknown as [{
      args: [string, number]; func: (u: string, t: number) => string[]; target: { documentIds: string[] };
    }];
    expect(probe[0].args).toEqual([url, 1000]);
    expect(probe[0].target.documentIds).toEqual(['doc']);
    const getEntriesByName = vi.fn().mockReturnValueOnce([]).mockReturnValueOnce([{ responseEnd: 399 }]).mockReturnValueOnce([{ responseEnd: 400 }]);
    vi.stubGlobal('performance', { timeOrigin: 100, getEntriesByName });
    vi.stubGlobal('origin', 'https://site.test');
    vi.stubGlobal('location', { ancestorOrigins: [] });
    try {
      expect(probe[0].func(...probe[0].args)).toEqual([]);
      expect(probe[0].func(...probe[0].args)).toEqual([]);
      expect(probe[0].func(...probe[0].args)).toEqual(['https://site.test']);
      expect(getEntriesByName).toHaveBeenCalledWith(url, 'resource');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('records nothing a blocked host sends, asks for or redirects to, and still records the rest', async () => {
    const { chrome, power } = await load({ granted: true });
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    const hls = { responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }] };
    // The requested address: the bare domain, a subdomain, other case, a trailing dot.
    fire(headers('xmlhttprequest', 'https://blocked.localhost/v/index.m3u8', hls));
    fire(headers('media', 'https://cdn.BLOCKED.localhost./v.mp4', { frameId: 2 }));
    // The initiator: a blocked page (or embedded player) asking an allowed host.
    fire(headers('xmlhttprequest', 'https://cdn.test/a/index.m3u8', { ...hls, initiator: 'https://www.blocked.localhost' }));
    // A redirect from a blocked address to an allowed one (one request id), and from an allowed one to a blocked one.
    fire(headers('media', 'https://blocked.localhost/hop.mp4', { statusCode: 302, requestId: 'r1' }));
    fire(headers('media', 'https://cdn.test/after-hop.mp4', { requestId: 'r1' }));
    fire(headers('media', 'https://cdn.test/hop.mp4', { statusCode: 302, requestId: 'r2' }));
    fire(headers('media', 'https://media.blocked.localhost/v.mp4', { requestId: 'r2' }));
    // Only the allowed destination was visible. No matching direct resource in this document.
    expect(chrome.webRequest!.onBeforeRedirect.addListener).not.toHaveBeenCalled();
    chrome.scripting.executeScript.mockResolvedValueOnce([{ result: [] }]);
    fire(headers('xmlhttprequest', 'https://cdn.test/hop.m3u8', { ...hls, requestId: 'opaque' }));
    await settle();
    // Positive controls beside them: an allowed page's own media, and an allowed redirect.
    fire(headers('xmlhttprequest', 'https://cdn.test/ok/index.m3u8', { ...hls, initiator: 'https://site.test' }));
    fire(headers('media', 'https://cdn.test/hop2.mp4', { statusCode: 302, requestId: 'r3' }));
    fire(headers('media', 'https://cdn.test/landed.mp4', { requestId: 'r3' }));
    // A later request reusing nothing of the redirect above.
    fire(headers('media', 'https://cdn.test/after-hop.mp4', { requestId: 'r4', frameId: 2 }));
    await settle();
    expect((await power.registryGet(4, 0)).map((c) => c.url)).toEqual(['https://cdn.test/ok/index.m3u8', 'https://cdn.test/landed.mp4']);
    expect((await power.registryGet(4, 2)).map((c) => c.url)).toEqual(['https://cdn.test/after-hop.mp4']);
  });

  it('records nothing in a tab that shows a blocked page, also from an allowed player embedded in it', async () => {
    const { chrome, state, power } = await load({ granted: true });
    power.attachRequestListener();
    state.open = [4, 6, 7];
    state.tabs[6] = { url: 'https://www.blocked.localhost/watch?v=1' };
    // Navigating to a blocked page: its address is still pending.
    state.tabs[7] = { url: 'https://site.test/', pendingUrl: 'https://blocked.localhost./x' };
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    for (const tabId of [4, 6, 7]) {
      fire(headers('media', 'https://cdn.test/embedded.mp4', { tabId, frameId: 3, initiator: 'https://player.test' }));
      fire(headers('xmlhttprequest', 'https://cdn.test/top/index.m3u8', { tabId }));
    }
    await settle();
    expect((await power.registryGet(4, 3)).map((c) => c.url)).toEqual(['https://cdn.test/embedded.mp4']);
    expect(await power.registryGet(4, 0)).toHaveLength(1);
    for (const tabId of [6, 7]) {
      expect(await power.registryGet(tabId, 0)).toEqual([]);
      expect(await power.registryGet(tabId, 3)).toEqual([]);
    }
    expect((state.session['pc.registry'] as [number][]).map(([t]) => t)).toEqual([4]);
  });

  it('tells open pages to drop a Clip button at once when the grant goes, and only then', async () => {
    const { chrome, state, power } = await load({ granted: false });
    await power.syncPower();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    state.granted = true;
    await power.syncPower();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    state.granted = false;
    await power.syncPower();
    expect(chrome.tabs.sendMessage.mock.calls).toEqual([
      [4, { type: 'pc/off' }],
      [5, { type: 'pc/off' }],
    ]);
    // Already off: no second round.
    await power.syncPower();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(2);
  });
});

describe('passive discovery follows local visibility preferences', () => {
  for (const view of [{ quiet: true }, { hover: false }, { skip: ['site.test'] },
    { skip: [null] }, { skip: ['one.test,two.test'] }, { skip: 'broken' }]) {
    it('forgets existing entries and drops pending checks on ' + JSON.stringify(view), async () => {
      const { chrome, power, state } = await load({ granted: true });
      state.tabs[4] = { url: 'https://www.site.test/watch' };
      power.attachRequestListener();
      const fire = chrome.webRequest!.onHeadersReceived.fire;
      fire(headers('media', 'https://cdn.test/old.mp4'));
      await settle();
      expect(await power.registryGet(4, 0)).toHaveLength(1);
      fire(headers('xmlhttprequest', 'https://cdn.test/wait.m3u8'));
      await vi.advanceTimersByTimeAsync(30);
      chrome.storage.local.onChanged.fire({ barView: { newValue: view } });
      fire(headers('media', 'https://cdn.test/hidden.mp4'));
      fire(headers('media', 'https://cdn.test/embedded.mp4', { frameId: 2 }));
      await settle();
      expect(await power.registryGet(4, 0)).toEqual([]);
      expect(await power.registryGet(4, 2)).toEqual([]);
      expect(state.session['pc.registry']).toEqual([]);
      expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
      expect(await power.isAllSites()).toBe(true);
      chrome.storage.local.onChanged.fire({ barView: { oldValue: view } });
      fire(headers('media', 'https://cdn.test/new.mp4'));
      await settle();
      expect((await power.registryGet(4, 0)).map(c => c.url)).toEqual(['https://cdn.test/new.mp4']);
    });
  }

  it('checks initial exclusions against the entire frame chain, media, redirect, tab and initiator', async () => {
    const { chrome, power, state } = await load({ granted: true });
    chrome.storage.local.get.mockResolvedValue({ barView: { skip: ['excluded.test'] } });
    state.tabs[4] = { url: 'https://site.test/watch' };
    state.tabs[8] = { url: undefined };
    state.tabs[5] = { url: 'https://other.test', pendingUrl: 'https://excluded.test' };
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    chrome.scripting.executeScript.mockResolvedValueOnce([{ result: ['https://cdn.test', 'https://www.excluded.test', 'https://site.test'] }]);
    fire(headers('media', 'https://cdn.test/still.mp4', { frameId: 2 }));
    fire(headers('media', 'https://cdn.test/from.mp4', { initiator: 'https://player.excluded.test' }));
    fire(headers('media', 'https://excluded.test/top.mp4', { requestId: 'chain', statusCode: 302 }));
    fire(headers('media', 'https://cdn.test/to.mp4', { requestId: 'chain' }));
    fire(headers('media', 'https://cdn.test/pending.mp4', { tabId: 5 }));
    fire(headers('media', 'https://cdn.test/no-url.mp4', { tabId: 8 }));
    fire(headers('media', 'https://cdn.test/ok.mp4'));
    await settle();
    expect(chrome.storage.local.get).toHaveBeenCalledTimes(1);
    expect((await power.registryGet(4, 0)).map(c => c.url)).toEqual(['https://cdn.test/ok.mp4']);
    expect(JSON.stringify(state.session).match(/https:[^"]+/g)).toEqual(['https://cdn.test/ok.mp4']);
    chrome.storage.local.onChanged.fire({
      barView: { oldValue: { skip: ['excluded.test'] }, newValue: { skip: ['excluded.test'], right: true } },
    });
    expect(await power.registryGet(4, 0)).toHaveLength(1);
  });

  it('fails closed on settings read failure, even with a session mirror', async () => {
    const session = { 'pc.registry': [[4, [[0, [{ url: 'https://cdn.test/old.mp4' }]]]]] };
    const { chrome, power, state } = await load({ granted: true, session });
    chrome.storage.local.get.mockRejectedValue(new Error('unavailable'));
    power.attachRequestListener();
    chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/private.mp4'));
    await settle();
    expect(await power.registryGet(4, 0)).toEqual([]);
    expect(state.session['pc.registry']).toEqual([]);
    expect(chrome.tabs.get).not.toHaveBeenCalled();
  });

  it('a stale initial snapshot cannot record into the newer quiet interval', async () => {
    const { chrome, power } = await load({ granted: true });
    let release!: (x: Record<string, unknown>) => void;
    chrome.storage.local.get.mockImplementationOnce(() => new Promise(res => { release = res; }));
    power.attachRequestListener();
    const fire = chrome.webRequest!.onHeadersReceived.fire;
    fire(headers('media', 'https://cdn.test/first.mp4'));
    chrome.storage.local.onChanged.fire({ barView: { newValue: { quiet: true } } });
    release({});
    fire(headers('media', 'https://cdn.test/second.mp4'));
    await settle();
    expect(await power.registryGet(4, 0)).toEqual([]);
    expect(chrome.tabs.get).not.toHaveBeenCalled();
  });
});

it('does not resurrect pending frame checks when discovery is paused and resumed', async () => {
  const { chrome, power, state } = await load({ granted: true });
  let finish!: (frames: { result: string[] }[]) => void;
  chrome.scripting.executeScript.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  power.attachRequestListener();
  chrome.webRequest!.onHeadersReceived.fire(headers('media', 'https://cdn.test/in-flight.mp4', { frameId: 2 }));
  await settle();
  const quiet = { quiet: true };
  chrome.storage.local.onChanged.fire({ barView: { newValue: quiet } });
  chrome.storage.local.onChanged.fire({ barView: { oldValue: quiet } });
  finish([{ result: ['https://player.test', 'https://site.test'] }]);
  await settle();
  expect(await power.registryGet(4, 2)).toEqual([]);
  expect(state.session['pc.registry']).toBeUndefined();
});
