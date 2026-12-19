// Offscreen document host for the fast-copy engine (extension-context copy, "Work on all sites").
// The worker relays ToOffscreen messages here and saves the resulting blob: URL with chrome.downloads.
// The engine itself is content/engine.js, loaded by offscreen.html before this script.
import {
  ClipError,
  ENGINE_GLOBAL,
  toClipError,
  type EngineRequest,
  type FromOffscreen,
  type MomentsnipEngine,
  type ToOffscreen,
} from '../shared/contracts';

const jobs = new Map<string, AbortController>();
/** Only the extension's own service worker may drive this document (content scripts reach it too). */
const WORKER_URL = chrome.runtime.getURL('sw.js');
const OWN_BLOB_PREFIX = 'blob:' + location.origin + '/';

const send = (msg: FromOffscreen): void => {
  chrome.runtime.sendMessage(msg).catch(() => {}); // the worker may be restarting; nothing to do
};

// A final URL check is too late, and manual redirects hide Location from the browser script.
const offscreenFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, credentials: 'omit', redirect: 'error' });

async function run(id: string, req: EngineRequest, allowFullDownload: boolean, allowLocal: boolean): Promise<void> {
  jobs.get(id)?.abort();
  const ctrl = new AbortController();
  jobs.set(id, ctrl);
  try {
    const engine = (globalThis as unknown as Record<string, MomentsnipEngine | undefined>)[ENGINE_GLOBAL];
    if (!engine) throw new ClipError('unknown', 'the engine did not load');
    const result = await engine.clip(req, {
      signal: ctrl.signal,
      fetchFn: offscreenFetch,
      allowFullDownload,
      // This context reads what the page could not; local addresses only when the page itself is local.
      refuseLocal: !allowLocal,
      onProgress: (fraction) => send({ source: 'offscreen', type: 'progress', id, fraction }),
    });
    send({ source: 'offscreen', type: 'done', id, blobUrl: URL.createObjectURL(result.blob), info: result.info });
  } catch (e) {
    const err = toClipError(e);
    send({ source: 'offscreen', type: 'error', id, code: err.code, message: err.message });
  } finally {
    if (jobs.get(id) === ctrl) jobs.delete(id);
  }
}

export function onWorkerMessage(msg: unknown, sender: chrome.runtime.MessageSender): void {
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== WORKER_URL) return;
  const m = msg as ToOffscreen | null;
  if (!m || typeof m !== 'object' || m.target !== 'offscreen') return;
  if (m.type === 'clip') void run(m.id, m.req, m.allowFullDownload === true, m.allowLocal === true);
  else if (m.type === 'cancel') jobs.get(m.id)?.abort();
  else if (m.type === 'revoke' && typeof m.url === 'string' && m.url.startsWith(OWN_BLOB_PREFIX)) URL.revokeObjectURL(m.url);
}

chrome.runtime.onMessage.addListener(onWorkerMessage);
