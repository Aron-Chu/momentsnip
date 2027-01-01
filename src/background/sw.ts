/**
 * Register wake listeners synchronously so a restarted service worker can
 * handle the event that woke it. No polling or keep-alive. With all-sites
 * access, power.ts briefly defers checks for script-loaded media so the
 * document has time to publish its resource timing entry.
 */
import {
  BUILD_TARGET,
  DEFAULT_SETTINGS,
  isBlockedUrl,
  isHttpUrl,
  type ToWorker,
  type WorkerReplies,
} from '../shared/contracts';
import { t } from '../shared/i18n';
import { handoffEditorUrl, readSettings } from '../shared/settings';
import { registerExtClip } from './ext-clip';
import { activate, badge, dismiss, injectError } from './activate';
export { activate };
import { validId as isId } from './registry';
import { eligible, invalidateDiscovery, isAllSites, registryClearTab, registryGet, resumeRequests, syncPower } from './power';

const MENU_ID = 'pc-clip-video';
const COMMAND = 'clip-video';

type Incoming = ToWorker;
type Reply<K extends ToWorker['type']> = WorkerReplies[K];

/** How the addresses start that a document makes for its own files. Chrome says "null" in those of a file on this computer. */
const blobHome = (sender: chrome.runtime.MessageSender): string =>
  `blob:${sender.origin?.replace('file://', 'null')}/`;

// --- validation ------------------------------------------------------------------

/** Returns a well-formed message or null. Content scripts run in pages; nothing they send is trusted. */
export function parseMessage(msg: unknown): Incoming | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  switch (m.type) {
    case 'pc/inject-engine':
    case 'pc/registry-get':
    case 'pc/open-settings':
    case 'pc/open-player':
    case 'pc/status':
    case 'pc/picked':
    case 'pc/power-changed':
      return { type: m.type };
    case 'pc/landed':
      // Chrome checks the address itself, and only says whether it has such a download.
      return m as Incoming;
    case 'pc/queue':
      return { type: m.type, n: isId(m.n) ? m.n : 0 };
    case 'pc/activate-frame':
      return { type: m.type, srcUrl: isHttpUrl(m.srcUrl) ? m.srcUrl : undefined };
    default:
      // Only a build with the editor hand-off knows this one.
      return __PC_HANDOFF__ && m.type === 'pc/open-handoff' ? { type: 'pc/open-handoff' } : null;
  }
}

function isAllowedSender(type: Incoming['type'], sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  // Status and the developer hand-off are shared across extension pages and frames.
  if (type === 'pc/status' || (__PC_HANDOFF__ && type === 'pc/open-handoff')) return true;
  const own = chrome.runtime.getURL('');
  if (type === 'pc/power-changed') return sender.frameId === 0 && sender.url === own + 'popup/popup.html';
  if (sender.url?.includes(own)) return false;
  // All remaining messages act on the sending frame.
  return isId(sender.tab?.id) && isId(sender.frameId);
}

// --- badge: a failure (toolbar, shortcut and context menu), or how many saves the tab still has ----

/**
 * Toolbar, shortcut and context menu: like activate(), but a failure is shown on the toolbar button,
 * unless the tab began loading another page meanwhile.
 */
