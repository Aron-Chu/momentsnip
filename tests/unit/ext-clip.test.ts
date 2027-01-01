// The worker side of the extension-context copy: request checks, the offscreen document's
// lifetime, and reporting a save only when chrome.downloads has finished it.
// The unit config blocks 'blocked.localhost'.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENGINE_MSG } from '../../src/shared/contracts';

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
const OFFSCREEN = { id: EXT_ID, url: BASE + 'offscreen/offscreen.html' };
const REQ = { url: 'https://cdn.test/a.mp4', kind: 'mp4', start: 1, end: 31 };

/** Browser state that outlives a worker restart. */
interface Browser {
  doc: boolean;
  session: Record<string, unknown>;
  /** Held hasDocument() calls, when holding. */
  held: (() => void)[] | null;
  downloads: Map<number, { state: string; filename: string }>;
  nextId: number;
  /** What the worker did, in order. A clip message records whether the document existed then. */
  log: string[];
}

function newBrowser(): Browser {
  return { doc: false, session: {}, held: null, downloads: new Map(), nextId: 1, log: [] };
}

function makeChrome(b: Browser) {
  return {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => BASE + p,
      onConnect: event(),
      onMessage: event(),
      sendMessage: vi.fn(async (m: { type: string; id?: string; url?: string }) => {
        b.log.push(m.type === 'clip' ? `clip:${b.doc ? 'doc' : 'NO-DOC'}` : `${m.type}:${m.id ?? m.url}`);
      }),
    },
    permissions: { onRemoved: event(), contains: vi.fn(async () => true) },
    offscreen: {
      Reason: { BLOBS: 'BLOBS' },
      hasDocument: vi.fn(() =>
        b.held ? new Promise<boolean>((ok) => b.held!.push(() => ok(b.doc))) : Promise.resolve(b.doc),
      ),
      createDocument: vi.fn(async () => {
        b.doc = true;
        b.log.push('create');
      }),
      closeDocument: vi.fn(async () => {
        b.doc = false;
        b.log.push('close');
      }),
    },
    downloads: {
      onChanged: event(),
      download: vi.fn(async ({ filename }: { filename: string }) => {
        const id = b.nextId++;
        b.downloads.set(id, { state: 'in_progress', filename: 'C:\\Users\\me\\Downloads\\' + filename });
        return id;
      }),
      search: vi.fn(async ({ id }: { id: number }) => {
        const d = b.downloads.get(id);
        return d ? [{ id, ...d }] : [];
      }),
      cancel: vi.fn(async (id: number) => {
        b.log.push(`download-cancel:${id}`);
      }),
      erase: vi.fn(async ({ id }: { id: number }) => (b.downloads.delete(id) ? [id] : [])),
    },
    storage: {
      local: { onChanged: event() },
      session: {
        get: vi.fn(async (k: string) => (k in b.session ? { [k]: structuredClone(b.session[k]) } : {})),
        set: vi.fn(async (o: Record<string, unknown>) => void Object.assign(b.session, structuredClone(o))),
      },
    },
  };
}

let browser: Browser;
let chrome: ReturnType<typeof makeChrome>;
let ext: typeof import('../../src/background/ext-clip');

/** A fresh worker (module state lost) on top of `browser`. */
async function bootWorker(): Promise<void> {
  chrome = makeChrome(browser);
  (globalThis as any).chrome = chrome;
  vi.resetModules();
  ext = await import('../../src/background/ext-clip');
  ext.registerExtClip();
}

