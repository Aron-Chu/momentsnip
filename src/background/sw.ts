/**
 * Momentsnip service worker. Event-driven only: every listener is registered
 * synchronously at top level so a restarted worker receives the event that
 * woke it. No keep-alive, no timers.
 */
import {
  BUILD_TARGET,
  isHttpUrl,
  type ContentReplies,
  type ToContent,
  type ToWorker,
  type WorkerReplies,
} from '../shared/contracts';
import { t } from '../shared/i18n';
import { handoffEditorUrl, readSettings } from '../shared/settings';
import { registerExtClip } from './ext-clip';
import { attachRequestListener, isAllSites, registryClearTab, registryGet, syncPower } from './power';

const MENU_ID = 'pc-clip-video';
const COMMAND = 'clip-video';

type Incoming = ToWorker;
type Reply<K extends ToWorker['type']> = WorkerReplies[K];

// --- validation ------------------------------------------------------------------

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** Returns a well-formed message or null. Content scripts run in pages; nothing they send is trusted. */
export function parseMessage(msg: unknown): Incoming | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  switch (m.type) {
    case 'pc/inject-engine':
    case 'pc/registry-get':
    case 'pc/status':
    case 'pc/power-changed':
    case 'pc/open-handoff':
    case 'pc/picked':
      return { type: m.type };
    case 'pc/activate-tab':
      return isId(m.tabId) ? { type: 'pc/activate-tab', tabId: m.tabId } : null;
    case 'pc/activate-frame':
      return isHttpUrl(m.srcUrl) ? { type: m.type, srcUrl: m.srcUrl } : { type: m.type };
    default:
      return null;
  }
}

/** Popup-only messages must come from an extension page, never from a content script. */
const POPUP_ONLY: ReadonlySet<Incoming['type']> = new Set(['pc/activate-tab', 'pc/power-changed']);
/** These act on the sender's own frame and need one. */
const FRAME_ONLY: ReadonlySet<Incoming['type']> = new Set(['pc/inject-engine', 'pc/registry-get', 'pc/activate-frame', 'pc/picked']);

