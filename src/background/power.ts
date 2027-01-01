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
  runAt: 'document_start',
  // Kept across browser restarts: Chrome's default for persistAcrossSessions.
  excludeMatches: BLOCKED_HOSTS.map((h) => `*://*.${h}/*`),
} satisfies chrome.scripting.RegisteredContentScript;
const MIRROR_KEY = 'pc.registry';
/** Document loads, to forget what a frame (or the whole tab) had. */
const FRAME_FILTER: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] };
// Script fetches (xhr, fetch): only URLs that can be an HLS playlist or a whole MP4 or WebM file (the kinds
// the engine copies) supply headers. Chrome matches the
// path and query. An extension-less playlist loaded by a script player (hls.js on a blob: source)
// is therefore not detected, and that video cannot be copied.
// 'm3u' matches .m3u8 too.
const MEDIA_EXT = ['m3u', 'mp4', 'm4v', 'mov', 'webm'];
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

// Cache a single settings read per worker. Identity guards the whole request,
// including delayed script checks and session restore across an Options change.
type View = { quiet?: boolean; hover?: boolean; skip?: string[] };
function policy(v: View = {}) {
  if (!v || v.quiet || v.hover === false) return;
  const { skip = [] } = v;
  if (Array.isArray(skip) && skip.every(s => typeof s === 'string' && /^[a-z0-9.-]+$/.test(s)))
    return BLOCKED_HOSTS.concat(skip);
}

let snapshot: Promise<readonly string[] | undefined> | undefined;
const discovery = () => snapshot ??= chrome.storage.local.get('barView')
  .then(({ barView }) => policy(barView)).catch(() => undefined)
  .then((hosts) => {
    // Quiet or an unreadable preference after a worker restart must not
    // leave old addresses available for a future session restore.
    if (!hosts) void mutate((r) => r.clearAll());
    return hosts;
  });

chrome.storage.local.onChanged.addListener(({ barView }) => {
  if (!barView) return;
  const next = policy(barView.newValue);
  // Exclusions are domain names, never commas. Layout changes keep the cache.
  if (String(next) === String(policy(barView.oldValue))) return;
  snapshot = Promise.resolve(next);
  // The mirror deliberately stores no page URLs. Forget all frames rather
  // than keeping page history to remove the ones from a newly excluded site.
  void mutate((r) => r.clearAll());
});

export async function registryGet(tabId: number, frameId: number, documentId?: string): Promise<SourceCandidate[]> {
  const current = discovery();
  await restore();
  if (!await current || current !== snapshot) return [];
  return registry.get(tabId, frameId, documentId);
}

export function registryClearTab(tabId: number): Promise<boolean> {
  return mutate((r) => r.clearTab(tabId));
}

// --- webRequest (required; events only for hosts granted with "Work on all sites") ---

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
// A callback queued before permission revocation must not write into a later grant.
let grantRevision = 0;

/** Invalidate delayed callbacks synchronously when Chrome revokes the grant. */
export function invalidateDiscovery(): void {
  detachRequestListener();
  grantRevision++;
  fromBlocked.clear();
}

// Target the document, never a frame ID that a navigation can reuse. No cached
// ancestry survives navigation or a worker restart.
export async function eligible(tabId: number, frameId: number, documentId?: string, script = '', after = 0, blocked = BLOCKED_HOSTS): Promise<boolean> {
  if (!frameId && !script) return true;
  if (!documentId) return false;
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      // Resource Timing names the initial request, not its redirect destination.
      // Check only this candidate. On a busy computer Chrome stamps the headers after the load has ended: allow 500 ms.
      args: [script, after],
      func: (url: string, time: number) =>
        !url || (performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[])
          .some((e) => performance.timeOrigin + e.responseEnd + 500 >= time)
          ? [origin, ...location.ancestorOrigins] : [],
    });
    const chain = frames[0]?.result ?? [];
    return chain.length > (frameId ? 1 : 0) && chain.every((o) => isHttpUrl(o) && !isBlockedUrl(o, blocked));
  } catch {
    return false;
  }
}

function onHeaders(d: chrome.webRequest.WebResponseHeadersDetails): void {
  const { tabId, frameId, url, documentId, requestId, initiator } = d as typeof d & { documentId?: string };
  if (tabId < 0 || fromBlocked.size >= 4096) return;
  const grant = grantRevision;
  const current = discovery();
  const same = () => grant === grantRevision && current === snapshot;
  void current.then((blocked) => {
    if (!blocked || !same()) return;
    const status = Math.floor(d.statusCode / 100);
    // Nothing of a blocked host goes in, before anything is written (R8): not its media, not what a blocked
    // page or player asks another host for, not where a blocked address redirects.
    if (fromBlocked.delete(requestId) || isBlockedUrl(url, blocked) || isBlockedUrl(initiator, blocked)) {
      if (status === 3) fromBlocked.add(requestId);
      return;
    }
    if (status !== 2) return;
    const header = (name: string) => d.responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
    // Chrome may resume a redirected video directly at its destination under a
    // different request ID. Only the initial range can discover a new source.
    const script = d.type === 'media' ? '' : url;
    const range = header('content-range') ?? '';
    if (!script && d.statusCode === 206 && !/^bytes 0-/i.test(range)) return;
    const input = {
      tabId, frameId, url, documentId, contentType: header('content-type'),
      // What the player opened. A copy this page may not make itself is held against it (ext-clip.ts).
      size: script ? undefined : +(range ? range.split('/')[1]! : header('content-length')!) || undefined,
    };
    // Headers precede the resource entry, which waits for the last byte. Look again on a slow line or a busy computer.
    const look = async (wait: number) => {
      if (!same()) return;
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!same() || !tab.url ||
            isBlockedUrl(tab.url, blocked) || isBlockedUrl(tab.pendingUrl, blocked) || !await isAllSites()) return;
        if (await eligible(tabId, frameId, documentId, script, d.timeStamp, blocked)) {
          await mutate((r) => same() && r.record(input));
        } else if (script && wait < 2000) later(wait * 4);
      } catch { /* Gone or permission revoked. */ }
    };
    const later = (ms: number) => setTimeout(look, ms, ms);
    // Restore before deciding whether a page probe is needed. Refreshes and
    // segment requests already covered by a playlist only touch recency.
    void mutate((r) => same() && r.record(input, () => script ? later(180) : void look(0)));
  });
}

/** Same handling as onHeaders; a separate function so it can be its own listener. */
function onElement(d: chrome.webRequest.WebResponseHeadersDetails): void {
  void onHeaders(d);
}

/** Chrome rejects listeners without host access asynchronously. Registering
 * early can leave hasListener() true without receiving any events. */
export async function resumeRequests(): Promise<boolean> {
  const revision = grantRevision;
  const on = await isAllSites() && revision === grantRevision;
  if (on) attachRequestListener();
  return on;
}

/** Called only after confirming the host grant. */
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
    on = await resumeRequests();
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
  if (!on) {
    invalidateDiscovery();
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