beforeEach(async () => {
  browser = newBrowser();
  await bootWorker();
});
afterEach(() => delete (globalThis as any).chrome);

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** Opens a content-script port and starts a save; resolves once the clip went to offscreen (or failed). */
async function save(opts: { page?: string; req?: object; incognito?: boolean } = {}) {
  const posted: any[] = [];
  const onMessage = event();
  const port = {
    name: 'pc/ext-clip',
    sender: { id: EXT_ID, tab: { id: 5, incognito: opts.incognito === true }, url: opts.page ?? 'https://site.test/watch' },
    postMessage: (m: unknown) => posted.push(m),
    disconnect: vi.fn(),
    onMessage,
    onDisconnect: event(),
  };
  const before = chrome.runtime.sendMessage.mock.calls.length;
  chrome.runtime.onConnect.fire(port);
  onMessage.fire({ type: 'start', filename: 'a.mp4', req: opts.req ?? REQ });
  await flush();
  const clip = chrome.runtime.sendMessage.mock.calls.slice(before).map((c) => c[0]).find((m: any) => m.type === 'clip');
  return { posted, id: clip?.id as string | undefined, clip, send: (m: object) => onMessage.fire(m), port };
}

const fromOffscreen = (m: object): void => void chrome.runtime.onMessage.fire({ source: 'offscreen', ...m }, OFFSCREEN);
const blobUrl = (n: number): string => `blob:${BASE.slice(0, -1)}/${n}`;

function endDownload(id: number, state: 'complete' | 'interrupted', savedAs?: string): void {
  const d = browser.downloads.get(id)!;
  d.state = state;
  if (savedAs) d.filename = 'C:\\Users\\me\\Downloads\\' + savedAs;
  chrome.downloads.onChanged.fire({ id, state: { previous: 'in_progress', current: state } });
}

