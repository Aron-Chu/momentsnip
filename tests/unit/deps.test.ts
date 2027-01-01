import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClipError, ENGINE_GLOBAL } from '../../src/shared/contracts';
import { chromeDeps } from '../../src/content/deps';

const g = globalThis as { chrome?: unknown };

async function engineError(): Promise<ClipError> {
  const err = await chromeDeps()
    .getEngine()
    .then(
      () => null,
      (e: unknown) => e,
    );
  expect(err).toBeInstanceOf(ClipError);
  return err as ClipError;
}

afterEach(() => {
  delete g.chrome;
});

describe('chromeDeps: whether the browser took the file', () => {
  /** `answers` are what Chrome says, one a look. Without all sites on it cannot be asked, and answers yes. */
  async function save(...answers: (boolean | null)[]) {
    vi.useFakeTimers();
    const asked: string[] = [];
    g.chrome = {
      runtime: {
        id: 'ext',
        sendMessage: async (m: { type: string; url?: string }) => {
          if (m.type !== 'pc/landed') return { ok: true };
          asked.push(m.url!);
          const ok = answers.length > 1 ? answers.shift() : answers[0];
          return ok === null ? undefined : { ok };
        },
      },
    };
    (globalThis as Record<string, unknown>)[ENGINE_GLOBAL] = { save: async () => 'blob:https://site.test/1' };
    try {
      const done = chromeDeps().saveBlob(new Blob(['x']), 'clip.mp4').then(() => 'saved', (e: ClipError) => e);
      await vi.advanceTimersByTimeAsync(5000);
      return { result: await done, asked };
    } finally {
      vi.useRealTimers();
      delete (globalThis as Record<string, unknown>)[ENGINE_GLOBAL];
    }
  }

  it('is done at the first look that finds the download', async () => {
    expect(await save(true)).toEqual({ result: 'saved', asked: ['blob:https://site.test/1'] });
    expect(await save(false, false, true)).toMatchObject({ result: 'saved', asked: { length: 3 } });
  });

  it('says that nothing was saved when the download never starts', async () => {
    const { result, asked } = await save(false);
    expect(result).toBeInstanceOf(ClipError);
    expect((result as ClipError).message).toBe("The browser didn't start the download, so nothing was saved.");
    expect(asked).toHaveLength(4);
  });

  it('does not call a clip lost when the worker cannot answer', async () => {
    expect((await save(null)).result).toBe('saved');
  });
});

describe('chromeDeps: a lost extension (#20)', () => {
  it("rejects with 'stale' when the extension context is gone (updated or reloaded under the page)", async () => {
    g.chrome = {
      runtime: {
        id: undefined,
        sendMessage: () => {
          throw new Error('Extension context invalidated.');
        },
      },
    };
    const err = await engineError();
    expect(err.code).toBe('stale');
    // chrome.i18n is gone too: the notice is still the English sentence, not the key.
    expect(err.message).toBe('Momentsnip was updated or restarted. Reload this page to keep clipping.');
  });

  it("rejects with 'stale' when reading the extension id throws", async () => {
    g.chrome = {
      runtime: {
        get id(): string {
          throw new Error('Extension context invalidated.');
        },
        sendMessage: () => Promise.reject(new Error('Extension context invalidated.')),
      },
    };
    expect((await engineError()).code).toBe('stale');
  });

  it('a failed injection is retried on the same deps: the second call sends a new message and resolves', async () => {
    const engine = { name: 'engine' };
    let sent = 0;
    g.chrome = {
      runtime: {
        id: 'ext',
        sendMessage: () => {
          sent++;
          if (sent === 1) return Promise.reject(new Error('Could not establish connection.'));
          (globalThis as Record<string, unknown>)[ENGINE_GLOBAL] = engine;
          return Promise.resolve({ ok: true });
        },
      },
    };
    const deps = chromeDeps();
    try {
      await expect(deps.getEngine()).rejects.toBeInstanceOf(ClipError);
      await expect(deps.getEngine()).resolves.toBe(engine);
      expect(sent).toBe(2);
    } finally {
      delete (globalThis as Record<string, unknown>)[ENGINE_GLOBAL];
    }
  });

  it("rejects with 'unknown' when the extension is alive but did not answer", async () => {
    g.chrome = { runtime: { id: 'ext', sendMessage: () => Promise.reject(new Error('Could not establish connection.')) } };
    expect((await engineError()).code).toBe('unknown');
  });

  it("the extension-context copy also says 'stale' when the port cannot open on a lost context", async () => {
    g.chrome = {
      runtime: {
        id: undefined,
        connect: () => {
          throw new Error('Extension context invalidated.');
        },
      },
    };
    const err = await chromeDeps()
      .extClip({ url: 'https://cdn.test/a.mp4', kind: 'mp4', start: 0, end: 1 }, 'a.mp4', {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClipError);
    expect((err as ClipError).code).toBe('stale');
  });
});

describe('chromeDeps: the host checked against the blocked list (R8)', () => {
  const at = (href: string, ancestors: string[]): string => {
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('top', globalThis);
    vi.stubGlobal('origin', new URL(href).origin);
    vi.stubGlobal('location', { href, protocol: new URL(href).protocol, hostname: new URL(href).hostname, ancestorOrigins: ancestors });
    return chromeDeps().hostname();
  };
  afterEach(() => vi.unstubAllGlobals());

  it('a frame inside a blocked page answers with that page host, so an explicit start stops there too', () => {
    expect(at('http://player.test/embed', ['null'])).toBe('blocked.localhost');
    expect(at('http://player.test/embed', ['http://www.blocked.localhost'])).toBe('www.blocked.localhost');
    expect(at('http://player.test/embed', ['http://site.test', 'http://blocked.localhost:8080'])).toBe('blocked.localhost');
  });

  it('a top page, or a frame whose pages are all allowed, answers with its own host', () => {
    expect(at('file:///example.mp4', [])).toBe('');
    expect(at('http://site.test/watch', [])).toBe('site.test');
    expect(at('http://player.test/embed', ['http://site.test'])).toBe('player.test');
  });
});
