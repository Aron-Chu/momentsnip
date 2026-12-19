/**
 * Momentsnip service worker. Event-driven only: every listener is registered
 * synchronously at top level so a restarted worker receives the event that
 * woke it. No keep-alive, no timers.
 */
import {
  BUILD_TARGET,
  DEFAULT_SETTINGS,
  isBlockedUrl,
  isHttpUrl,
  type ContentReplies,
  type ToContent,
  type ToWorker,
  type WorkerReplies,
} from '../shared/contracts';
import { t } from '../shared/i18n';
import { handoffEditorUrl, readSettings } from '../shared/settings';
import { registerExtClip } from './ext-clip';
import { validId as isId } from './registry';
import { attachRequestListener, eligible, isAllSites, registryClearTab, registryGet, syncPower } from './power';

const MENU_ID = 'pc-clip-video';
const COMMAND = 'clip-video';

type Incoming = ToWorker;
type Reply<K extends ToWorker['type']> = WorkerReplies[K];

// --- validation ------------------------------------------------------------------

/** Returns a well-formed message or null. Content scripts run in pages; nothing they send is trusted. */
export function parseMessage(msg: unknown): Incoming | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  switch (m.type) {
    case 'pc/inject-engine':
    case 'pc/registry-get':
    case 'pc/status':
    case 'pc/picked':
    case 'pc/power-changed':
      return { type: m.type };
    case 'pc/activate-frame':
      return isHttpUrl(m.srcUrl) ? { type: m.type, srcUrl: m.srcUrl } : { type: m.type };
    default:
      // Only a build with the editor hand-off knows this one.
      return __PC_HANDOFF__ && m.type === 'pc/open-handoff' ? { type: 'pc/open-handoff' } : null;
  }
}