describe('request checks', () => {
  it('accepts an exact 10:00 range even when the subtraction rounds up', () => {
    const req = { url: 'https://cdn.test/a.m3u8', kind: 'hls', start: 550.592, end: 1150.592 };
    expect(1150.592 - 550.592).toBeGreaterThan(600);
    expect(ext.validateEngineRequest(req)).toEqual(req);
    expect(ext.validateEngineRequest({ ...req, end: 1150.7 })).toBeNull();
  });

  it('takes HLS, MP4 and DASH, and no other kind', () => {
    for (const kind of ['hls', 'mp4', 'dash']) expect(ext.validateEngineRequest({ ...REQ, kind })).toMatchObject({ kind });
    expect(ext.validateEngineRequest({ ...REQ, kind: 'webm' })).toBeNull();
  });

  it('refuses a media URL on a blocked host, trailing dot included', async () => {
    for (const url of ['https://a.blocked.localhost/v.mp4', 'https://a.blocked.localhost./v.mp4']) {
      const { posted, clip } = await save({ req: { ...REQ, url } });
      expect(clip).toBeUndefined();
      expect(posted).toEqual([{ type: 'error', code: 'blocked', message: 'stopBlockedHost' }]);
    }
  });

  it('refuses a local media URL from a page that is not local', async () => {
    for (const url of ['http://127.0.0.1:8000/v.mp4', 'http://192.168.1.1/v.mp4', 'http://[::1]/v.mp4', 'http://nas.localhost/v.mp4']) {
      const { posted, clip } = await save({ req: { ...REQ, url } });
      expect(clip).toBeUndefined();
      // The engine's fixed value, so the content script tells it apart from a blocked host.
      expect(posted).toEqual([{ type: 'error', code: 'blocked', message: ENGINE_MSG.localAddress }]);
    }
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it('takes the length of the player\'s own file from what the worker saw, not from the page', async () => {
    const url = 'https://cdn.test/v.mp4', req = { ...REQ, url, kind: 'mp4', direct: true, size: 5 };
    expect(ext.validateEngineRequest(req)).toEqual({ ...REQ, url, kind: 'mp4', direct: true });
    const sent = async (r: object) => ((await save({ req: r })).clip as unknown as { req: { size?: number } }).req;
    expect((await sent(req)).size).toBeUndefined();
    const power = await import('../../src/background/power');
    const seen = vi.spyOn(power, 'registryGet').mockResolvedValue([
      { url: url + '?other', kind: 'mp4', from: 'registry', score: 1, size: 7 }, { url, kind: 'mp4', from: 'registry', score: 1, size: 1000 },
    ]);
    expect((await sent(req)).size).toBe(1000);
    expect(await sent({ ...req, direct: undefined })).not.toHaveProperty('size');
    seen.mockRestore();
  });

  it('lets a local page save local media, and tells the offscreen document so', async () => {
    const { clip } = await save({ page: 'http://localhost:5173/demo.html', req: { ...REQ, url: 'http://127.0.0.1:8000/v.mp4' } });
    expect(clip).toMatchObject({ type: 'clip', allowLocal: true });
    const remote = await save();
    expect(remote.clip).not.toHaveProperty('allowLocal');
  });

  it('refuses a file on this computer, whatever page asks', async () => {
    const req = { ...REQ, url: 'file:///C:/videos/a.mp4' };
    for (const page of ['https://site.test/watch', 'http://localhost:5173/demo.html', req.url]) {
      const { posted, clip } = await save({ page, req });
      expect(clip).toBeUndefined();
      expect(posted).toEqual([{ type: 'error', code: 'unsupported', message: expect.any(String) }]);
    }
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
  });

});

describe('engine errors', () => {
  it('relays the engine fixed messages unchanged', async () => {
    for (const [code, message] of [
      ['blocked', ENGINE_MSG.localAddress],
      ['too-large', ENGINE_MSG.wholeFileTooLarge],
    ] as const) {
      const { posted, id } = await save();
      fromOffscreen({ type: 'error', id, code, message });
      await flush();
      expect(posted).toEqual([{ type: 'error', code, message }]);
    }
  });
});

describe('cancel while the file is being saved', () => {
  it('cancels the download, so a cancelled clip is not saved', async () => {
    const { id, send, posted } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    send({ type: 'cancel' });
    await flush();
    expect(chrome.downloads.cancel).toHaveBeenCalledWith(1);
    endDownload(1, 'interrupted'); // what Chrome reports after downloads.cancel
    await flush();
    expect(posted).toEqual([]);
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
    expect(browser.doc).toBe(false);
  });

  it('cancels the download once it has an id when Cancel came first', async () => {
    let created!: () => void;
    chrome.downloads.download.mockImplementationOnce(async ({ filename }: { filename: string }) => {
      await new Promise<void>((ok) => (created = ok));
      const id = browser.nextId++;
      browser.downloads.set(id, { state: 'in_progress', filename });
      return id;
    });
    const { id, send } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    send({ type: 'cancel' });
    await flush();
    expect(chrome.downloads.cancel).not.toHaveBeenCalled();
    created();
    await flush();
    expect(chrome.downloads.cancel).toHaveBeenCalledWith(1);
  });

  it('a port that only closed (tab closed) lets the started save finish', async () => {
    const { id, port } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    port.onDisconnect.fire();
    await flush();
    expect(chrome.downloads.cancel).not.toHaveBeenCalled();
    endDownload(1, 'complete');
    await flush();
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
  });
});

describe('a save from a private window', () => {
  const start = async (incognito: boolean) => {
    const job = await save({ incognito });
    fromOffscreen({ type: 'done', id: job.id, blobUrl: blobUrl(1), info: {} });
    await flush();
    return job;
  };

  it('leaves Chrome\'s list of downloads when it is done, and only then', async () => {
    const { posted, clip } = await start(true);
    expect((clip as { quiet?: boolean }).quiet).toBe(undefined);
    expect(chrome.downloads.erase).not.toHaveBeenCalled();
    endDownload(1, 'complete', 'a (1).mp4');
    await flush();
    expect(chrome.downloads.erase).toHaveBeenCalledExactlyOnceWith({ id: 1 });
    expect(posted).toEqual([{ type: 'done', filename: 'a (1).mp4', info: {} }]);
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
  });

  it('leaves it when it was stopped, too', async () => {
    const { send } = await start(true);
    send({ type: 'cancel' });
    endDownload(1, 'interrupted');
    await flush();
    expect(chrome.downloads.erase).toHaveBeenCalledExactlyOnceWith({ id: 1 });
  });

  it('leaves it when the worker was started anew meanwhile', async () => {
    await start(true);
    await bootWorker();
    endDownload(1, 'complete');
    await flush();
    expect(chrome.downloads.erase).toHaveBeenCalledExactlyOnceWith({ id: 1 });
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
    expect(browser.doc).toBe(false);
  });

  it('is the only kind that does', async () => {
    expect((await start(false)).clip).not.toHaveProperty('quiet');
    await bootWorker();
    endDownload(1, 'complete');
    await flush();
    await save().then(({ id }) => fromOffscreen({ type: 'done', id, blobUrl: blobUrl(2), info: {} }));
    await flush();
    endDownload(2, 'complete');
    await flush();
    expect(chrome.downloads.erase).not.toHaveBeenCalled();
  });
});

describe('heartbeat while the download is in flight', () => {
  afterEach(() => vi.useRealTimers());

  it('calls an extension API and posts progress 1 every 20 s until the download ends', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { posted, id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    const searches = chrome.downloads.search.mock.calls.length;
    vi.advanceTimersByTime(ext.HEARTBEAT_MS - 1);
    expect(posted).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(posted).toEqual([{ type: 'progress', fraction: 1 }]);
    expect(chrome.downloads.search.mock.calls.length).toBe(searches + 1);
    vi.advanceTimersByTime(ext.HEARTBEAT_MS);
    expect(posted).toHaveLength(2);

    endDownload(1, 'complete');
    await flush();
    expect(posted.at(-1)).toMatchObject({ type: 'done' });
    const after = posted.length;
    vi.advanceTimersByTime(ext.HEARTBEAT_MS * 3);
    expect(posted).toHaveLength(after);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles a download that ended before its id was known when the first lookup failed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    chrome.downloads.download.mockImplementationOnce(async ({ filename }: { filename: string }) => {
      const id = browser.nextId++;
      browser.downloads.set(id, { state: 'complete', filename: 'D:\\dl\\' + filename });
      chrome.downloads.onChanged.fire({ id, state: { current: 'complete' } }); // before download() resolves
      chrome.downloads.search.mockRejectedValueOnce(new Error('search failed')); // the lookup right after it
      return id;
    });
    const { posted, id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    expect(posted).toEqual([]);
    vi.advanceTimersByTime(ext.HEARTBEAT_MS);
    await flush();
    expect(posted).toEqual([{ type: 'progress', fraction: 1 }, { type: 'done', filename: 'a.mp4', info: {} }]);
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('loss of optional access', () => {
  afterEach(() => vi.useRealTimers());

  async function revoke() {
    chrome.permissions.contains.mockResolvedValue(false);
    Reflect.deleteProperty(chrome, 'downloads');
    await Promise.all(chrome.permissions.onRemoved.fire());
    await flush();
  }

  it('ignores a stale grant that resolves after revocation', async () => {
    let grant!: (ok: boolean) => void;
    chrome.permissions.contains.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve; }));
    const { posted } = await save();
    chrome.permissions.contains.mockResolvedValue(false);
    await Promise.all(chrome.permissions.onRemoved.fire());
    grant(true);
    await flush();
    expect(posted).toEqual([{ type: 'error', code: 'unknown', message: 'noticeSaveUnconfirmed' }]);
    expect(chrome.offscreen.createDocument).not.toHaveBeenCalled();
    expect(chrome.runtime.sendMessage.mock.calls.some(([m]) => m.type === 'clip')).toBe(false);
  });

  it('aborts assembly and drops an in-flight download without claiming a result', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const a = await save();
    const b = await save();
    fromOffscreen({ type: 'done', id: b.id, blobUrl: blobUrl(2), info: {} });
    await flush();
    await revoke();
    expect(browser.log).toContain('cancel:' + a.id);
    expect(browser.log).toContain('revoke:' + blobUrl(2));
    for (const job of [a, b]) expect(job.posted).toEqual([{ type: 'error', code: 'unknown', message: 'noticeSaveUnconfirmed' }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(browser.session['pc.extclip.pending']).toEqual({});
    expect(browser.doc).toBe(false);
  });

  it('cleans the session and offscreen document even if the worker restarted', async () => {
    const { id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(2), info: {} });
    await flush();
    await bootWorker();
    await revoke();
    expect(browser.session['pc.extclip.pending']).toEqual({});
    expect(browser.doc).toBe(false);
  });

  it('does not restore a revoked job when Chrome returns its id late', async () => {
    let created!: (id: number) => void;
    chrome.downloads.download.mockImplementationOnce(() => new Promise((resolve) => { created = resolve; }));
    const { id, posted } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(2), info: {} });
    await flush();
    await revoke();
    created(7);
    await flush();
    expect(posted).toHaveLength(1);
    expect(browser.session['pc.extclip.pending']).toEqual({});
    expect(browser.doc).toBe(false);
  });

  it('retires repeated search failures instead of posting progress indefinitely', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    chrome.downloads.search.mockRejectedValue(new Error('access lost'));
    const { id, posted } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(2), info: {} });
    await flush();
    vi.advanceTimersByTime(ext.HEARTBEAT_MS);
    await flush();
    expect(posted.at(-1)).toMatchObject({ code: 'unknown' });
    expect(vi.getTimerCount()).toBe(0);
    expect(browser.doc).toBe(false);
  });
});

