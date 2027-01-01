/**
 * The saves of one page, one at a time and in the order they were asked for. They live in the page's
 * memory: closing the bar leaves a save that was set aside alone, closing the tab ends them all, so the
 * page asks first. The panel under the toolbar button (src/popup/queue.ts) reads and steers them over a port.
 */
import {
  ClipError,
  QUEUE_PORT,
  toClipError,
  type QueueAsk,
  type QueueJob,
  type QueueRow,
  type QueueView,
  type SaveQueue,
  type Saved,
} from '../shared/contracts';
import { heldCard } from '../ui/held';

/** Close or Esc this soon after a note appeared was meant for the copy: nobody has read the note yet. */
const READ_MS = 1500;
/** A save that is over sooner than this never shows on the toolbar button. */
const BADGE_MS = 400;

interface Entry extends QueueRow {
  job: QueueJob;
  ctrl: AbortController;
  done(saved: Saved): void;
  fail(error: ClipError): void;
}

export function createQueue(): SaveQueue {
  let entries: Entry[] = [];
  let running: Entry | undefined;
  let began = 0;
  let listening = false;
  let badge: ReturnType<typeof setTimeout> | undefined;
  let told = 0;
  const ports = new Set<chrome.runtime.Port>();
  const from = Math.random().toString(36).slice(2);
  let ids = 0;

  const held = (): Entry[] => entries.filter((e) => e.note);
  const card = heldCard(() => {
    for (const e of entries) delete e.note;
    changed();
  });

  const waiting = (e: Entry): boolean => e.state === 'waiting' || e.state === 'saving';

  /** Seconds until everything is saved, from how fast the clip that is being copied goes. */
  function left(): number | undefined {
    const spent = (performance.now() - began) / 1000;
    if (!running || running.fraction < 0.05 || spent < 1) return;
    const pace = spent / (running.fraction * running.seconds);
    return entries.filter(waiting).reduce((s, e) => s + pace * e.seconds * (1 - Math.max(0, e.fraction)), 0);
  }

  const view = (): QueueView => ({
    from,
    rows: entries.map(({ id, name, seconds, state, fraction, error, confirmed, note }) => ({
      id, name, seconds, state, fraction, ...(error && { error }), ...(confirmed && { confirmed }), ...(note && { note }),
    })),
    left: left(),
  });

  function post(): void {
    for (const port of ports) {
      try {
        port.postMessage(view());
      } catch {
        ports.delete(port);
      }
    }
  }

  const ask = (e: BeforeUnloadEvent): void => e.preventDefault();

  /** Anything but progress changed. */
  function changed(): void {
    post();
    // Everything is saved: the next clip starts a new list. An open panel keeps showing what it was sent.
    if (entries.every((e) => e.state === 'saved')) entries = held();
    card(held());
    if (entries.some(waiting)) addEventListener('beforeunload', ask);
    else removeEventListener('beforeunload', ask);
    // A failure is told at once, also while others are still being copied.
    queue.onSize?.(entries.some((e) => e.state === 'failed') ? -1 : entries.filter(waiting).length);
    badge ??= setTimeout(() => {
      badge = undefined;
      const n = entries.filter((e) => e.state !== 'saved' || e.note).length;
      if (n === told) return;
      told = n;
      try {
        void chrome.runtime.sendMessage({ type: 'pc/queue', n }).catch(() => undefined);
      } catch {
        // The extension was updated meanwhile: its button no longer knows this page.
      }
    }, BADGE_MS);
  }

  function drop(e: Entry): void {
    entries = entries.filter((x) => x !== e);
  }

  function next(): void {
    if (running) return;
    const e = (running = entries.find((x) => x.state === 'waiting'));
    if (!e) return;
    const { signal } = e.ctrl;
    e.state = 'saving';
    e.fraction = 0;
    began = performance.now();
    e.job.onProgress(0);
    e.job.run((fraction) => {
      if (running !== e || signal.aborted) return;
      e.fraction = fraction;
      e.job.onProgress(fraction);
      post();
    }, signal).then((saved) => {
      e.state = 'saved';
      e.fraction = 1;
      // Chrome may have added a number to it.
      e.name = saved.filename;
      if (saved.confirmed) e.confirmed = true;
      // The bar says it for the save it still shows. Without the bar it waits here until it is dismissed.
      if (e.job.shown()) return e.done(own(saved, e.seconds, e));
      if (saved.note) e.note = saved.note;
      e.done(saved);
    }, (reason: unknown) => {
      const error = toClipError(reason);
      e.error = error.code;
      e.state = 'failed';
      // The bar speaks for the save it still shows. One that was set aside stays here, to be tried again.
      if (signal.aborted || e.job.shown()) drop(e);
      // Closed on this failure, the bar leaves it to the list, when there is one.
      if (!signal.aborted) e.job.onFail?.(() => {
        if (!entries.length || entries.includes(e)) return;
        entries.push(e);
        changed();
      });
      e.fail(error);
    }).finally(() => {
      running = undefined;
      next();
      changed();
    });
  }

  function cancel(e: Entry): void {
    e.ctrl.abort();
    // The one being copied stops by itself. Any other is only a line here.
    if (e === running) return;
    drop(e);
    e.fail(new ClipError('cancelled'));
    changed();
  }

  function retry(e: Entry): void {
    e.ctrl = new AbortController();
    e.state = 'waiting';
    e.fraction = 0;
    delete e.error;
    next();
    changed();
  }

  function onConnect(port: chrome.runtime.Port): void {
    if (port.name !== QUEUE_PORT) return;
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
    port.onMessage.addListener((m: QueueAsk) => {
      if (m.do === 'clear') return [...entries].reverse().filter((e) => e.state !== 'saved').forEach(cancel);
      const e = entries.find((x) => x.id === m.id);
      if (e?.note) {
        delete e.note;
        changed();
      } else if (e && e.state !== 'saved') (m.do === 'retry' && e.state === 'failed' ? retry : cancel)(e);
    });
    post();
  }

  function listen(): void {
    if (listening) return;
    listening = true;
    try {
      chrome.runtime.onConnect.addListener(onConnect);
    } catch {
      // The extension was updated meanwhile. The copy needs only the page.
    }
  }

  /** The page can end the bar at any moment (another video, a removed player), and the note must outlive it. */
  function own(saved: Saved, seconds: number, e?: Entry): Saved {
    let { note } = saved;
    const at = performance.now();
    if (!note) return saved;
    return {
      ...saved,
      keep(closed) {
        if (!note || closed && performance.now() - at > READ_MS) return;
        // A saved row is never run again, so it needs no job.
        const row = e ?? ({ id: from + ids++, name: saved.filename, seconds, state: 'saved', fraction: 1 } as Entry);
        row.note = note;
        note = undefined;
        if (!entries.includes(row)) entries.push(row);
        listen();
        changed();
      },
    };
  }

  const queue: SaveQueue = {
    add(job) {
      if (job.now) return job.run(job.onProgress, job.ctrl.signal).then((saved) => own(saved, job.seconds));
      listen();
      return new Promise<Saved>((done, fail) => {
        const e: Entry = {
          id: from + ids++, name: job.name, seconds: job.seconds, state: 'waiting', fraction: 0,
          job, ctrl: job.ctrl, done, fail,
        };
        job.ctrl.signal.addEventListener('abort', () => {
          if (e.state === 'waiting' && e.ctrl === job.ctrl && entries.includes(e)) cancel(e);
        }, { once: true });
        entries.push(e);
        next();
        if (e.state === 'waiting') job.onProgress(-1);
        changed();
      });
    },
  };
  return queue;
}
