// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipError, QUEUE_PORT, type QueueJob, type QueueView, type Saved } from '../../src/shared/contracts';
import { createQueue } from '../../src/engine/queue';

interface Run { progress(f: number): void; done(saved?: Partial<Saved>): void; fail(e: ClipError): void; signal: AbortSignal }

let connect: ((port: unknown) => void) | undefined;
let sendMessage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  connect = undefined;
  holds.clear();
  document.querySelector('momentsnip-note')?.remove();
  vi.stubGlobal('addEventListener', (type: string, f: unknown) => type === 'beforeunload' && holds.add(f));
  vi.stubGlobal('removeEventListener', (_: string, f: unknown) => holds.delete(f));
  sendMessage = vi.fn(async () => ({ ok: true }));
  (globalThis as any).chrome = { runtime: { sendMessage, onConnect: { addListener: (f: typeof connect) => (connect = f) } } };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (globalThis as any).chrome;
});

const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const counts = () => sendMessage.mock.calls.map(([m]) => m.n);

/** Asks whether the page would hold the tab open now. */
const holds = new Set<unknown>();
const asks = () => holds.size > 0;

function setup() {
  const queue = createQueue();
  const runs: Record<string, Run> = {};
  const add = (name: string, shown = false, now = false) => {
    const ctrl = new AbortController();
    const job: QueueJob = {
      name, seconds: 10, ctrl, now,
      run: (progress, signal) => new Promise((resolve, reject) => {
        runs[name] = { progress, signal, done: (s) => resolve({ filename: name, ...s }), fail: reject };
        signal.addEventListener('abort', () => reject(new ClipError('cancelled')));
      }),
      onProgress: vi.fn(),
      shown: () => shown,
    };
    const result = queue.add(job).then((s) => s, (e: ClipError) => e.code);
    return { job, ctrl, result };
  };
  const panel = () => {
    const views: QueueView[] = [];
    let hear!: (m: unknown) => void;
    let leave!: () => void;
    connect!({
      name: QUEUE_PORT, postMessage: (v: QueueView) => views.push(structuredClone(v)),
      onMessage: { addListener: (f: typeof hear) => (hear = f) }, onDisconnect: { addListener: (f: typeof leave) => (leave = f) },
    });
    return { views, last: () => views.at(-1)!, ask: (m: unknown) => hear(m), leave: () => leave(),
      states: () => views.at(-1)!.rows.map((r) => r.state) };
  };
  return { queue, runs, add, panel };
}

