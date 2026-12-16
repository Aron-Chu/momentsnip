/**
 * Helpers for the "Work on all sites" specs (tests/e2e/power, dist/e2e-power):
 * asking the worker about its registry and registrations, watching what the
 * extension's scripts do inside a frame through the Chrome DevTools Protocol,
 * stopping the service worker, and a throttling media proxy.
 */
import { expect, type BrowserContext, type CDPSession, type Frame, type Page, type Worker } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { SourceCandidate } from '../../../src/shared/contracts';

// --- asking the worker ------------------------------------------------------------

/** The id of `page`'s tab, from the focused window's active tab (works without host access to the page). */
export async function activeTabIdOf(worker: Worker, page: Page): Promise<number> {
  await page.bringToFront();
  return worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id === undefined) throw new Error('no active tab');
    return tab.id;
  });
}

export function tabIdOf(worker: Worker, url: string): Promise<number> {
  return worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
    if (tab?.id === undefined) throw new Error(`no tab for ${url}`);
    return tab.id;
  }, url);
}

/** The worker's own registry answer for a tab+frame (the e2e hook `__pc.registryGet`, src/background/sw.ts). */
export function registryOf(worker: Worker, tabId: number, frameId = 0): Promise<SourceCandidate[]> {
  return worker.evaluate(
    ({ tabId, frameId }) => {
      const pc = (globalThis as unknown as { __pc?: { registryGet(t: number, f: number): Promise<SourceCandidate[]> } }).__pc;
      if (!pc) throw new Error('globalThis.__pc is missing: is this an e2e build?');
      return pc.registryGet(tabId, frameId);
    },
    { tabId, frameId },
  );
}

/** One tab in the registry mirror: [tabId, [[frameId, entries], ...]], least recently active frame first. */
export type MirrorTab = [number, [number, { url: string }[]][]];

/** The registry's chrome.storage.session mirror (what a restarted worker reloads), least recently active tab first. */
export function registryMirror(worker: Worker): Promise<MirrorTab[]> {
  return worker.evaluate(async () => ((await chrome.storage.session.get('pc.registry'))['pc.registry'] ?? []) as never);
}

/** The tab ids the mirror holds. */
export async function mirrorTabIds(worker: Worker): Promise<number[]> {
  return (await registryMirror(worker)).map(([tabId]) => tabId);
}

export function registeredScripts(worker: Worker): Promise<{ id: string; js: string[]; allFrames: boolean; matches: string[] }[]> {
  return worker.evaluate(async () =>
    (await chrome.scripting.getRegisteredContentScripts()).map((s) => ({
      id: s.id,
      js: s.js ?? [],
      allFrames: s.allFrames ?? false,
      matches: s.matches ?? [],
    })),
  );
}

/**
 * Waits until a freshly installed e2e-power worker has set up "Work on all sites": boot.js registered
 * (syncPower on install) and its webRequest listener attached. Until the worker's first run has handed
 * the listener to Chrome, requests are not reported to it; on a fresh test profile a page opened at once
 * can beat that. (Afterwards Chrome keeps the listener and wakes the worker for it.)
 */
export async function powerReady(worker: Worker): Promise<void> {
  await expect.poll(async () => (await registeredScripts(worker)).map((s) => s.id)).toEqual(['pc-boot']);
  await expect.poll(() => requestListenerAttached(worker)).toBe(true);
}

/** Whether the worker's webRequest listener (power.ts) is attached. */
export function requestListenerAttached(worker: Worker): Promise<boolean> {
  return worker.evaluate(() => chrome.webRequest?.onHeadersReceived.hasListeners() ?? false);
}

export interface ExtDownload {
  id: number;
  filename: string;
  state: string;
  bytesReceived: number;
  byExtensionId: string | undefined;
  url: string;
}

/** Every download in the profile, as chrome.downloads reports it. */
export function downloadsOf(worker: Worker): Promise<ExtDownload[]> {
  return worker.evaluate(async () =>
    (await chrome.downloads.search({})).map((d) => ({
      id: d.id,
      filename: d.filename,
      state: d.state,
      bytesReceived: d.bytesReceived,
      byExtensionId: d.byExtensionId,
      url: d.url,
    })),
  );
}

/**
 * Records the ToOffscreen messages the worker sends from now on (its own
 * chrome.runtime.sendMessage, wrapped in place). Read them with `sentToOffscreen`.
 */
