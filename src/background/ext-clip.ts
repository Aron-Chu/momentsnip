/**
 * Extension-context fast copy ("Work on all sites" only): a content-script port
 * asks for a clip, the offscreen document assembles it into a blob URL, and
 * chrome.downloads saves it.
 */
import {
  LOCAL_ADDRESS,
  EXT_CLIP_PORT,
  MAX_FAST_CLIP,
  MAX_URL,
  isBlockedUrl,
  isHttpUrl,
  isLocalUrl,
  type ClipErrorCode,
  type EngineInfo,
  type EngineRequest,
  type ExtClipIn,
  type ExtClipOut,
  type FromOffscreen,
  type ToOffscreen,
} from '../shared/contracts';
import { t } from '../shared/i18n';
import { isAllSites, registryGet } from './power';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const MAX_NAME = 120;
/**
 * chrome.storage.session mirror of downloads still reading a blob from the offscreen
 * document ({ [downloadId]: [blobUrl, whether it is from a private window] }), so a restarted worker
 * can still clean up.
 */
const PENDING_KEY = 'pc.extclip.pending';
/**
 * While a job waits for chrome.downloads to finish, an extension API call and a port message this
 * often keep the worker (and so the content script's port) alive.
 */
export const HEARTBEAT_MS = 20_000;

interface Job {
  id: string;
  port: chrome.runtime.Port | null;
  filename: string;
  cancelled: boolean;
  /** Set once the blob is handed to chrome.downloads. */
  downloadId?: number;
  blobUrl?: string;
  info?: EngineInfo;
  /** The user cancelled: a download in flight is cancelled too. */
  stopDownload?: boolean;
  /** Runs while the download is in flight. */
  heartbeat?: ReturnType<typeof setInterval>;
  missed?: boolean;
  /** Asked for in a private window. */
  quiet?: boolean;
}

// Gone with the permission.
const cancelDownload = (id: number): void => void chrome.downloads?.cancel(id).catch(() => undefined);

/**
 * Chrome lists what an extension saves among the downloads of the normal windows. One that was asked for in a private
 * window leaves that list once it has ended; the file stays where it is.
 */
const forget = (id: number): void => void chrome.downloads?.erase({ id }).catch(() => undefined);

/** Jobs the offscreen document knows about (running or downloading). */
const jobs = new Map<string, Job>();

// --- validation ----------------------------------------------------------------

function finite(value: unknown): value is number {
  return Number.isFinite(value);
}

/** Returns a clean request or null. Input comes from a content script in an untrusted page. */
export function validateEngineRequest(v: unknown): EngineRequest | null {
  const { url, kind, start, end, maxHeight, anchor, soundUrl, heard, length, direct } = (v ?? {}) as Record<string, unknown>;
  if (!isHttpUrl(url)) return null;
  if (!/^(hls|mp4|dash)$/.test(kind as string)) return null;
  if (!finite(start) || !finite(end) || start < 0 || start >= end) return null;
  // Same tolerance as the controller: round3 edges can subtract to 600.0000000000001.
  if (end - start > MAX_FAST_CLIP + 0.001) return null;
  const req = { url, kind, start, end } as EngineRequest;
  if (maxHeight !== undefined) {
    if (!Number.isInteger(maxHeight) || (maxHeight as number) <= 0 || (maxHeight as number) > 10000) return null;
    req.maxHeight = maxHeight as number;
  }
  if (anchor !== undefined) {
    const { sequence, time } = (anchor ?? {}) as Record<string, unknown>;
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 0) return null;
    if (!finite(time) || time < 0) return null;
    req.anchor = { sequence: sequence as number, time };
  }
  if (isHttpUrl(soundUrl)) req.soundUrl = soundUrl;
  if (heard) req.heard = true;
  if (finite(length)) req.length = length;
  if (direct) req.direct = true;
  return req;
}