function isAllowedSender(type: Incoming['type'], sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  const fromPage = sender.tab !== undefined;
  if (POPUP_ONLY.has(type)) {
    return !fromPage && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  }
  if (FRAME_ONLY.has(type)) return fromPage && isId(sender.tab?.id) && isId(sender.frameId);
  return true;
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

type Counted = ContentReplies['pc/count'] | undefined;

function sendTo<R>(tabId: number, msg: ToContent, frameId: number): Promise<R | undefined> {
  return (chrome.tabs.sendMessage(tabId, msg, { frameId }) as Promise<R | undefined>).catch(() => undefined);
}

const count = (r: Counted, k: 'videos' | 'tooSmall'): number => (typeof r?.[k] === 'number' && r[k] > 0 ? r[k] : 0);

/** A picker that went away after it was injected or counted (its frame navigated) answers nothing. */
function answered<R>(replies: (R | undefined)[]): R[] {
  if (replies.every((r) => r === undefined)) throw new Error('No picker answered');
  return replies as R[];
}

/**
 * A frame-targeted activation (context menu, Clip pill) goes straight to its frame.
 * Otherwise every frame counts first and the worker decides, so one activation opens
 * at most one bar: a frame with a bar already open only focuses it, one eligible video
 * opens it, several show a pill each (numbered 1..N across the tab's frames).
 */
export async function activate(
  tabId: number,
  opts: { frameId?: number; srcUrl?: string } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { frameId } = opts;
    // allFrames injects wherever the extension may run: the tab's own frames with
    // activeTab, every frame with "Work on all sites". Frames it may not touch are skipped.
    const target: chrome.scripting.InjectionTarget =
      frameId !== undefined ? { tabId, frameIds: [frameId] } : { tabId, allFrames: true };
    const results = await chrome.scripting.executeScript({ target, files: ['content/picker.js'] });
    const frames = [...new Set((results ?? []).map((r) => r.frameId))];
    if (frames.length === 0) frames.push(frameId ?? 0);
    const activateMsg = (mode?: 'open' | 'pills', pills?: { first: number; total: number }): ToContent => {
      const m: ToContent = { type: 'pc/activate' };
      if (opts.srcUrl && isHttpUrl(opts.srcUrl)) m.srcUrl = opts.srcUrl;
      if (mode) m.mode = mode;
      if (pills) Object.assign(m, pills);
      return m;
    };

    let replies: Counted[];
    if (frameId !== undefined) {
      replies = answered(await Promise.all(frames.map((id) => sendTo<Counted>(tabId, activateMsg(), id))));
    } else {
      replies = await Promise.all(frames.map((id) => sendTo<Counted>(tabId, { type: 'pc/count' }, id)));
      const open = frames.findIndex((_, i) => replies[i]?.open === true);
      const holding = frames.filter((_, i) => count(replies[i], 'videos') > 0);
      const total = replies.reduce((n, r) => n + count(r, 'videos'), 0);
      if (open >= 0) {
        // A bar is already open: focus it, show no pills anywhere, so there is never a second bar.
        // 'open' (a bar there wins) also leaves the video of an earlier right-click there unused.
        answered([await sendTo(tabId, activateMsg('open'), frames[open]!)]);
      } else if (total === 1) {
        answered([await sendTo(tabId, activateMsg('open'), holding[0]!)]);
      } else if (total > 1) {
        let first = 1;
        const shown = await Promise.all(
          frames.map((id, i) => {
            const n = count(replies[i], 'videos');
            if (n === 0) return undefined;
            const pills = { first, total };
            first += n;
            return sendTo(tabId, activateMsg('pills', pills), id);
          }),
        );
        // Success when at least one frame shows its pills.
        answered(shown);
      }
    }
    if (replies.every((r) => count(r, 'videos') === 0 && r?.open !== true)) {
      const tooSmall = replies.reduce((n, r) => n + count(r, 'tooSmall'), 0);
      const notice: ToContent = { type: 'pc/notice', reason: 'no-video' };
      if (tooSmall > 0) notice.tooSmall = tooSmall;
      // A frame with nothing to show has let its picker go (check 10): inject it in the top frame again to say so.
      // A refused injection is not the end: a picker still listening there can show the notice.
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/picker.js'] }).catch(() => undefined);
      // Success only when a picker took the notice; otherwise nothing was shown.
      answered([await sendTo(tabId, notice, 0)]);
    }
    void clearFailure(tabId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: injectError(e, await blockedFile(tabId)) };
  }
}

// --- failure badge (shortcut and context menu have no popup to show the reason) ----

const FAILURE_BADGE = '!';
/** Tabs showing the failure badge, mirrored in chrome.storage.session so a restarted worker still clears them. */
const FLAGGED_KEY = 'pc.flagged';
let flagged = new Set<number>();
const flaggedRestored: Promise<void> = Promise.resolve()
  .then(() => chrome.storage.session.get(FLAGGED_KEY))
  .then((r) => {
    const ids = (r as Record<string, unknown>)[FLAGGED_KEY];
    if (Array.isArray(ids)) flagged = new Set([...ids.filter(isId), ...flagged]);
  })
  .catch(() => undefined);

async function setFlagged(tabId: number, on: boolean): Promise<void> {
  await flaggedRestored;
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
  void flaggedRestored.then(() => (flagged.has(tabId) ? clearFailure(tabId) : undefined));
}

async function showFailure(tabId: number, error: string): Promise<void> {
  await setFlagged(tabId, true);
  try {
    await Promise.all([
      chrome.action.setBadgeText({ tabId, text: FAILURE_BADGE }),
      chrome.action.setTitle({ tabId, title: error }),
    ]);
  } catch {
    // The tab closed meanwhile.
  }
}