export function recordOffscreenMessages(worker: Worker): Promise<void> {
  return worker.evaluate(() => {
    const g = globalThis as unknown as { __pcSent?: unknown[] };
    if (g.__pcSent) return;
    const sent: unknown[] = (g.__pcSent = []);
    const orig = chrome.runtime.sendMessage.bind(chrome.runtime) as (...a: unknown[]) => Promise<unknown>;
    (chrome.runtime as unknown as { sendMessage: unknown }).sendMessage = (...a: unknown[]) => {
      const m = a[0] as { target?: string } | undefined;
      if (m?.target === 'offscreen') sent.push(JSON.parse(JSON.stringify(m)));
      return orig(...a);
    };
  });
}

export function sentToOffscreen(worker: Worker): Promise<{ type: string; id?: string; url?: string }[]> {
  return worker.evaluate(() => ((globalThis as unknown as { __pcSent?: never[] }).__pcSent ?? []) as never);
}

export function hasOffscreen(worker: Worker): Promise<boolean> {
  return worker.evaluate(() => chrome.offscreen.hasDocument());
}

// --- service worker lifecycle ------------------------------------------------------

/**
 * Stops the extension's service worker the way chrome://serviceworker-internals "Stop" does
 * (CDP ServiceWorker.stopWorker) and waits until DevTools reports it stopped.
 *
 * Playwright keeps the same `Worker` handle for the extension's worker: after the next event
 * wakes it, `worker.evaluate` runs in the new instance (globals set before the stop are gone).
 */
export async function stopExtensionWorker(page: Page, extensionId: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const prefix = `chrome-extension://${extensionId}/`;
  type Version = { versionId: string; scriptURL: string; runningStatus: string };
  let versionId: string | undefined;
  const waitFor = (status: string): Promise<void> =>
    new Promise((resolve) => {
      const on = (e: { versions: Version[] }): void => {
        const v = e.versions.find((x) => x.scriptURL.startsWith(prefix) && x.runningStatus === status);
        if (!v) return;
        versionId = v.versionId;
        cdp.off('ServiceWorker.workerVersionUpdated', on);
        resolve();
      };
      cdp.on('ServiceWorker.workerVersionUpdated', on);
    });
  const running = waitFor('running');
  await cdp.send('ServiceWorker.enable');
  await running;
  const stopped = waitFor('stopped');
  await cdp.send('ServiceWorker.stopWorker', { versionId: versionId! });
  await stopped;
  await cdp.send('ServiceWorker.disable').catch(() => undefined);
  await cdp.detach().catch(() => undefined);
}

// --- what the extension's scripts do inside a frame (CDP) ------------------------------

export interface TimerCall {
  /** 'setTimeout' | 'setInterval' | 'requestAnimationFrame' */
  kind: string;
  url: string;
}

export interface FrameListener {
  on: 'document' | 'window';
  type: string;
  useCapture: boolean;
  passive: boolean;
  /** Script that added the listener ('' when DevTools does not say). */
  url: string;
  /** 'main' for the page's own world, otherwise the isolated world's origin (e.g. chrome-extension://…). */
  world: string;
}

interface WorldContext {
  id: number;
  origin: string;
  name: string;
  auxData?: { isDefault?: boolean; type?: string; frameId?: string };
}

const TIMER_EVENTS = ['setTimeout', 'setInterval', 'requestAnimationFrame'];

/**
 * Attaches the DevTools debugger to one frame (a Page, or an out-of-process Frame)
 * and records:
 * - every script parsed there, including content scripts in isolated worlds;
 * - every setTimeout / setInterval / requestAnimationFrame call, with the URL of the
 *   script that made it (instrumentation breakpoints pause on the call; the probe
 *   records the top frame and resumes at once);
 * and lists event listeners on `document` and `window` with the script that added them.
 */
export class FrameProbe {
  readonly scripts = new Map<string, string>();
  readonly timers: TimerCall[] = [];
  private readonly contexts = new Map<number, WorldContext>();

  private constructor(private readonly cdp: CDPSession) {}

  static async attach(context: BrowserContext, target: Page | Frame): Promise<FrameProbe> {
    const cdp = await context.newCDPSession(target);
    const probe = new FrameProbe(cdp);
    cdp.on('Debugger.scriptParsed', (e: { scriptId: string; url: string }) => probe.scripts.set(e.scriptId, e.url));
    type Paused = { data?: { eventName?: string }; callFrames: { url: string; location: { scriptId: string } }[] };
    cdp.on('Debugger.paused', (e: Paused) => {
      const name = e.data?.eventName ?? '';
      const kind = TIMER_EVENTS.find((k) => name === `instrumentation:${k}` || name === k);
      const top = e.callFrames[0];
      // callFrames[].url is often empty; the script id always resolves.
      if (kind) probe.timers.push({ kind, url: (top && (probe.scripts.get(top.location.scriptId) || top.url)) ?? '' });
      void cdp.send('Debugger.resume').catch(() => undefined);
    });
    cdp.on('Runtime.executionContextCreated', (e: { context: WorldContext }) => probe.contexts.set(e.context.id, e.context));
    cdp.on('Runtime.executionContextDestroyed', (e: { executionContextId: number }) => probe.contexts.delete(e.executionContextId));
    cdp.on('Runtime.executionContextsCleared', () => probe.contexts.clear());
    await cdp.send('Runtime.enable');
    await cdp.send('Debugger.enable');
    for (const eventName of TIMER_EVENTS) await cdp.send('EventBreakpoints.setInstrumentationBreakpoint', { eventName });
    return probe;
  }