/** Base name only, no reserved characters, always ".mp4". */
export function sanitizeFilename(v: unknown): string {
  const name = (typeof v === 'string' ? v.slice(0, 1000) : '')
    .replace(/.*[\\/]/s, '')
    .replace(/[\u0000-\u001f\u007f<>:"|?*~]/g, '')
    .replace(/\.mp4$/i, '')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, MAX_NAME)
    .replace(/[\s.]+$/, '');
  return (name || 'clip') + '.mp4';
}

// --- pending downloads (survives a worker restart) -----------------------------

let pendingOp: Promise<unknown> = Promise.resolve();

type Saved = [url: string, quiet?: boolean | undefined];
/** Reads and optionally rewrites the mirror, one operation at a time. Null when storage failed: nothing is known. */
function pending(change?: (p: Record<string, Saved>) => void): Promise<Record<string, Saved> | null> {
  const op = pendingOp.then(async () => {
    const p = ((await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY] ?? {}) as Record<string, Saved>;
    if (change) {
      change(p);
      await chrome.storage.session.set({ [PENDING_KEY]: p });
    }
    return p;
  }).catch(() => null);
  pendingOp = op;
  return op;
}

// --- offscreen document --------------------------------------------------------

/** Creating and closing the document run one after another, never interleaved. */
let lifecycle: Promise<unknown> = Promise.resolve();

function serial(fn: () => Promise<void>): Promise<void> {
  const op = lifecycle.then(fn);
  lifecycle = op.catch(() => undefined);
  return op;
}

function ensureOffscreen(): Promise<void> {
  return serial(async () => {
    if (await chrome.offscreen.hasDocument()) return;
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: [chrome.offscreen.Reason.BLOBS],
        justification: 'Clips',
      });
    } catch (e) {
      if (!/single offscreen|already/i.test(String(e))) throw e;
    }
  });
}

/**
 * Closes the document when no job runs in it and no download still reads a blob from it. When the
 * mirror cannot be read, a download may still need it: it stays open until a later cleanup.
 */
function closeOffscreenIfIdle(): Promise<void> {
  return serial(async () => {
    if (jobs.size) return;
    const downloads = await pending();
    if (jobs.size || !downloads || Object.keys(downloads)[0]) return;
    try {
      if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    } catch {
      // Already closed.
    }
  });
}

export function toOffscreen(msg: ToOffscreen): Promise<any> {
  return chrome.runtime.sendMessage(msg).catch(() => undefined);
}

// --- jobs ------------------------------------------------------------------------

function post(job: Job, msg: ExtClipOut): void {
  try {
    job.port?.postMessage(msg);
  } catch {
    // Port already closed.
  }
}

function fail(job: Job, code: ClipErrorCode = 'unknown', message = t('noticeUnknown')): void {
  post(job, { type: 'error', code, message });
  finish(job);
}

function finish(job: Job): void {
  clearInterval(job.heartbeat);
  job.heartbeat = undefined;
  if (!jobs.delete(job.id)) return;
  if (job.blobUrl) toOffscreen({ target: 'offscreen', type: 'revoke', url: job.blobUrl });
  const id = job.downloadId;
  if (id === undefined) void closeOffscreenIfIdle();
  else void pending((p) => delete p[id]).then(closeOffscreenIfIdle);
}

/** `byUser`: the user pressed Cancel. A port that only went away (tab closed) lets a started save finish. */
function cancel(job: Job, byUser: boolean): void {
  if (job.cancelled) return;
  job.cancelled = true;
  job.stopDownload = byUser;
  // Once the file is being saved, Cancel stops the download too, so "cancelled" stays true. Its
  // 'interrupted' event then frees the blob. Without an id yet, onDone cancels it once it has one.
  if (job.blobUrl) {
    job.port = null;
    if (byUser && job.downloadId !== undefined) cancelDownload(job.downloadId);
    return;
  }
  if (jobs.has(job.id)) toOffscreen({ target: 'offscreen', type: 'cancel', id: job.id });
  fail(job, 'cancelled', t('noticeCancelled'));
  job.port = null;
}

