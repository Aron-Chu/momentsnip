/**
 * Brings the picker into a tab and starts it there. The worker does it for the button, the shortcut and the
 * menu; the list of saves (src/popup/queue.ts) for its own "Clip another video".
 */
import type { ContentReplies, ToContent } from '../shared/contracts';
import { t } from '../shared/i18n';

export function injectError(e: unknown, fileUrl?: boolean): string {
  const s = String(e);
  // Without "Allow access to file URLs" Chrome refuses local files; reloading never helps.
  return t(fileUrl || /file:\/\//i.test(s)
    ? 'popupFileAccess'
    : /(chrome|-extension|edge|about|devtools):|gallery|webstore|cannot be scripted/i.test(s)
      ? 'popupRestricted'
      : 'popupActivateFailed');
}

/** True when the tab shows a file:// page and the user has not allowed file access. */
async function blockedFile(tabId: number): Promise<boolean | undefined> {
  try {
    const { url } = await chrome.tabs.get(tabId);
    return url?.startsWith('file:') && !(await chrome.extension.isAllowedFileSchemeAccess());
  } catch {
    return false;
  }
}

/** To one frame, or to every frame of the tab. */
function sendTo<R>(tabId: number, msg: ToContent, frameId?: number): Promise<R | undefined> {
  return (chrome.tabs.sendMessage(tabId, msg, { frameId }) as Promise<R | undefined>).catch(() => undefined);
}

/** A frame that navigated away no longer answers. Report failure if no one took the action. */
function answered(replies: unknown[]): void {
  if (!replies.some(Boolean)) throw new Error();
}

export const dismiss = (tabId: number) => sendTo(tabId, { type: 'pc/cancel-picking' });

/**
 * An explicit target wins. Otherwise count all permitted frames immediately.
 * While the page is incomplete, offer any visible videos right now and wait
 * for a load reply before the next count, without delaying the first response.
 */
export async function activate(
  tabId: number,
  opts: { frameId?: number; srcUrl?: string; allFrames?: boolean } = {},
  pendingDocument?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { frameId, srcUrl } = opts;
    const target = frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
    const inject = (target: chrome.scripting.InjectionTarget, eager?: boolean) =>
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
    if (srcUrl) action.srcUrl = srcUrl;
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
      let i = open;
      if (i < 0) i = replies.findIndex((r) => r?.videos);
      else await dismiss(tabId);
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
      // The menu can open on a layer or a frame that holds no video: look in the rest of the tab before saying so.
      if (!small && opts.allFrames) return activate(tabId);
      const msg: ToContent = { type: 'pc/notice', reason: 'no-video' };
      if (small) msg.tooSmall = small;
      // Empty frames release their listener after counting. A surviving listener
      // can still take the notice if the second injection is refused.
      await inject({ tabId, frameIds: [0] }).catch(() => undefined);
      answered([await send(0, msg)]);
    }
    // The number of saves under way stays; only a failure is over now.
    if (await chrome.action.getBadgeText({ tabId }).catch(() => '') === '!') await badge(tabId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: injectError(e, await blockedFile(tabId)) };
  }
}

// Chrome itself takes a tab's badge, title and popup off when the tab loads another page (checked in Chromium 151).
export async function badge(tabId: number, title = t('actionTitle'), text = ''): Promise<void> {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setTitle({ tabId, title });
  } catch {
    // The tab closed meanwhile.
  }
}