  /** Scripts whose URL starts with `prefix` (e.g. the extension's origin). */
  scriptUrls(prefix: string): string[] {
    return [...new Set([...this.scripts.values()].filter((u) => u.startsWith(prefix)))];
  }

  timersFrom(prefix: string): TimerCall[] {
    return this.timers.filter((t) => t.url.startsWith(prefix));
  }

  /**
   * Listeners on `document` and `window`, per world. DevTools lists a node's listeners only for the world
   * the node object was taken from, so this asks the page's main world and every isolated world whose
   * origin starts with `worldPrefix` (pass the extension origin).
   */
  async listeners(worldPrefix: string): Promise<FrameListener[]> {
    const out: FrameListener[] = [];
    const origin = worldPrefix.replace(/\/$/, '');
    const worlds = [...this.contexts.values()].filter((c) => c.auxData?.isDefault || c.origin.startsWith(origin));
    for (const ctx of worlds) {
      for (const on of ['document', 'window'] as const) {
        const { result } = (await this.cdp.send('Runtime.evaluate', { expression: on, contextId: ctx.id })) as {
          result: { objectId?: string };
        };
        if (!result.objectId) continue;
        const { listeners } = (await this.cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })) as {
          listeners: { type: string; useCapture: boolean; passive: boolean; scriptId: string }[];
        };
        for (const l of listeners) {
          out.push({
            on,
            type: l.type,
            useCapture: l.useCapture,
            passive: l.passive,
            url: this.scripts.get(l.scriptId) ?? '',
            world: ctx.auxData?.isDefault ? 'main' : ctx.origin,
          });
        }
        await this.cdp.send('Runtime.releaseObject', { objectId: result.objectId }).catch(() => undefined);
      }
    }
    return out;
  }

  /** The isolated worlds in this frame whose origin starts with `prefix`. */
  worlds(prefix: string): string[] {
    const origin = prefix.replace(/\/$/, '');
    return [...this.contexts.values()].filter((c) => !c.auxData?.isDefault && c.origin.startsWith(origin)).map((c) => c.name);
  }

  async detach(): Promise<void> {
    await this.cdp.send('Debugger.disable').catch(() => undefined);
    await this.cdp.detach().catch(() => undefined);
  }
}

// --- a throttling media proxy ----------------------------------------------------------

export interface ProxiedRequest {
  path: string;
  range: string | null;
  /** The Origin header ('' when none). */
  origin: string;
  /** Sec-Fetch-Site: 'none' for Momentsnip's offscreen engine (an extension context with host access). */
  site: string;
  /** Sec-Fetch-Dest: 'video' for the page's player, 'empty' for fetch(). */
  dest: string;
  status: number;
  bytes: number;
  state: 'open' | 'done' | 'aborted';
}

export interface ThrottledProxy {
  url: string;
  requests: ProxiedRequest[];
  close(): Promise<void>;
}

/**
 * Forwards to `target` unchanged (headers included, so no CORS headers are added), but
 * sends the response bodies of extension-context fetches (Sec-Fetch-Site: none) at about
 * `bytesPerSecond`, so a save through the offscreen document is still running when the
 * user presses Cancel. The page's own requests pass at full speed. `bytesPerSecond` 0: no throttle,
 * only the log (which, unlike the fixture server's, tells the player from Momentsnip's fetches).
 */