async function activateShown(
  tabId: number,
  opts?: { frameId?: number; srcUrl?: string; allFrames?: boolean },
): Promise<void> {
  let left = false;
  const onLoad = (id: number, { status }: chrome.tabs.TabChangeInfo): void => {
    left ||= id === tabId && status === 'loading';
  };
  chrome.tabs.onUpdated.addListener(onLoad);
  const { error }: { ok: boolean; error?: string } = await activate(tabId, opts);
  chrome.tabs.onUpdated.removeListener(onLoad);
  if (error && !left) await badge(tabId, error, '!');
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
  const tabId = sender.tab?.id!;
  if (__PC_HANDOFF__ && msg.type === 'pc/open-handoff') return openHandoff(sender);
  switch (msg.type) {
    case 'pc/activate-frame': {
      // Only boot.js (the hover pill) sends this, and it runs only with "Work on all sites". A page
      // loaded before the user turned that off still has it: without the grant its pill does nothing.
      if (!(await allSitesFor(sender))) return { ok: false, error: t('stopNeedsAllSites') } satisfies Reply<'pc/activate-frame'>;
      return activate(tabId, { frameId: sender.frameId!, srcUrl: msg.srcUrl });
    }
    case 'pc/inject-engine': {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [sender.frameId!] },
          files: ['content/engine.js'],
        });
        break;
      } catch (e) {
        return { ok: false, error: injectError(e) } satisfies Reply<'pc/inject-engine'>;
      }
    }
    case 'pc/registry-get':
      // Only what the asking document itself requested (and entries with no document id). Nothing
      // without the grant, also in the moment after it is removed and before the registry is cleared.
      return {
        candidates: (await allSitesFor(sender)) ? await registryGet(tabId, sender.frameId!, sender.documentId) : [],
      } satisfies Reply<'pc/registry-get'>;
    case 'pc/status':
      return {
        // boot.js stops listening on "false".
        allSites: await allSitesFor(sender),
        // The hand-off address is the only setting: a build without the hand-off neither reads nor stores it.
        settings: __PC_HANDOFF__ ? await readSettings() : DEFAULT_SETTINGS,
        target: BUILD_TARGET,
      } satisfies Reply<'pc/status'>;
    case 'pc/power-changed':
      return { allSites: await syncPower() } satisfies Reply<'pc/power-changed'>;
    case 'pc/open-settings':
      await chrome.runtime.openOptionsPage();
      break;
    case 'pc/open-player':
      await chrome.tabs.create({ url: sender.url });
      break;
    case 'pc/landed': {
      // Asked only about what this very frame made: it learns nothing of other downloads.
      if (!String(msg.url).startsWith(blobHome(sender))) return { ok: true };
      const found = await chrome.downloads?.search({ url: msg.url as string });
      return { ok: found?.length !== 0 };
    }
    case 'pc/queue': {
      const text = '' + (msg.n || '');
      // With a popup set, the button opens it instead of sending onClicked.
      await chrome.action.setPopup({ tabId, popup: text && 'popup/queue.html' });
      await badge(tabId, t(text ? 'actionTitleBusy' : 'actionTitle'), text);
      break;
    }
    case 'pc/picked':
      // Every frame of the tab; the sender has already ended its own picking, so it ignores this.
      await dismiss(tabId);
  }
  return { ok: true };
}

export function onMessage(
  raw: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (r: unknown) => void,
): boolean {
  const msg = parseMessage(raw);
  if (!msg || !isAllowedSender(msg.type, sender)) return false;
  void handle(msg, sender).catch(() => undefined).then(sendResponse);
  return true;
}

// --- top-level listeners -------------------------------------------------------------

// Installing never opens Settings or a website.
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    // Not only on a video: a player's layer, a poster or a feed card's link over the picture hides it from Chrome's menu.
    chrome.contextMenus.create({ id: MENU_ID, title: t('menuClip'), contexts: ['page', 'video', 'frame', 'image', 'link'] }, () => {
      void chrome.runtime.lastError;
    });
  });
  void syncPower();
});

chrome.runtime.onStartup.addListener(syncPower);
chrome.permissions.onAdded.addListener(syncPower);
chrome.permissions.onRemoved.addListener(() => {
  invalidateDiscovery();
  void syncPower();
});

chrome.action.onClicked.addListener((tab) => {
  // Show local guidance on empty tabs. Visiting the website requires the link in Options.
  if (/^(chrome:\/\/new-?tab(-page)?\/|about:blank)$/.test(tab.url!)) {
    void chrome.runtime.openOptionsPage().catch(() => {});
  } else if (tab.id !== undefined) void activateShown(tab.id);
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== COMMAND) return;
  const tabId = tab?.id ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
  if (tabId !== undefined) await activateShown(tabId);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID || tab?.id === undefined) return;
  // Only a video's own address names a player. A poster or a link says nothing about which one was meant.
  const video = info.mediaType === 'video';
  void activateShown(tab.id, { frameId: isId(info.frameId) ? info.frameId : undefined, srcUrl: video ? info.srcUrl : undefined, allFrames: !video });
});

chrome.runtime.onMessage.addListener(onMessage);
chrome.tabs.onRemoved.addListener(registryClearTab);
registerExtClip();
// The permission and startup event listeners above are always synchronous.
// Only a worker with the all-sites grant may resume network discovery.
void resumeRequests();

// Test-only hook for Playwright (tests/e2e/helpers/extension.ts, tests/e2e/power). Uses the define directly,
// not contracts' IS_E2E, so store builds fold it away; scripts/validate-package.mjs checks that.
declare const __PC_E2E__: boolean | undefined;
if (typeof __PC_E2E__ !== 'undefined' && __PC_E2E__) (globalThis as Record<string, unknown>).__pc = { activate, registryGet };
