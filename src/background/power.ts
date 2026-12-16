/**
 * "Work on all sites": the optional <all_urls> grant. When present, the boot
 * script is registered for every frame and the worker watches media requests
 * into the registry; when revoked, both are torn down and the registry wiped.
 */
import type { SourceCandidate } from '../shared/contracts';
import { MediaRegistry } from './registry';

const BOOT_ID = 'pc-boot';
const ALL_SITES: chrome.permissions.Permissions = { origins: ['<all_urls>'] };
const MIRROR_KEY = 'pc.registry';
/** Document loads, to forget what a frame (or the whole tab) had. */
const FRAME_FILTER: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] };
// Script fetches (xhr, fetch): only URLs that can be an HLS playlist or a progressive MP4 (the kinds
// the engine copies) wake the worker; every other fetch on every site stays out. Chrome matches the
// path and query. An extension-less playlist loaded by a script player (hls.js on a blob: source)
// is therefore not detected, and that video is recorded instead of copied.
const MEDIA_EXT = ['m3u8', 'm3u', 'mp4', 'm4v', 'mov'];
const MEDIA_FILTER: chrome.webRequest.RequestFilter = {
  urls: MEDIA_EXT.flatMap((e) => [`*://*/*.${e}*`, `*://*/*.${e.toUpperCase()}*`]),
  types: ['xmlhttprequest', 'other'],
};
/**
 * Requests a <video> or <audio> element makes itself (a progressive file or a native playlist):
 * few events, so any URL, classified by its Content-Type. An extension-less MP4 is still found here.
 */
const ELEMENT_FILTER: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'], types: ['media'] };

export async function isAllSites(): Promise<boolean> {
  try {
    return await chrome.permissions.contains(ALL_SITES);
  } catch {
    return false;
  }
}

// --- registry + chrome.storage.session mirror ------------------------------

let registry = new MediaRegistry();
// A restarted worker reloads what it saw; every access waits for this.
const restored: Promise<void> = chrome.storage.session
  .get(MIRROR_KEY)
  .then((r) => {
    registry = MediaRegistry.from(r[MIRROR_KEY]);
  })
  .catch(() => undefined);

let writing = false;
let dirty = false;

/** Coalesces bursts of changes into as few writes as the storage round-trips allow (no timers). */
function persist(): void {
  dirty = true;
  if (!writing) void flush();
}

async function flush(): Promise<void> {
  writing = true;
  while (dirty) {
    dirty = false;
    try {
      await chrome.storage.session.set({ [MIRROR_KEY]: registry.toJSON() });
    } catch {
      // Session storage full or unavailable: the in-memory copy still works. Drop the stored
      // copy too, so a restarted worker starts empty instead of restoring a stale one.
      await chrome.storage.session.remove(MIRROR_KEY).catch(() => undefined);
    }
  }
  writing = false;
}

async function mutate(fn: (r: MediaRegistry) => boolean): Promise<boolean> {
  await restored;
  const changed = fn(registry);
  if (changed) persist();
  return changed;
}

export async function registryGet(tabId: number, frameId: number, documentId?: string): Promise<SourceCandidate[]> {
  await restored;
  return registry.get(tabId, frameId, documentId);
}

export function registryClearTab(tabId: number): Promise<boolean> {
  return mutate((r) => r.clearTab(tabId));
}

// --- webRequest (optional permission) --------------------------------------

function onFrame(d: chrome.webRequest.WebResponseHeadersDetails): void {
  if (d.tabId < 0) return;
  // A document load replaces what that frame (or, for the top frame, the whole tab) had. The old
  // document lives until the new one commits, so a response of it can still arrive after this:
  // its documentId keeps it from the new document (MediaRegistry.get).
  // A prerendered page loads as a main_frame under its own frame id and does not replace the page
  // in view, so only frame 0 clears the tab.
  if (d.type === 'main_frame' && d.frameId === 0) void mutate((r) => r.clearTab(d.tabId));
  else void mutate((r) => r.clearFrame(d.tabId, d.frameId));
}

function onHeaders(d: chrome.webRequest.WebResponseHeadersDetails): void {
  if (d.tabId < 0 || d.type === 'main_frame' || d.type === 'sub_frame') return;
  if (d.statusCode < 200 || d.statusCode >= 300) return;
  const ct = d.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value;
  const { tabId } = d;
  // Chrome sets documentId on a frame's requests; @types/chrome does not declare it here.
  const { documentId } = d as { documentId?: string };
  void mutate((r) =>
    r.record({ tabId, frameId: d.frameId, url: d.url, ...(ct ? { contentType: ct } : {}), ...(documentId ? { documentId } : {}) }),
  ).then(
    // A request still in flight as its tab closes can report its headers after tabs.onRemoved
    // cleared the tab: chrome.tabs.get then rejects, and what the response added is dropped.
    (added) => void (added && chrome.tabs.get(tabId).catch(() => registryClearTab(tabId))),
  );
}

/** Same handling as onHeaders; a separate function so it can be its own listener. */
function onElement(d: chrome.webRequest.WebResponseHeadersDetails): void {
  onHeaders(d);
}

/** Safe to call at top level and repeatedly; a no-op while the permission is absent. */
export function attachRequestListener(): void {
  const ev = chrome.webRequest?.onHeadersReceived;
  if (!ev) return;
  try {
    if (!ev.hasListener(onFrame)) ev.addListener(onFrame, FRAME_FILTER);
    if (!ev.hasListener(onHeaders)) ev.addListener(onHeaders, MEDIA_FILTER, ['responseHeaders']);
    if (!ev.hasListener(onElement)) ev.addListener(onElement, ELEMENT_FILTER, ['responseHeaders']);
  } catch {
    // Permission vanished between the check and the call.
  }
}

function detachRequestListener(): void {
  try {
    chrome.webRequest?.onHeadersReceived.removeListener(onFrame);
    chrome.webRequest?.onHeadersReceived.removeListener(onHeaders);
    chrome.webRequest?.onHeadersReceived.removeListener(onElement);
  } catch {
    // Already gone with the permission.
  }
}

// --- sync ------------------------------------------------------------------

let chain: Promise<boolean> = Promise.resolve(false);

/** Serialized so overlapping triggers (startup + permission events) never double-register. */
export function syncPower(): Promise<boolean> {
  chain = chain.then(doSync, doSync);
  return chain;
}

async function doSync(): Promise<boolean> {
  const on = await isAllSites();
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [BOOT_ID] });
    if (on) {
      if (existing.length === 0) {
        await chrome.scripting.registerContentScripts([
          {
            id: BOOT_ID,
            js: ['content/boot.js'],
            matches: ['<all_urls>'],
            allFrames: true,
            runAt: 'document_idle',
            persistAcrossSessions: true,
          },
        ]);
      }
    } else if (existing.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: [BOOT_ID] });
    }
  } catch {
    // Leave the listener state consistent with the grant even if scripting failed.
  }
  if (on) {
    attachRequestListener();
  } else {
    detachRequestListener();
    await mutate((r) => r.clearAll());
  }
  return on;
}