export async function startThrottledProxy(target: string, bytesPerSecond: number): Promise<ThrottledProxy> {
  const base = new URL(target);
  const requests: ProxiedRequest[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const entry: ProxiedRequest = {
      path: new URL(req.url ?? '/', base).pathname,
      range: (req.headers.range as string | undefined) ?? null,
      origin: String(req.headers.origin ?? ''),
      site: String(req.headers['sec-fetch-site'] ?? ''),
      dest: String(req.headers['sec-fetch-dest'] ?? ''),
      status: 0,
      bytes: 0,
      state: 'open',
    };
    requests.push(entry);
    const slow = bytesPerSecond > 0 && entry.site === 'none';
    const up = http.request(
      { host: base.hostname, port: base.port, method: req.method, path: req.url, headers: { ...req.headers, host: base.host } },
      (upRes) => {
        entry.status = upRes.statusCode ?? 0;
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        if (!slow) {
          upRes.on('data', (c: Buffer) => (entry.bytes += c.length));
          upRes.on('end', () => (entry.state = entry.state === 'open' ? 'done' : entry.state));
          upRes.pipe(res);
          return;
        }
        // 20 slices a second; pause the upstream while a slice waits.
        const slice = Math.max(1024, Math.round(bytesPerSecond / 20));
        let queue = Buffer.alloc(0);
        let ended = false;
        let timer: NodeJS.Timeout | null = null;
        const pump = (): void => {
          timer = null;
          if (entry.state === 'aborted') return;
          if (queue.length) {
            const part = queue.subarray(0, slice);
            queue = queue.subarray(part.length);
            entry.bytes += part.length;
            res.write(part);
          }
          if (queue.length < slice * 4) upRes.resume();
          if (queue.length || !ended) timer = setTimeout(pump, 50);
          else {
            entry.state = 'done';
            res.end();
          }
        };
        upRes.on('data', (c: Buffer) => {
          queue = Buffer.concat([queue, c]);
          if (queue.length >= slice * 4) upRes.pause();
          timer ??= setTimeout(pump, 50);
        });
        upRes.on('end', () => {
          ended = true;
          timer ??= setTimeout(pump, 50);
        });
        res.on('close', () => {
          if (timer) clearTimeout(timer);
        });
      },
    );
    up.on('error', () => res.destroy());
    res.on('close', () => {
      if (entry.state !== 'done') entry.state = 'aborted';
      up.destroy();
    });
    req.pipe(up);
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok());
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise((ok) => {
        for (const s of sockets) s.destroy();
        server.close(() => ok());
      }),
  };
}

// --- the real toolbar popup ------------------------------------------------------------

export interface ActionPopup {
  /** Evaluates `expression` (awaiting a promise) in the popup and returns the value. */
  evaluate<T = unknown>(expression: string): Promise<T>;
  close(): Promise<void>;
}

/**
 * Opens the extension's real toolbar popup (chrome.action.openPopup from the worker) and attaches to it
 * through the browser's DevTools session. Unlike popup.html opened in a tab, messages it sends carry no
 * `sender.tab`, which is what the worker requires of popup-only messages. Playwright does not list this
 * page, so it is driven with Runtime.evaluate.
 */
export async function openActionPopup(context: BrowserContext, worker: Worker, extensionId: string): Promise<ActionPopup> {
  const browser = context.browser();
  if (!browser) throw new Error('no browser for this context');
  const url = `chrome-extension://${extensionId}/popup/popup.html`;
  const cdp = await browser.newBrowserCDPSession();
  type Info = { targetId: string; type: string; url: string };
  // popup.html may also be open in a tab; only a new target is the popup.
  const before = new Set(((await cdp.send('Target.getTargets')) as { targetInfos: Info[] }).targetInfos.map((t) => t.targetId));
  const found = new Promise<Info>((resolve) => {
    const on = (e: { targetInfo: Info }): void => {
      if (e.targetInfo.type === 'page' && e.targetInfo.url === url && !before.has(e.targetInfo.targetId)) resolve(e.targetInfo);
    };
    cdp.on('Target.targetCreated', on);
    cdp.on('Target.targetInfoChanged', on);
  });
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  const opened = await worker.evaluate(() => chrome.action.openPopup().then(() => '', (e: Error) => e.message));
  if (opened) throw new Error(`openPopup: ${opened}`);
  const target = await found;
  const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false })) as { sessionId: string };
  let nextId = 1;
  const waiting = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
  cdp.on('Target.receivedMessageFromTarget', (e: { sessionId: string; message: string }) => {
    if (e.sessionId !== sessionId) return;
    const m = JSON.parse(e.message) as { id?: number; result?: unknown; error?: { message: string } };
    if (m.id !== undefined) waiting.get(m.id)?.(m);
  });
  const call = (method: string, params: object): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, (m) => {
        waiting.delete(id);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      });
      void cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
    });
  return {
    async evaluate<T>(expression: string): Promise<T> {
      // Serialized in the page: returnByValue does not carry the value of some extension API promises.
      const wrapped = `(async () => JSON.stringify({ v: await (${expression}) }))()`;
      const r = (await call('Runtime.evaluate', { expression: wrapped, awaitPromise: true, returnByValue: true })) as {
        result: { value?: unknown };
        exceptionDetails?: { text: string; exception?: { description?: string } };
      };
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return (JSON.parse(r.result.value as string) as { v?: T }).v as T;
    },
    async close() {
      await cdp.send('Target.closeTarget', { targetId: target.targetId }).catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    },
  };
}
