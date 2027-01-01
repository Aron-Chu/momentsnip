// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const load = async (count: number, listed: string[] = []): Promise<{ gaps(): boolean; limit: ReturnType<typeof vi.fn> }> => {
  const limit = vi.fn();
  vi.stubGlobal('performance', {
    getEntriesByType: () => Array.from({ length: count }),
    getEntriesByName: (n: string) => listed.filter((u) => u === n),
    setResourceTimingBufferSize: limit,
  });
  vi.resetModules();
  return { ...(await import('../../src/engine/requests')), limit };
};

afterEach(() => {
  vi.unstubAllGlobals();
  document.head.innerHTML = '';
});

describe("the page's list of requests", () => {
  it('is trusted while it has room, and gets more', async () => {
    const { gaps, limit } = await load(249);
    expect(gaps()).toBe(false);
    expect(limit.mock.calls[0]![0]).toBeGreaterThan(5000);
  });

  it('is not trusted once it was full before the bar opened', async () => {
    expect((await load(250)).gaps()).toBe(true);
    expect((await load(500)).gaps()).toBe(true);
    // More than the usual limit, and not at a round one: the page made room itself.
    expect((await load(317)).gaps()).toBe(false);
  });

  it('is not trusted once the page cleared it', async () => {
    document.head.innerHTML = '<script type="off" src="https://site.test/app.js"></script>';
    expect((await load(3)).gaps()).toBe(true);
    expect((await load(3, ['https://site.test/app.js'])).gaps()).toBe(false);
  });
});
