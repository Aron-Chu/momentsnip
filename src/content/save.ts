/**
 * In-page download of a finished clip: an <a download> on a blob: URL created in
 * this document. No chrome.* here, so the demo page uses the same code.
 *
 * The link is never put in the page. A click on one that is there runs through the
 * page's own listeners, which could rename the file, point it at another or stop it.
 *
 * A frame sandboxed without `allow-downloads` silently ignores the click. The
 * flags can be read up to the first parent on another origin: when they show the
 * restriction, the save fails instead of claiming a file. Above that, nothing here
 * tells: src/content/deps.ts asks Chrome, where it may.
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

export function saveBlob(blob: Blob, filename: string, doc: Document = document): Promise<string> {
  if (downloadsSandboxed(doc)) return Promise.reject(new ClipError('unknown', t('noticeSaveBlocked')));
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  // The download reads the blob asynchronously after the click and there is no
  // event for "the browser has the bytes". Revoking at once can cancel it, so
  // the URL lives for one fixed delay tied to this click; the timer clears
  // itself and holds only the blob, which is freed when it fires.
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  return Promise.resolve(url);
}