function isAllowedSender(type: Incoming['type'], sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  // Status and the developer hand-off are shared across extension pages and frames.
  if (type === 'pc/status' || (__PC_HANDOFF__ && type === 'pc/open-handoff')) return true;
  if (type === 'pc/power-changed') {
    return sender.frameId === 0 && sender.url === chrome.runtime.getURL('popup/popup.html');
  }
  if (sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  // All remaining messages act on the sending frame.
  return isId(sender.tab?.id) && isId(sender.frameId);
}

// --- invoke ------------------------------------------------------------------------

function injectError(e: unknown, fileUrl = false): string {
  const s = String(e instanceof Error ? e.message : e);
  // Without "Allow access to file URLs" Chrome refuses local files; reloading never helps.
  if (fileUrl || /file:\/\//i.test(s)) return t('popupFileAccess');
  return /chrome:|chrome-extension:|edge:|about:|devtools:|gallery|webstore|cannot be scripted/i.test(s)
    ? t('popupRestricted')
    : t('popupActivateFailed');
}

/** True when the tab shows a file:// page and the user has not allowed file access. */
async function blockedFile(tabId: number): Promise<boolean> {
  try {
    const { url } = await chrome.tabs.get(tabId);
    return !!url?.startsWith('file:') && !(await chrome.extension.isAllowedFileSchemeAccess());
  } catch {
    return false;
  }
}

function sendTo<R>(tabId: number, msg: ToContent, frameId: number): Promise<R | undefined> {
  return (chrome.tabs.sendMessage(tabId, msg, { frameId }) as Promise<R | undefined>).catch(() => undefined);
}

/** A frame that navigated away no longer answers. Report failure if no one took the action. */
function answered(replies: unknown[]): void {
  if (!replies.some(Boolean)) throw new Error();
}

const dismiss = (tabId: number) =>
  chrome.tabs.sendMessage(tabId, { type: 'pc/cancel-picking' }).catch(() => undefined);

/**
 * An explicit target wins. Otherwise count all permitted frames immediately.
 * While the page is incomplete, offer any visible videos right now and wait
 * for a load reply before the next count, without delaying the first response.
 */
export async function activate(
  tabId: number,
  opts: { frameId?: number; srcUrl?: string } = {},
  pendingDocument?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { frameId, srcUrl } = opts;
    const target = frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
    const inject = (target: chrome.scripting.InjectionTarget, eager = false) =>
      chrome.scripting.executeScript({ target, files: ['content/picker.js'], ...(eager && { injectImmediately: true }) });
    const results = await inject(target, frameId === undefined);
    const doc = results[0]?.documentId;
    // Re-discover any iframe replaced during load. Never show the UI on a new tab document.
    if (pendingDocument && doc !== pendingDocument) {
      await dismiss(tabId);
      return { ok: true };
    }
    const frames = results.map((r) => r.frameId);
    if (!frames.length) frames.push(frameId ?? 0);
    const send = (id: number, msg: ToContent) => sendTo<ContentReplies['pc/count']>(tabId, msg, id);
    const action: ToContent = { type: 'pc/activate' };
    if (isHttpUrl(srcUrl)) action.srcUrl = srcUrl;
    // Only a lone top document can decide without comparing choices in other frames.
    const single = results.length === 1 && frames[0] === 0 && !srcUrl;
    const replies = await Promise.all(frames.map((id) =>
      send(id, frameId === undefined ? { type: 'pc/count', ...(single && { single }) } : action),
    ));
    const total = replies.reduce((n, r) => n + (r?.videos ?? 0), 0);
    const loading = replies.findIndex((r) => r?.loading);
    const open = replies.findIndex((r) => r?.open);
    if (frameId !== undefined || replies[0]?.handled) answered(replies);
    else if (open >= 0 || (total === 1 && loading < 0)) {
      if (open >= 0) await dismiss(tabId);
      const i = open >= 0 ? open : replies.findIndex((r) => r?.videos);
      answered([await send(frames[i]!, { ...action, mode: 'open' })]);
    } else if (total || loading >= 0) {
      let first = 1;
      answered(await Promise.all(frames.map((id, i) => {
        const r = replies[i];
        if (!r?.videos && !r?.loading) return;
        const out = send(id, { ...action, mode: 'pills', first, total });
        first += r.videos;
        return out;
      })));
      if (loading >= 0) {
        // Top frame comes first in executeScript results. Its load normally
        // covers all child frames. A lazy child may still need its own turn.
        void sendTo<ContentReplies['pc/settle']>(tabId, { type: 'pc/settle' }, frames[loading]!).then((r) => {
          if (r?.ok) void activate(tabId, {}, doc);
        });
      }
    }
    if (!total && loading < 0 && open < 0) {
      const small = replies.reduce((n, r) => n + (r?.tooSmall ?? 0), 0);
      const msg: ToContent = { type: 'pc/notice', reason: 'no-video' };
      if (small) msg.tooSmall = small;
      // Empty frames release their listener after counting. A surviving listener
      // can still take the notice if the second injection is refused.
      await inject({ tabId, frameIds: [0] }).catch(() => undefined);
      answered([await send(0, msg)]);
    }
    void badge(tabId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: injectError(e, await blockedFile(tabId)) };
  }
}

// --- failure badge (toolbar, shortcut and context menu) ----

/** Tabs showing the failure badge, mirrored in chrome.storage.session so a restarted worker still clears them. */
const FLAGGED_KEY = 'pc.flagged';
let flagged = new Set<number>();
// A cold toolbar wake can inject first. Restore once, when a badge or tab event needs it.
let restoring: Promise<void> | undefined;
const restoreFlags = () => restoring ??= chrome.storage.session.get(FLAGGED_KEY)
  .then((r) => {
    const ids = (r as Record<string, unknown>)[FLAGGED_KEY];
    if (Array.isArray(ids)) flagged = new Set(ids.filter(isId));
  })
  .catch(() => undefined);

async function setFlagged(tabId: number, on: boolean): Promise<void> {
  await restoreFlags();
  if (flagged.has(tabId) === on) return;
  if (on) flagged.add(tabId);
  else flagged.delete(tabId);
  try {
    await chrome.storage.session.set({ [FLAGGED_KEY]: [...flagged] });
  } catch {
    // Session storage unavailable: the in-memory set still works for this worker.
  }
}

/** Page loads per tab seen by this worker: a failure found on one page is not shown on the next. */
const loads = new Map<number, number>();

/** Registered at top level, so a restarted worker still clears the badge on the next page load. */
function onTabUpdated(tabId: number, info: chrome.tabs.TabChangeInfo): void {
  if (info.status !== 'loading') return;
  loads.set(tabId, (loads.get(tabId) ?? 0) + 1);
  void restoreFlags().then(() => (flagged.has(tabId) ? badge(tabId) : undefined));
}

async function badge(tabId: number, error?: string): Promise<void> {
  await setFlagged(tabId, !!error);
  try {
    await Promise.all([
      chrome.action.setBadgeText({ tabId, text: error ? '!' : '' }),
      chrome.action.setTitle({ tabId, title: error ?? t('actionTitle') }),
    ]);
  } catch {
    // The tab closed meanwhile.
  }
}

/** Toolbar, shortcut and context menu: like activate(), but a failure is shown on the toolbar button. */
async function activateShown(tabId: number, opts?: { frameId?: number; srcUrl?: string }): Promise<void> {
  const load = loads.get(tabId);
  const r = await activate(tabId, opts);
  // The tab began loading another page meanwhile: the failure belongs to the page before.
  if (r.ok || loads.get(tabId) !== load) return;
  // From here on a new load finds the tab flagged and clears the badge itself.
  await badge(tabId, r.error);
}

// --- messages ----------------------------------------------------------------------

/** Opens the saved editor address in a new tab. Only builds with the hand-off have it. */
async function openHandoff(sender: chrome.runtime.MessageSender): Promise<Reply<'pc/open-handoff'>> {
  const url = handoffEditorUrl((await readSettings()).handoffUrl);
  if (!url) return { ok: false };
  try {
    const props: chrome.tabs.CreateProperties = { url };
    if (sender.tab?.id !== undefined) props.openerTabId = sender.tab.id;
    await chrome.tabs.create(props);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/**
 * "Work on all sites" as it applies to the sender: never in a frame of a blocked host, nor in any frame of a
 * tab showing one, an allowed player embedded there included (R8). The settings page is a top-level extension document.
 */
async function allSitesFor(sender: chrome.runtime.MessageSender): Promise<boolean> {
  return !isBlockedUrl(sender.url) && !isBlockedUrl(sender.tab?.url) && await isAllSites() &&
    (!sender.tab || eligible(sender.tab.id!, sender.frameId!, sender.documentId));
}

async function handle(msg: Incoming, sender: chrome.runtime.MessageSender): Promise<Reply<ToWorker['type']>> {
  switch (msg.type) {
    case 'pc/activate-frame': {
      // Only boot.js (the hover pill) sends this, and it runs only with "Work on all sites". A page
      // loaded before the user turned that off still has it: without the grant its pill does nothing.
      if (!(await allSitesFor(sender))) return { ok: false, error: t('stopNeedsAllSites') } satisfies Reply<'pc/activate-frame'>;
      return activate(sender.tab!.id!, { frameId: sender.frameId!, srcUrl: msg.srcUrl });
    }
    case 'pc/inject-engine': {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: sender.tab!.id!, frameIds: [sender.frameId!] },
          files: ['content/engine.js'],
        });
        return { ok: true } satisfies Reply<'pc/inject-engine'>;
      } catch (e) {
        return { ok: false, error: injectError(e) } satisfies Reply<'pc/inject-engine'>;
      }
    }
    case 'pc/registry-get':
      // Only what the asking document itself requested (and entries with no document id). Nothing
      // without the grant, also in the moment after it is removed and before the registry is cleared.
      return {
        candidates: (await allSitesFor(sender)) ? await registryGet(sender.tab!.id!, sender.frameId!, sender.documentId) : [],
      } satisfies Reply<'pc/registry-get'>;
    case 'pc/status':
      return {
        // boot.js stops listening on "false".
        allSites: await allSitesFor(sender),
        // The hand-off address is the only setting: a build without the hand-off neither reads nor stores it.
        settings: __PC_HANDOFF__ ? await readSettings() : { ...DEFAULT_SETTINGS },
        target: BUILD_TARGET,
      } satisfies Reply<'pc/status'>;
    case 'pc/power-changed':
      return { allSites: await syncPower() } satisfies Reply<'pc/power-changed'>;
    case 'pc/open-handoff':
      return __PC_HANDOFF__ ? openHandoff(sender) : ({ ok: false } satisfies Reply<'pc/open-handoff'>);
    case 'pc/picked': {
      // Every frame of the tab; the sender has already ended its own picking, so it ignores this.
      await dismiss(sender.tab!.id!);
      return { ok: true } satisfies Reply<'pc/picked'>;
    }
  }
}

