// REQUIREMENTS §10 check 1 (R6): a fresh default install injects nothing into pages it was never invoked on.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, handles, launchWithExtension, saveButton, waitForBarKind, type ExtensionSession } from '../helpers/extension';
import { momentsnipNodes } from '../helpers/bar';

const PAGES = [
  'mp4.html',
  'hls.html',
  'two-videos.html',
  'mp4-moov-end.html',
  'blob-only.html',
  'drm.html',
  'tiny.html',
  'hostile-css.html',
  'iframe.html',
  'live.html',
  'dash.html',
  'crossorigin-mp4.html',
];

let server: FixtureServer;
let session: ExtensionSession;

test.beforeAll(async () => {
  server = await startFixtureServer();
  session = await launchWithExtension('e2e');
});
test.afterAll(async () => {
  await session?.close();
  await server?.close();
});

test('opening ordinary pages without invoking Momentsnip adds nothing to them', async () => {
  // Nothing is declared or registered to run on pages.
  const setup = await session.worker.evaluate(async () => ({
    declared: chrome.runtime.getManifest().content_scripts ?? [],
    registered: (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id),
    webAccessible: chrome.runtime.getManifest().web_accessible_resources ?? [],
  }));
  expect(setup).toEqual({ declared: [], registered: [], webAccessible: [] });

  for (const name of PAGES) {
    const page = await session.context.newPage();
    await page.goto(`${server.url}/pages/${name}`);
    await page.waitForLoadState('load');
    await page.locator('video, iframe').first().waitFor({ state: 'attached' });

    // No Momentsnip element anywhere, and nothing loaded from the extension, in the page or any of its frames.
    for (const frame of page.frames()) {
      const where = `${name} ${frame.url()}`;
      expect(await momentsnipNodes(frame), where).toBe(0);
      const extResources = await frame.evaluate(() =>
        performance.getEntriesByType('resource').filter((e) => e.name.startsWith('chrome-extension:')).length,
      );
      expect(extResources, where).toBe(0);
    }

    // The extension's isolated world in each frame of this tab has never seen picker.js or engine.js. The e2e
    // build has host access to the fixture host, so the worker can look; a store install could not even do that.
    const seen = await session.worker.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
      if (tab?.id === undefined) throw new Error(`no tab for ${url}`);
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: () => ({
          picker: (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('momentsnip.picker')] === true,
          engine: '__momentsnipEngine' in globalThis,
        }),
      });
      return results.map((r) => r.result);
    }, page.url());
    expect(seen.length, name).toBeGreaterThan(0);
    expect(seen, name).toEqual(seen.map(() => ({ picker: false, engine: false })));
    await page.close();
  }

  // Still nothing registered after all those navigations.
  expect(await session.worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length)).toBe(0);
});

test('the first bar shows its controls and says what to do, until a clip was saved', async () => {
  const fresh = await launchWithExtension('e2e', { firstUse: true });
  try {
    const page = await fresh.context.newPage();
    await page.goto(`${server.url}/pages/mp4.html`);
    await page.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 1);
    const resting = page.locator('momentsnip-bar section.bar.slim');
    const steps = page.locator('momentsnip-bar .msg').filter({ hasText: 'Drag' });

    await activate(fresh, page);
    await waitForBarKind(page, 'ready', 30_000, true);
    await expect(resting).toHaveCount(0);
    await expect(steps).toBeVisible();
    await expect(handles(page).first()).toBeVisible();

    const download = page.waitForEvent('download');
    await saveButton(page).click();
    await (await download).delete();
    await waitForBarKind(page, 'saved');
    await expect(steps).toHaveCount(0);

    // The next visit starts at rest.
    await page.reload();
    await page.waitForFunction(() => (document.querySelector('video')?.readyState ?? 0) >= 1);
    await activate(fresh, page);
    await waitForBarKind(page, 'ready', 30_000, true);
    await expect(resting).toHaveCount(1);
    await expect(steps).toHaveCount(0);
  } finally {
    await fresh.close();
  }
});