async function start(job: Job, rawReq: unknown, allowFullDownload: boolean): Promise<void> {
  const req = validateEngineRequest(rawReq);
  if (!req) return fail(job, 'unsupported');
  const page = job.port?.sender?.url ?? '';
  if (isBlockedUrl(req.url) || isBlockedUrl(page)) {
    return fail(job, 'blocked', t('stopBlockedHost'));
  }
  // The extension may read what the page may not: no local targets unless the page itself is local.
  const allowLocal = isLocalUrl(page);
  if (!allowLocal && isLocalUrl(req.url)) {
    return fail(job, 'blocked', LOCAL_ADDRESS);
  }
  // Revocation can arrive while the initial permission check is pending.
  jobs.set(job.id, job);
  const granted = await isAllSites();
  if (job.cancelled) return;
  if (!granted || !chrome.downloads || !chrome.offscreen) {
    return fail(job, 'unsupported', t('stopNeedsAllSites'));
  }
  try {
    // The page's own word is not taken for it.
    const { tab, frameId, documentId } = job.port?.sender ?? {};
    if (req.direct) req.size = (await registryGet(tab?.id ?? -1, frameId ?? 0, documentId).catch(() => [])).find((c) => c.url === req.url)?.size;
    await ensureOffscreen();
  } catch {
    return fail(job);
  }
  if (job.cancelled) return; // cancel() already cleaned up
  const msg: ToOffscreen = { target: 'offscreen', type: 'clip', id: job.id, req };
  if (allowFullDownload) msg.allowFullDownload = true;
  if (allowLocal) msg.allowLocal = true;
  // A clip the document never got (it closed or crashed meanwhile) is never answered: end the job.
  chrome.runtime.sendMessage(msg).catch(async () => {
    if (jobs.get(job.id) === job && !(await chrome.offscreen.hasDocument().catch(() => false))) {
      fail(job);
    }
  });
}

function listenToDownloads(): void {
  if (chrome.downloads && !chrome.downloads.onChanged.hasListener(onDownloadChanged)) {
    chrome.downloads.onChanged.addListener(onDownloadChanged);
  }
}

// Chrome can remove the downloads API during a save. Once tracking is lost,
// a file may already be in Downloads. Never announce success or retry the save.
function lost(job: Job): void {
  job.cancelled = true;
  if (!job.blobUrl) toOffscreen({ target: 'offscreen', type: 'cancel', id: job.id });
  fail(job, 'unknown', t('noticeSaveUnconfirmed'));
}

async function onDone(job: Job, blobUrl: string, info?: EngineInfo): Promise<void> {
  job.blobUrl = blobUrl;
  job.info = info;
  try {
    listenToDownloads();
    job.heartbeat = setInterval(() => {
      post(job, { type: 'progress', fraction: 1 });
      if (job.downloadId !== undefined) void settle(job);
    }, HEARTBEAT_MS);
    job.downloadId = await chrome.downloads.download({ url: blobUrl, filename: job.filename, saveAs: false });
  } catch {
    if (jobs.has(job.id)) fail(job);
    return;
  }
  if (!jobs.has(job.id)) return;
  const id = job.downloadId;
  await pending((p) => void (p[id] = [blobUrl, job.quiet]));
  if (job.stopDownload) cancelDownload(id);
  await settle(job);
}

/** Completion events and polling share one lookup. Retry a transient miss once. */
async function settle(job: Job, state?: 'complete' | 'interrupted', error?: string): Promise<void> {
  if (!jobs.has(job.id)) return;
  let item: chrome.downloads.DownloadItem | undefined;
  try {
    if (state !== 'interrupted') [item] = await chrome.downloads.search({ id: job.downloadId! });
  } catch {
    // Missing permission, or a temporary error. The event, if any, remains authoritative.
  }
  if (!jobs.has(job.id)) return;
  const now = state ?? item?.state;
  if (job.quiet && now && now !== 'in_progress') forget(job.downloadId!);
  switch (now) {
    case 'complete':
      post(job, { type: 'done', filename: item?.filename.split(/[\\/]/).pop() || job.filename, info: job.info! });
      return finish(job);
    case 'interrupted':
      return fail(job, 'unknown', t((error ?? item?.error) === 'FILE_NO_SPACE' ? 'noticeNoSpace' : 'noticeSaveInterrupted'));
    case 'in_progress':
      job.missed = false;
      return;
    default:
      if (job.missed) lost(job);
      job.missed = true;
  }
}

