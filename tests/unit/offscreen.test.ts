// The offscreen document takes orders only from the extension's own service worker.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENGINE_GLOBAL, ENGINE_MSG } from '../../src/shared/contracts';

// offscreen.html loads content/engine.js first, which installs the engine global. A fake stands in.
const clipSection = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ blob: new Blob(['x']), mime: 'video/mp4', info: {} }));

const EXT_ID = 'abcdefghijklmnop';
const BASE = `chrome-extension://${EXT_ID}/`;
const WORKER = { id: EXT_ID, url: BASE + 'sw.js' };
const REQ = { url: 'https://cdn.test/a.mp4', kind: 'mp4', start: 1, end: 2 };

let onWorkerMessage: (msg: unknown, sender: chrome.runtime.MessageSender, respond?: (reply: unknown) => void) => void;

beforeEach(async () => {
  clipSection.mockClear();
  (globalThis as any).location = { origin: BASE.slice(0, -1) };
  (globalThis as any).chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => BASE + p,
      onMessage: { addListener: vi.fn() },
      sendMessage: vi.fn(async () => undefined),
    },
  };
  (globalThis as any)[ENGINE_GLOBAL] = { clip: clipSection };
  vi.resetModules();
  ({ onWorkerMessage } = await import('../../src/offscreen/offscreen'));
});
afterEach(() => {
  delete (globalThis as any).chrome;
  delete (globalThis as any).location;
  delete (globalThis as any)[ENGINE_GLOBAL];
  vi.restoreAllMocks();
});

const clip = (extra: object = {}) => ({ target: 'offscreen', type: 'clip', id: 'j1', req: REQ, ...extra });

describe('offscreen messages', () => {
  it('ignores content scripts, other extension pages and other extensions', () => {
    onWorkerMessage(clip(), { id: EXT_ID, url: 'https://evil.test/', tab: { id: 3 } as chrome.tabs.Tab });
    onWorkerMessage(clip(), { id: EXT_ID, url: BASE + 'popup/popup.html' });
    onWorkerMessage(clip(), { id: 'someone-else', url: `chrome-extension://someone-else/sw.js` });
    onWorkerMessage(clip(), { id: EXT_ID });
    expect(clipSection).not.toHaveBeenCalled();
  });

  it('runs a clip from the worker, refusing local targets unless the page was local', () => {
    onWorkerMessage(clip(), WORKER);
    expect(clipSection).toHaveBeenLastCalledWith(REQ, expect.objectContaining({ refuseLocal: true, allowFullDownload: false }));
    onWorkerMessage(clip({ id: 'j2', allowLocal: true, allowFullDownload: true }), WORKER);
    expect(clipSection).toHaveBeenLastCalledWith(REQ, expect.objectContaining({ refuseLocal: false, allowFullDownload: true }));
  });

  it('prevents credential and redirect overrides on privileged media reads and probes', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
    onWorkerMessage(clip(), WORKER);
    const { fetchFn } = clipSection.mock.calls[0]![1] as { fetchFn: typeof fetch };
    for (const method of ['GET', 'HEAD']) {
      const signal = new AbortController().signal;
      const headers = { Range: 'bytes=0-99' };
      await fetchFn(REQ.url, { method, signal, headers, credentials: 'include', redirect: 'follow' });
      expect(request).toHaveBeenLastCalledWith(REQ.url, { method, signal, headers, credentials: 'omit', redirect: 'error' });
    }
  });

  it('passes the engine’s fixed error messages to the worker unchanged', async () => {
    // content/engine.js is another bundle with its own ClipError class: its errors match by name and code.
    const foreign = (code: string, message: string) => Object.assign(new Error(message), { name: 'ClipError', code });
    for (const err of [foreign('blocked', ENGINE_MSG.localAddress), foreign('too-large', ENGINE_MSG.wholeFileTooLarge)]) {
      clipSection.mockRejectedValueOnce(err);
      onWorkerMessage(clip(), WORKER);
      await vi.waitFor(() =>
        expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({
          source: 'offscreen',
          type: 'error',
          id: 'j1',
          code: err.code,
          message: err.message,
        }),
      );
    }
  });

  it('maps an abort to cancelled and any other throw to unknown', async () => {
    for (const [thrown, code] of [
      [Object.assign(new Error('aborted'), { name: 'AbortError' }), 'cancelled'],
      [new TypeError('boom'), 'unknown'],
    ] as const) {
      clipSection.mockRejectedValueOnce(thrown);
      onWorkerMessage(clip(), WORKER);
      await vi.waitFor(() =>
        expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', code, message: thrown.message })),
      );
    }
  });

  it('answers unknown, not a TypeError, when the engine script did not load', async () => {
    delete (globalThis as any)[ENGINE_GLOBAL];
    onWorkerMessage(clip(), WORKER);
    await vi.waitFor(() =>
      expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ source: 'offscreen', type: 'error', id: 'j1', code: 'unknown' }),
      ),
    );
  });

  it('revokes only its own blob URLs, and only for the worker', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const own = `blob:${BASE}1234`;
    onWorkerMessage({ target: 'offscreen', type: 'revoke', url: own }, { id: EXT_ID, url: 'https://x/', tab: { id: 1 } as chrome.tabs.Tab });
    onWorkerMessage({ target: 'offscreen', type: 'revoke', url: 'blob:https://evil.test/1' }, WORKER);
    expect(revoke).not.toHaveBeenCalled();
    onWorkerMessage({ target: 'offscreen', type: 'revoke', url: own }, WORKER);
    expect(revoke).toHaveBeenCalledWith(own);
  });
});
