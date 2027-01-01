/**
 * Everything the controller needs from outside the page: the engine, the
 * worker's registry and settings, the extension-context copy and saving.
 * chromeDeps() is the extension's implementation; the demo page and the unit
 * tests pass their own.
 */
import {
  ClipError,
  DEFAULT_SETTINGS,
  ENGINE_GLOBAL,
  EXT_CLIP_PORT,
  BLOCKED_HOSTS,
  isBlockedUrl,
  type EngineInfo,
  type EngineRequest,
  type EngineRunOptions,
  type ExtClipIn,
  type ExtClipOut,
  type MomentsnipEngine,

  type Settings,
  type SourceCandidate,
  type ToWorker,
  type WorkerReplies,
} from '../shared/contracts';
import { t } from '../shared/i18n';

export interface ControllerDeps {
  getEngine(): Promise<MomentsnipEngine>;
  registry(): Promise<SourceCandidate[]>;
  status(): Promise<{ allSites: boolean; settings: Settings }>;
  extClip(req: EngineRequest, filename: string, opts: EngineRunOptions): Promise<{ filename: string; info: EngineInfo }>;
  openHandoff(): void;

  saveBlob(blob: Blob, filename: string): Promise<number | void>;
  pageTitle(): string;
  hostname(): string;
  fetchText?: typeof fetch;
}

/**
 * After an extension update or reload the old content script's chrome.runtime
 * throws on every call and its id is gone: only a page reload helps ('stale').
 * A live extension that did not answer is an ordinary failure.
 */
/** English text for 'stale': an orphaned script's chrome.i18n can throw, and a key is no notice. */
export const STALE_EN = 'Momentsnip was updated or restarted. Reload this page to keep clipping.';

const lost = (): ClipError =>
  isOrphaned() ? new ClipError('stale', t('noticeStale', undefined, STALE_EN)) : new ClipError('unknown', t('noticeUnknown'));

function isOrphaned(): boolean {
  try {
    return !chrome.runtime?.id;
  } catch {
    return true;
  }
}

async function send<T extends ToWorker>(msg: T): Promise<WorkerReplies[T['type']] | undefined> {
  try {
    return (await chrome.runtime.sendMessage(msg)) as WorkerReplies[T['type']] | undefined;
  } catch {
    return undefined;
  }
}

function engineGlobal(): MomentsnipEngine | undefined {
  return (globalThis as unknown as Record<string, MomentsnipEngine | undefined>)[ENGINE_GLOBAL];
}

function extClip(req: EngineRequest, filename: string, opts: EngineRunOptions): Promise<{ filename: string; info: EngineInfo }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new ClipError('cancelled'));
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: EXT_CLIP_PORT });
    } catch {
      return reject(lost());
    }
    // Only the first of several ends counts: a promise settles once.
    const finish = (fn: () => void): void => {
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const post = (m: ExtClipIn): void => {
      try {
        port.postMessage(m);
      } catch {
        finish(() => reject(lost()));
      }
    };
    const onAbort = (): void => {
      post({ type: 'cancel' });
      finish(() => reject(new ClipError('cancelled')));
      try {
        port.disconnect();
      } catch {
        /* already gone */
      }
    };
    port.onMessage.addListener((m: ExtClipOut) => {
      if (m.type === 'progress') opts.onProgress?.(m.fraction);
      else if (m.type === 'done') finish(() => resolve(m));
      else if (m.type === 'error') finish(() => reject(new ClipError(m.code, m.message)));
    });
    port.onDisconnect.addListener(() => finish(() => reject(lost())));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const start: ExtClipIn = { type: 'start', req, filename };
    if (opts.allowFullDownload) start.allowFullDownload = true;
    post(start);
  });
}

export function chromeDeps(): ControllerDeps {
  let engine: Promise<MomentsnipEngine> | null = null;
  function getEngine(): Promise<MomentsnipEngine> {
      const ready = engineGlobal();
      if (ready) return Promise.resolve(ready);
      engine ??= (async () => {
        const reply = await send({ type: 'pc/inject-engine' });
        if (!reply) throw lost();
        if (!reply.ok) throw new ClipError('unknown', reply.error);
        const e = engineGlobal();
        if (!e) throw lost();
        return e;
      })();
      // A failed injection may succeed next time (for example after a reload of the page).
      engine.catch(() => (engine = null));
      return engine;
  }
  return {
    getEngine,
    async registry() {
      return (await send({ type: 'pc/registry-get' }))?.candidates ?? [];
    },
    async status() {
      return await send({ type: 'pc/status' }) ?? { allSites: false, settings: { ...DEFAULT_SETTINGS } };
    },
    extClip,
    openHandoff() {
      if (__PC_HANDOFF__) void send({ type: 'pc/open-handoff' });
    },

    async saveBlob(blob, filename) {
      const url = await (await getEngine()).save!(blob, filename);
      // The click says nothing about what came of it. With all sites on, Chrome does.
      for (const ms of [80, 250, 700, 1500]) {
        await new Promise((done) => setTimeout(done, ms));
        const r = await send({ type: 'pc/landed', url });
        if (r?.ok !== false) return undefined;
      }
      throw new ClipError('unknown', t('noticeSaveBlocked'));
    },
    pageTitle: () => document.title,
    // R8 covers the whole tab: a frame inside a blocked page answers with that page's host.
    hostname: () => {
      if (window === top && location.protocol === 'file:') return location.hostname;
      const chain = [...location.ancestorOrigins];
      if (origin === 'null' || chain.includes('null') || (window !== top && !chain.length)) return BLOCKED_HOSTS[0] ?? '';
      return new URL(chain.find((o) => isBlockedUrl(o)) ?? location.href).hostname;
    },
  };
}
