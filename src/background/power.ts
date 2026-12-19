/**
 * "Work on all sites": the optional <all_urls> grant. When present, the boot
 * script is registered for every frame except the blocked hosts' and the worker
 * watches media requests into the registry, never a blocked host's; when revoked,
 * both are torn down, open pages drop their Clip button and the registry is wiped.
 */
import { POWER, BLOCKED_HOSTS, isHttpUrl, isBlockedUrl, type SourceCandidate } from '../shared/contracts';
import { MediaRegistry } from './registry';

const BOOT_ID = 'pc-boot';
/**
 * boot.js as registered. Chrome never runs it on a blocked host (R8): "*.host" matches the bare domain and
 * every subdomain. boot.js checks its own host too, and the worker answers a frame of a blocked tab "off".
 */
const BOOT = {
  id: BOOT_ID,
  js: ['content/boot.js'],
  matches: ['<all_urls>'],
  allFrames: true,
  runAt: 'document_idle',
  persistAcrossSessions: true,
  excludeMatches: BLOCKED_HOSTS.map((h) => `*://*.${h}/*`),
} satisfies chrome.scripting.RegisteredContentScript;
const MIRROR_KEY = 'pc.registry';
/** Document loads, to forget what a frame (or the whole tab) had. */
const FRAME_FILTER: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] };
// Script fetches (xhr, fetch): only URLs that can be an HLS playlist or a progressive MP4 (the kinds
// the engine copies) supply headers. Chrome matches the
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
    return await chrome.permissions.contains(POWER);
  } catch {
    return false;
  }
}

// --- registry + chrome.storage.session mirror ------------------------------

let registry = new MediaRegistry();
// A toolbar wake needs no media history. Share the first read across all registry users.
let restoring: Promise<void> | undefined;
const restore = () => restoring ??= chrome.storage.session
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
  await restore();
  const changed = fn(registry);
  if (changed) persist();
  return changed;
}

export async function registryGet(tabId: number, frameId: number, documentId?: string): Promise<SourceCandidate[]> {
  await restore();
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
  if (d.type === 'main_frame' && !d.frameId) void registryClearTab(d.tabId);
  else void mutate((r) => r.clearFrame(d.tabId, d.frameId));
}

/** Requests redirected away from a blocked address: where they land is not recorded either. */
const fromBlocked = new Set<string>();

// Target the document, never a frame ID that a navigation can reuse. No cached
// ancestry survives navigation or a worker restart.
export async function eligible(tabId: number, frameId: number, documentId?: string, script = '', after = 0): Promise<boolean> {
  if (!frameId && !script) return true;
  if (!documentId) return false;
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      // Resource Timing names the initial request, not its redirect destination.
      // Check only this candidate. Allow 10 ms for clock skew between the two APIs.
      args: [script, after],
      func: (url: string, time: number) =>
        !url || (performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[])
          .some((e) => performance.timeOrigin + e.responseEnd + 10 >= time)
          ? [origin, ...location.ancestorOrigins] : [],
    });
    const chain = frames[0]?.result ?? [];
    return chain.length > (frameId ? 1 : 0) && chain.every((o) => isHttpUrl(o) && !isBlockedUrl(o));
  } catch {
    return false;
  }
}

function onHeaders(d: chrome.webRequest.WebResponseHeadersDetails): void {
  if (d.tabId < 0 || fromBlocked.size >= 4096) return;
  // Nothing of a blocked host goes in, before anything is written (R8): not its media, not what a blocked
  // page or player asks another host for, not where a blocked address redirects.
  if (fromBlocked.delete(d.requestId) || isBlockedUrl(d.url) || isBlockedUrl(d.initiator)) {
    if (d.statusCode >= 300 && d.statusCode < 400) fromBlocked.add(d.requestId);
    return;
  }
  if (d.statusCode < 200 || d.statusCode >= 300) return;
  const header = (name: string) => d.responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
  // Chrome may resume a redirected video directly at its destination under a
  // different request ID. Only the initial range can discover a new source.
  const { tabId, frameId, url, documentId } = d as typeof d & { documentId?: string };
  const script = d.type === 'media' ? '' : url;
  if (!script && d.statusCode === 206 && !/^bytes 0-/i.test(header('content-range') ?? '')) return;
  // Headers precede the resource entry. Check once, after a short grace period.
  if (script) setTimeout(record, 180);
  else void record();

  async function record(): Promise<void> {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (isBlockedUrl(tab.url) || isBlockedUrl(tab.pendingUrl)) return;
      if (await eligible(tabId, frameId, documentId, script, d.timeStamp) && await isAllSites()) {
        await mutate((r) => r.record({ tabId, frameId, url, documentId, contentType: header('content-type') }));
      }
    } catch { /* Gone or permission revoked. */ }
  }
}

/** Same handling as onHeaders; a separate function so it can be its own listener. */
function onElement(d: chrome.webRequest.WebResponseHeadersDetails): void {
  void onHeaders(d);
}

/** Safe to call at top level and repeatedly; a no-op while the permission is absent. */
export function attachRequestListener(): void {
  const ev = chrome.webRequest?.onHeadersReceived;
  if (!ev || ev.hasListener(onFrame)) return;
  try {
    ev.addListener(onFrame, FRAME_FILTER);
    const extras = ['responseHeaders'];
    ev.addListener(onHeaders, MEDIA_FILTER, extras);
    ev.addListener(onElement, ELEMENT_FILTER, extras);
  } catch {
    // Registration is all or nothing. Never collect without the navigation guard.
    detachRequestListener();
  }
}

function detachRequestListener(): void {
  try {
    for (const listener of [onFrame, onHeaders, onElement]) chrome.webRequest.onHeadersReceived.removeListener(listener);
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
  let on = false;
  let hadBoot = false;
  // The settings tab can close before its follow-up message. On a scripting
  // failure reconcile once from fresh state, never replay a stale grant.
  for (let attempt = 0; attempt < 2; attempt++) {
    on = await isAllSites();
    try {
      const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [BOOT_ID] });
      if (on) {
        // A persisted registration may need an update after an upgrade.
        await (existing.length ? chrome.scripting.updateContentScripts([BOOT]) : chrome.scripting.registerContentScripts([BOOT]));
      } else if (existing.length) {
        hadBoot = true;
        await chrome.scripting.unregisterContentScripts({ ids: [BOOT_ID] });
      }
      break;
    } catch {
      // A persistent failure must not prevent listener and registry cleanup.
    }
  }
  if (on) {
    attachRequestListener();
  } else {
    detachRequestListener();
    fromBlocked.clear();
    // Even failed unregistration leaves pages with a live copy of boot.js.
    if (hadBoot) {
      for (const { id } of await chrome.tabs.query({}).catch(() => [])) {
        if (id !== undefined) chrome.tabs.sendMessage(id, { type: 'pc/off' }).catch(() => undefined);
      }
    }
    await mutate((r) => r.clearAll());
  }
  return on;
}