describe('saved means saved', () => {
  it('reports done only when the download completes, with the name Chrome gave it', async () => {
    const { posted, id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: { container: 'MP4' } });
    await flush();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([]);
    endDownload(1, 'complete', 'a (1).mp4');
    await flush();
    expect(posted).toEqual([{ type: 'done', filename: 'a (1).mp4', info: { container: 'MP4' } }]);
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
    expect(browser.doc).toBe(false);
  });

  it.each(['event', 'lookup'])('explains disk exhaustion reported by %s and releases the clip', async (source) => {
    if (source === 'lookup') {
      chrome.downloads.search.mockResolvedValueOnce([
        { id: 1, state: 'interrupted', filename: 'a.mp4', error: 'FILE_NO_SPACE' } as chrome.downloads.DownloadItem,
      ]);
    }
    const { posted, id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    if (source === 'event') {
      chrome.downloads.onChanged.fire({ id: 1, state: { current: 'interrupted' }, error: { current: 'FILE_NO_SPACE' } });
      await flush();
    }
    expect(posted).toEqual([{ type: 'error', code: 'unknown', message: 'noticeNoSpace' }]);
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
    expect(browser.doc).toBe(false);
  });

  it('reports an error when the download is interrupted', async () => {
    const { posted, id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    endDownload(1, 'interrupted');
    await flush();
    expect(posted).toEqual([{ type: 'error', code: 'unknown', message: 'noticeSaveInterrupted' }]);
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
  });

  it('a download that ended before its id was known is still reported', async () => {
    chrome.downloads.download.mockImplementationOnce(async ({ filename }: { filename: string }) => {
      const id = browser.nextId++;
      browser.downloads.set(id, { state: 'complete', filename: 'D:\\dl\\' + filename });
      chrome.downloads.onChanged.fire({ id, state: { current: 'complete' } }); // before download() resolves
      return id;
    });
    const { posted, id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    expect(posted).toEqual([{ type: 'done', filename: 'a.mp4', info: {} }]);
  });
});

describe('offscreen document lifetime', () => {
  it('two saves at once: closing after the first never strands the second', async () => {
    const a = await save();
    fromOffscreen({ type: 'done', id: a.id, blobUrl: blobUrl(1), info: {} });
    await flush();
    browser.held = []; // hasDocument() now waits until released
    endDownload(1, 'complete'); // A is done: the worker checks whether it may close the document
    await flush();
    const posted: any[] = [];
    const onMessage = event();
    chrome.runtime.onConnect.fire({
      name: 'pc/ext-clip',
      sender: { id: EXT_ID, tab: { id: 6 }, url: 'https://other.test/' },
      postMessage: (m: unknown) => posted.push(m),
      disconnect: vi.fn(),
      onMessage,
      onDisconnect: event(),
    });
    onMessage.fire({ type: 'start', filename: 'b.mp4', req: REQ }); // B starts during that check
    await flush();
    while (browser.held.length) {
      const waiting = browser.held;
      browser.held = [];
      waiting.forEach((release) => release());
      await flush();
    }
    browser.held = null;
    await flush();
    const clips = browser.log.filter((e) => e.startsWith('clip:'));
    expect(clips).toEqual(['clip:doc', 'clip:doc']);
    expect(browser.doc).toBe(true); // B is still running in it
    expect(posted).toEqual([]);
  });

  it('a result for a job the worker no longer knows is revoked and the idle document closed', async () => {
    browser.doc = true;
    fromOffscreen({ type: 'progress', id: 'gone', fraction: 0.5 });
    await flush();
    expect(browser.log).toContain('cancel:gone');
    fromOffscreen({ type: 'done', id: 'gone', blobUrl: blobUrl(7), info: {} });
    await flush();
    expect(browser.log).toContain(`revoke:${blobUrl(7)}`);
    expect(browser.doc).toBe(false);
    expect(chrome.downloads.download).not.toHaveBeenCalled();
  });

  it('a result for a cancelled job is revoked too', async () => {
    const { id, send, posted } = await save();
    send({ type: 'cancel' });
    await flush();
    expect(posted).toEqual([{ type: 'error', code: 'cancelled', message: 'noticeCancelled' }]);
    expect(browser.log).toContain(`cancel:${id}`);
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(3), info: {} }); // it was already on its way
    await flush();
    expect(browser.log).toContain(`revoke:${blobUrl(3)}`);
    expect(chrome.downloads.download).not.toHaveBeenCalled();
    expect(browser.doc).toBe(false);
  });

  it('a clip the document never got ends the job with an error instead of leaving Save running', async () => {
    chrome.runtime.sendMessage.mockImplementationOnce(async () => {
      browser.doc = false; // the document went away after ensureOffscreen, before the clip reached it
      throw new Error('Could not establish connection. Receiving end does not exist.');
    });
    const { posted } = await save();
    expect(posted).toEqual([{ type: 'error', code: 'unknown', message: 'noticeUnknown' }]);
    // A send that failed while the document is still there leaves the job to the document's answer.
    chrome.runtime.sendMessage.mockImplementationOnce(async () => {
      throw new Error('The message port closed before a response was received.');
    });
    const second = await save();
    expect(second.posted).toEqual([]);
    expect(browser.doc).toBe(true);
  });

  it('keeps the document open when the download mirror cannot be read, and closes it on a later cleanup', async () => {
    const { id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();

    await bootWorker(); // restarted: this worker knows the download only from the mirror
    chrome.storage.session.get.mockRejectedValueOnce(new Error('storage unavailable'));
    fromOffscreen({ type: 'error', id: 'other', code: 'cancelled', message: '' });
    await flush();
    expect(browser.doc).toBe(true); // not known to be idle: a download may still read the blob

    endDownload(1, 'complete');
    await flush();
    expect(browser.doc).toBe(false);
  });

  it('after a worker restart mid-download, the end of the download frees the blob and the document', async () => {
    expect(chrome.downloads.onChanged.listeners.size).toBe(1); // registered at top level, before any job
    const { id } = await save();
    fromOffscreen({ type: 'done', id, blobUrl: blobUrl(1), info: {} });
    await flush();
    expect(browser.doc).toBe(true);

    await bootWorker(); // the worker was stopped; its memory is gone, the browser state is not
    fromOffscreen({ type: 'error', id: 'other', code: 'cancelled', message: '' });
    await flush();
    expect(browser.doc).toBe(true); // a download still reads the blob: keep the document

    endDownload(1, 'complete');
    await flush();
    expect(browser.log).toContain(`revoke:${blobUrl(1)}`);
    expect(browser.doc).toBe(false);
  });
});