describe('the saves of a page', () => {
  it('saves a clip after the extension was updated, when nothing of it can be reached any more', async () => {
    const gone = () => { throw new Error('Extension context invalidated.'); };
    (globalThis as any).chrome = { runtime: { sendMessage: gone, onConnect: { addListener: gone } } };
    const { add, runs } = setup();
    const { result } = add('a', true);
    await settle();
    runs.a!.done();
    expect(await result).toMatchObject({ filename: 'a' });
    await vi.advanceTimersByTimeAsync(1000);
  });

  it('runs one at a time, in order, and tells the next that it waits', async () => {
    const { runs, add } = setup();
    const a = add('a.mp4'), b = add('b.mp4');
    expect(a.job.onProgress).toHaveBeenLastCalledWith(0);
    expect(b.job.onProgress).toHaveBeenLastCalledWith(-1);
    expect(Object.keys(runs)).toEqual(['a.mp4']);
    runs['a.mp4']!.progress(.5);
    expect(a.job.onProgress).toHaveBeenLastCalledWith(.5);
    runs['a.mp4']!.done({ note: 'n' });
    expect(await a.result).toEqual({ filename: 'a.mp4', note: 'n' });
    await settle();
    expect(b.job.onProgress).toHaveBeenLastCalledWith(0);
    runs['b.mp4']!.done();
    expect(await b.result).toEqual({ filename: 'b.mp4' });
  });

  it('holds the tab open only while something is still to be saved', async () => {
    const { runs, add } = setup();
    expect(asks()).toBe(false);
    const a = add('a.mp4');
    expect(asks()).toBe(true);
    runs['a.mp4']!.done();
    await a.result;
    await settle();
    expect(asks()).toBe(false);
  });

  it('shows the count on the button, but not for a save that is over at once', async () => {
    const { runs, add } = setup();
    const a = add('a.mp4');
    runs['a.mp4']!.done();
    await a.result;
    await settle();
    vi.advanceTimersByTime(500);
    expect(counts()).toEqual([]);
    add('b.mp4');
    add('c.mp4');
    vi.advanceTimersByTime(500);
    expect(counts()).toEqual([2]);
    runs['b.mp4']!.done();
    await settle();
    vi.advanceTimersByTime(500);
    expect(counts()).toEqual([2, 1]);
  });

  it('a save set aside that fails stays, can be tried again, and is told apart from work', async () => {
    const { queue, runs, add, panel } = setup();
    const sizes: number[] = [];
    queue.onSize = (n) => sizes.push(n);
    const a = add('a.mp4');
    const p = panel();
    runs['a.mp4']!.fail(new ClipError('network'));
    expect(await a.result).toBe('network');
    await settle();
    expect(p.last().rows).toMatchObject([{ name: 'a.mp4', state: 'failed', error: 'network' }]);
    expect(sizes.at(-1)).toBe(-1);
    expect(asks()).toBe(false);
    p.ask({ do: 'retry', id: p.last().rows[0]!.id });
    expect(p.states()).toEqual(['saving']);
    expect(p.last().rows[0]).not.toHaveProperty('error');
    expect(asks()).toBe(true);
    runs['a.mp4']!.done({ confirmed: true });
    await settle();
    expect(p.last().rows).toMatchObject([{ state: 'saved', confirmed: true }]);
    expect(sizes.at(-1)).toBe(0);
  });

  it('a failure is told at once, also while another save goes on', async () => {
    const { queue, runs, add } = setup();
    const sizes: number[] = [];
    queue.onSize = (n) => sizes.push(n);
    add('a.mp4');
    add('b.mp4');
    expect(sizes.at(-1)).toBe(2);
    runs['a.mp4']!.fail(new ClipError('network'));
    await settle();
    expect(sizes.at(-1)).toBe(-1);
    runs['b.mp4']!.done();
    await settle();
    expect(sizes.at(-1)).toBe(-1);
  });

  it('a failure the bar shows is not listed a second time', async () => {
    const { runs, add, panel } = setup();
    const a = add('a.mp4', true);
    const p = panel();
    runs['a.mp4']!.fail(new ClipError('cors'));
    expect(await a.result).toBe('cors');
    await settle();
    expect(p.last().rows).toEqual([]);
  });

  it('cancels one that runs, one that waits, or all of them', async () => {
    const { runs, add, panel } = setup();
    const a = add('a.mp4'), b = add('b.mp4'), c = add('c.mp4'), d = add('d.mp4');
    const p = panel();
    p.ask({ do: 'remove', id: p.last().rows[1]!.id });
    expect(await b.result).toBe('cancelled');
    p.ask({ do: 'remove', id: p.last().rows[0]!.id });
    expect(runs['a.mp4']!.signal.aborted).toBe(true);
    expect(await a.result).toBe('cancelled');
    await settle();
    expect(p.last().rows.map((r) => [r.name, r.state])).toEqual([['c.mp4', 'saving'], ['d.mp4', 'waiting']]);
    p.ask({ do: 'clear' });
    expect(await d.result).toBe('cancelled');
    expect(await c.result).toBe('cancelled');
    await settle();
    expect(runs).not.toHaveProperty('d.mp4');
    expect(asks()).toBe(false);
  });

  it('the bar\'s own Cancel ends a save that still waits', async () => {
    const { runs, add } = setup();
    const a = add('a.mp4', true), b = add('b.mp4', true);
    b.ctrl.abort();
    expect(await b.result).toBe('cancelled');
    runs['a.mp4']!.done();
    await a.result;
    await settle();
    expect(runs).not.toHaveProperty('b.mp4');
  });

  it('says how long is left once it can tell', () => {
    const { runs, add, panel } = setup();
    add('a.mp4');
    add('b.mp4');
    const p = panel();
    expect(p.last().left).toBeUndefined();
    vi.advanceTimersByTime(2000);
    runs['a.mp4']!.progress(.5);
    // Half of ten seconds took two: two more for this one and four for the next.
    expect(p.last().left).toBeCloseTo(6);
  });

  it('starts a new list once everything is saved, and forgets a closed panel', async () => {
    const { runs, add, panel } = setup();
    const a = add('a.mp4');
    const p = panel();
    runs['a.mp4']!.done();
    await a.result;
    await settle();
    expect(p.states()).toEqual(['saved']);
    p.leave();
    const n = p.views.length;
    add('b.mp4');
    expect(p.views).toHaveLength(n);
    expect(panel().last().rows.map((r) => r.name)).toEqual(['b.mp4']);
  });

  describe('what a file holds besides the section', () => {
    const card = () => document.querySelector('momentsnip-note');

    it('stays on the page, the button and the list after the bar let the save go', async () => {
      const { runs, add, panel } = setup();
      const a = add('a.mp4');
      const p = panel();
      runs['a.mp4']!.done({ note: '1 s stays hidden' });
      await a.result;
      await settle();
      vi.advanceTimersByTime(400);
      expect(p.last().rows).toMatchObject([{ name: 'a.mp4', state: 'saved', note: '1 s stays hidden' }]);
      expect(panel().last().rows).toHaveLength(1);
      expect(counts()).toEqual([1]);
      expect(card()).not.toBeNull();
      // Closing the tab loses no clip any more.
      expect(asks()).toBe(false);
      p.ask({ do: 'remove', id: p.last().rows[0]!.id });
      vi.advanceTimersByTime(400);
      expect(panel().last().rows).toEqual([]);
      expect(counts()).toEqual([1, 0]);
      expect(card()).toBeNull();
    });

    it('is kept for each clip while others are saved and cancelled', async () => {
      const { runs, add, panel } = setup();
      const a = add('a.mp4'), b = add('b.mp4'), c = add('c.mp4'), d = add('d.mp4');
      runs['a.mp4']!.done({ note: 'one' });
      await a.result;
      await settle();
      runs['b.mp4']!.done({ note: 'two' });
      await b.result;
      await settle();
      runs['c.mp4']!.done();
      await c.result;
      await settle();
      const p = panel();
      p.ask({ do: 'clear' });
      expect(await d.result).toBe('cancelled');
      await settle();
      const rows = panel().last().rows;
      expect(rows.map((r) => [r.name, r.note])).toEqual([['a.mp4', 'one'], ['b.mp4', 'two']]);
      p.ask({ do: 'remove', id: rows[0]!.id });
      expect(panel().last().rows.map((r) => r.note)).toEqual(['two']);
      p.ask({ do: 'remove', id: rows[1]!.id });
      expect(card()).toBeNull();
    });

    it('is kept for a save that worked on the second try', async () => {
      const { runs, add, panel } = setup();
      const a = add('a.mp4');
      runs['a.mp4']!.fail(new ClipError('network'));
      expect(await a.result).toBe('network');
      await settle();
      const p = panel();
      p.ask({ do: 'retry', id: p.last().rows[0]!.id });
      runs['a.mp4']!.done({ note: 'one' });
      await settle();
      expect(p.last().rows).toMatchObject([{ state: 'saved', note: 'one' }]);
      p.ask({ do: 'remove', id: p.last().rows[0]!.id });
    });

    it('is not said twice: the bar says it for the save it still shows', async () => {
      const { runs, add, panel } = setup();
      const a = add('a.mp4', true);
      runs['a.mp4']!.done({ note: 'one' });
      expect(await a.result).toMatchObject({ filename: 'a.mp4', note: 'one' });
      await settle();
      expect(panel().last().rows).toEqual([]);
      expect(card()).toBeNull();
    });

    /** A save that ended while the bar still showed it, with something to say. */
    const shown = async (now = false) => {
      const all = setup();
      const { job, result } = all.add('a.mp4', true, now);
      all.runs['a.mp4']!.done({ note: 'one' });
      const saved = (await result) as Saved;
      await settle();
      expect(card()).toBeNull();
      return { ...all, job, saved };
    };

    it.each([false, true])('is kept, once, when the page ends the bar that said it (beside the line: %s)', async (now) => {
      const { panel, saved } = await shown(now);
      // However long the bar has been up: a page that takes the player away tells nobody anything.
      vi.advanceTimersByTime(60_000);
      saved.keep!();
      saved.keep!();
      vi.advanceTimersByTime(400);
      expect(card()).not.toBeNull();
      expect(counts()).toEqual([1]);
      const p = panel();
      expect(p.last().rows).toMatchObject([{ name: 'a.mp4', seconds: 10, state: 'saved', note: 'one' }]);
      p.ask({ do: 'remove', id: p.last().rows[0]!.id });
      expect(card()).toBeNull();
      saved.keep!();
      expect(card()).toBeNull();
    });

    it('closing the bar dismisses it only once there was time to read it', async () => {
      const quick = await shown();
      vi.advanceTimersByTime(1400);
      quick.saved.keep!(true);
      expect(card()).not.toBeNull();
      quick.panel().ask({ do: 'remove', id: quick.panel().last().rows[0]!.id });
      expect(card()).toBeNull();

      const read = await shown();
      vi.advanceTimersByTime(1600);
      read.saved.keep!(true);
      expect(card()).toBeNull();
    });
  });

  it('a live save does not wait, is not in the list, and has nothing to keep without a note', async () => {
    const { runs, add, panel } = setup();
    add('a.mp4');
    const live = add('live.mp4', true, true);
    expect(Object.keys(runs)).toEqual(['a.mp4', 'live.mp4']);
    expect(panel().last().rows.map((r) => r.name)).toEqual(['a.mp4']);
    runs['live.mp4']!.done();
    expect(await live.result).toEqual({ filename: 'live.mp4' });
  });

  it('ignores ports that are not the panel and ids it does not know', () => {
    const { add, panel } = setup();
    add('a.mp4');
    const post = vi.fn();
    connect!({ name: 'other', postMessage: post });
    expect(post).not.toHaveBeenCalled();
    const p = panel();
    p.ask({ do: 'remove', id: 'nope' });
    expect(p.states()).toEqual(['saving']);
  });
});