async function clearFailure(tabId: number): Promise<void> {
  await setFlagged(tabId, false);
  try {
    await Promise.all([
      chrome.action.setBadgeText({ tabId, text: '' }),
      chrome.action.setTitle({ tabId, title: t('actionTitle') }),
    ]);
  } catch {
    // The tab closed meanwhile.
  }
}

/** Shortcut and context menu: like activate(), but a failure is shown on the toolbar button. */
async function activateShown(tabId: number, opts?: { frameId?: number; srcUrl?: string }): Promise<void> {
  const load = loads.get(tabId);
  const r = await activate(tabId, opts);
  // The tab began loading another page meanwhile: the failure belongs to the page before.
  if (r.ok || loads.get(tabId) !== load) return;
  // From here on a new load finds the tab flagged and clears the badge itself.
  await showFailure(tabId, r.error);
}

async function activeTabId(): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.id;
}

// --- messages ----------------------------------------------------------------------

async function handle(msg: Incoming, sender: chrome.runtime.MessageSender): Promise<Reply<ToWorker['type']>> {
  switch (msg.type) {
    case 'pc/activate-frame': {
      // Only boot.js (the hover pill) sends this, and it runs only with "Work on all sites". A page
      // loaded before the user turned that off still has it: without the grant its pill does nothing.
      if (!(await isAllSites())) return { ok: false, error: t('stopNeedsAllSites') } satisfies Reply<'pc/activate-frame'>;
      const opts: { frameId: number; srcUrl?: string } = { frameId: sender.frameId! };
      if (msg.srcUrl) opts.srcUrl = msg.srcUrl;
      return (await activate(sender.tab!.id!, opts)) satisfies Reply<'pc/activate-frame'>;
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
        candidates: (await isAllSites()) ? await registryGet(sender.tab!.id!, sender.frameId!, sender.documentId) : [],
      } satisfies Reply<'pc/registry-get'>;
    case 'pc/status':
      // The popup asks for status as it opens: it now shows the state, so the badge goes.
      if (sender.tab === undefined) {
        void activeTabId()
          .then((id) => (id === undefined ? undefined : clearFailure(id)))
          .catch(() => undefined);
      }
      return {
        allSites: await isAllSites(),
        settings: await readSettings(),
        target: BUILD_TARGET,
      } satisfies Reply<'pc/status'>;
    case 'pc/power-changed':
      return { allSites: await syncPower() } satisfies Reply<'pc/power-changed'>;
    case 'pc/open-handoff': {
      const url = handoffEditorUrl((await readSettings()).handoffUrl);
      if (!url) return { ok: false } satisfies Reply<'pc/open-handoff'>;
      try {
        const props: chrome.tabs.CreateProperties = { url };
        if (sender.tab?.id !== undefined) props.openerTabId = sender.tab.id;
        await chrome.tabs.create(props);
        return { ok: true } satisfies Reply<'pc/open-handoff'>;
      } catch {
        return { ok: false } satisfies Reply<'pc/open-handoff'>;
      }
    }
    case 'pc/activate-tab':
      return (await activate(msg.tabId)) satisfies Reply<'pc/activate-tab'>;
    case 'pc/picked': {
      // Every frame of the tab; the sender has already ended its own picking, so it ignores this.
      const cancel: ToContent = { type: 'pc/cancel-picking' };
      await (chrome.tabs.sendMessage(sender.tab!.id!, cancel) as Promise<unknown>).catch(() => undefined);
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

chrome.runtime.onStartup.addListener(() => void syncPower());
chrome.permissions.onAdded.addListener(() => void syncPower());
chrome.permissions.onRemoved.addListener(() => void syncPower());

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== COMMAND) return;
  void (async () => {
    const tabId = tab?.id ?? (await activeTabId());
    if (tabId !== undefined) await activateShown(tabId);
  })();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || tab?.id === undefined) return;
  const opts: { frameId?: number; srcUrl?: string } = {};
  if (isId(info.frameId)) opts.frameId = info.frameId;
  if (info.srcUrl) opts.srcUrl = info.srcUrl;
  void activateShown(tab.id, opts);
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