/** The offscreen document owns the Blob URLs, including those a worker restart forgot. */
async function onRemoved(): Promise<void> {
  if (await isAllSites()) return;
  for (const job of jobs.values()) lost(job);
  await pending((p) => {
    for (const id in p) delete p[id];
  });
  await closeOffscreenIfIdle();
}

function onDownloadChanged(delta: chrome.downloads.DownloadDelta): void {
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  const job = [...jobs.values()].find((j) => j.downloadId === delta.id);
  if (job) {
    void settle(job, state, delta.error?.current);
    return;
  }
  // A download this worker no longer knows (it was restarted): free the blob and maybe the document.
  let saved: Saved | undefined;
  void pending((p) => {
    saved = p[delta.id];
    delete p[delta.id];
  }).then(() => {
    if (!saved) return;
    const [url, quiet] = saved;
    if (quiet) forget(delta.id);
    if (isOwnBlobUrl(url)) toOffscreen({ target: 'offscreen', type: 'revoke', url });
    return closeOffscreenIfIdle();
  });
}

function isOwnBlobUrl(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_URL && v.startsWith('blob:' + chrome.runtime.getURL(''));
}

function onOffscreenMessage(msg: unknown, sender: chrome.runtime.MessageSender): void {
  if (sender.id !== chrome.runtime.id || sender.tab || !msg || typeof msg !== 'object') return;
  const m = msg as FromOffscreen;
  if (m.source !== 'offscreen' || typeof m.id !== 'string') return;
  const job = jobs.get(m.id);
  if (!job || job.cancelled) {
    // A job this worker cancelled or forgot (it was restarted): stop it and free what it holds.
    if (m.type === 'progress') toOffscreen({ target: 'offscreen', type: 'cancel', id: m.id });
    else if (m.type === 'done' || m.type === 'error') {
      if (m.type === 'done' && isOwnBlobUrl(m.blobUrl) && m.blobUrl !== job?.blobUrl) {
        toOffscreen({ target: 'offscreen', type: 'revoke', url: m.blobUrl });
      }
      void closeOffscreenIfIdle();
    }
    return;
  }
  if (m.type === 'progress') {
    if (finite(m.fraction)) {
      post(job, { type: 'progress', fraction: Math.min(1, Math.max(0, m.fraction)) });
    }
  } else if (m.type === 'done') {
    if (job.blobUrl) return;
    if (isOwnBlobUrl(m.blobUrl)) void onDone(job, m.blobUrl, m.info);
    else fail(job);
  } else if (m.type === 'error') {
    fail(job, m.code, typeof m.message === 'string' ? m.message.slice(0, 500) : undefined);
  }
}

function onConnect(port: chrome.runtime.Port): void {
  if (port.name !== EXT_CLIP_PORT) return;
  if (port.sender?.id !== chrome.runtime.id || port.sender.tab?.id === undefined) {
    port.disconnect();
    return;
  }
  let job: Job | null = null;
  port.onMessage.addListener((msg: unknown) => {
    if (!msg || typeof msg !== 'object') return;
    const m = msg as ExtClipIn;
    if (m.type === 'start' && !job) {
      job = { id: crypto.randomUUID(), port, filename: sanitizeFilename(m.filename), cancelled: false, quiet: port.sender!.tab!.incognito };
      // The user chose "Download the whole file and trim" after a 'no-range' notice.
      void start(job, m.req, m.allowFullDownload === true);
    } else if (m.type === 'cancel' && job) {
      cancel(job, true);
    }
  });
  port.onDisconnect.addListener(() => {
    if (job) {
      job.port = null;
      cancel(job, false);
    }
  });
}

/** Call synchronously at the worker's top level. */
export function registerExtClip(): void {
  chrome.permissions.onRemoved.addListener(onRemoved);
  chrome.runtime.onConnect.addListener(onConnect);
  chrome.runtime.onMessage.addListener(onOffscreenMessage);
  // At top level, so a worker restarted during a long download still hears that it ended.
  listenToDownloads();
}
