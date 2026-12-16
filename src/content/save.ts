/**
 * In-page download of a finished clip: an <a download> on a blob: URL created in
 * this document. No chrome.* here, so the demo page uses the same code.
 *
 * A frame sandboxed without `allow-downloads` silently ignores the click. The
 * flags can be read up to the first parent on another origin: when they show the
 * restriction, the save fails instead of claiming a file. Above that, nothing
 * tells, and the clip is then not saved while nothing throws. (Such players are
 * rare.) A page click listener that cancels the click is detectable too: the
 * save then fails the same way.
 */
import { ClipError } from '../shared/contracts';
import { t } from '../shared/i18n';

/** Long enough for the browser to start reading the blob after the click on a slow machine. */
const REVOKE_AFTER_MS = 60_000;

/** True when this frame, or a parent it may read, is an iframe sandboxed without allow-downloads. */
function downloadsSandboxed(doc: Document): boolean {
  try {
    for (let frame = doc.defaultView?.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
      const flags = frame.getAttribute('sandbox');
      if (flags !== null && !flags.toLowerCase().split(/\s+/).includes('allow-downloads')) return true;
    }
  } catch {
    /* a parent this frame may not read: nothing known */
  }
  return false;
}

export function saveBlob(blob: Blob, filename: string, doc: Document = document): Promise<void> {
  if (downloadsSandboxed(doc)) return Promise.reject(new ClipError('unknown', t('noticeSaveBlocked')));
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  (doc.body ?? doc.documentElement).appendChild(a);
  let started: boolean;
  try {
    // The click goes through the page's DOM, so the page's own listeners can cancel it.
    started = a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  } finally {
    a.remove();
  }
  if (!started) {
    URL.revokeObjectURL(url);
    return Promise.reject(new ClipError('unknown', t('noticeSaveBlocked')));
  }
  // The download reads the blob asynchronously after the click and there is no
  // event for "the browser has the bytes". Revoking at once can cancel it, so
  // the URL lives for one fixed delay tied to this click; the timer clears
  // itself and holds only the blob, which is freed when it fires.
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  return Promise.resolve();
}