export function onMessage(
  raw: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (r: unknown) => void,
): boolean {
  const msg = parseMessage(raw);
  if (!msg || !isAllowedSender(msg.type, sender)) return false;
  handle(msg, sender).then(sendResponse, () => sendResponse(undefined));
  return true;
}

// --- top-level listeners -------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    // On the page and in frames too: a player's layer over the picture hides the video from Chrome's menu.
    chrome.contextMenus.create({ id: MENU_ID, title: t('menuClip'), contexts: ['video', 'page', 'frame'] }, () => {
      void chrome.runtime.lastError;
    });
  });
  void syncPower();
});

const refreshPower = () => void syncPower();
chrome.runtime.onStartup.addListener(refreshPower);
chrome.permissions.onAdded.addListener(refreshPower);
chrome.permissions.onRemoved.addListener(refreshPower);

chrome.action.onClicked.addListener((tab) => {
  if (tab.id !== undefined) void activateShown(tab.id);
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== COMMAND) return;
  const tabId = tab?.id ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
  if (tabId !== undefined) await activateShown(tabId);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || tab?.id === undefined) return;
  void activateShown(tab.id, { frameId: isId(info.frameId) ? info.frameId : undefined, srcUrl: info.srcUrl });
});

chrome.runtime.onMessage.addListener(onMessage);
chrome.tabs.onRemoved.addListener((tabId) => {
  loads.delete(tabId);
  void registryClearTab(tabId);
  void setFlagged(tabId, false);
});
chrome.tabs.onUpdated.addListener(onTabUpdated);
registerExtClip();
// The worker may restart while "Work on all sites" is on: the webRequest
// listener must be back before the first event is dispatched.
attachRequestListener();

// Test-only hook for Playwright (tests/e2e/helpers/extension.ts, tests/e2e/power). Uses the define directly,
// not contracts' IS_E2E, so store builds fold it away; scripts/validate-package.mjs checks that.
declare const __PC_E2E__: boolean | undefined;
if (typeof __PC_E2E__ !== 'undefined' && __PC_E2E__) (globalThis as Record<string, unknown>).__pc = { activate, registryGet };
