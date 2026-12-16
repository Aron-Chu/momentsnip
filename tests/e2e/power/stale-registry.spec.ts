// "Work on all sites" (dist/e2e-power): a media response of the previous page that arrives after the
// next page loaded is stored, but the next page is never offered it.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { modeChip } from '../helpers/bar';
import { activate, bar, launchWithExtension, saveButton, waitForBarKind, type ExtensionSession } from '../helpers/extension';
import { powerReady, registryMirror, registryOf, tabIdOf } from '../helpers/power';
import { startLoggingProxy, type LoggingProxy } from '../helpers/proxy';

let server: FixtureServer;
let proxy: LoggingProxy;
let session: ExtensionSession | null = null;

test.beforeAll(async () => {
  server = await startFixtureServer();
  proxy = await startLoggingProxy(server.url);
});
test.afterAll(async () => {
  await proxy?.close();
  await server?.close();
});
test.afterEach(async () => {
  proxy.hold(false);
  await session?.close();
  session = null;
});

test('an MP4 the previous page fetched with keepalive, answered after the next page loaded, is not that page\'s source', async () => {
  session = await launchWithExtension('e2e-power');
  await powerReady(session.worker);
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/blank.html`);
  const tabId = await tabIdOf(session.worker, page.url());

  // The first page starts a fetch that outlives it; the proxy holds it until the next page has loaded.
  proxy.hold(true);
  const late = `${proxy.url}/media/faststart.mp4`;
  await page.evaluate((url) => void fetch(url, { keepalive: true }).catch(() => undefined), late);
  await expect.poll(() => proxy.requests.filter((r) => r.path === '/media/faststart.mp4' && r.state === 'held').length).toBe(1);

  // The next page in the same tab plays from MediaSource (blob:) with extension-less URLs: nothing to copy.
  await page.goto(`${server.url}/pages/blob-only.html`);
  await expect(page.locator('video')).toHaveAttribute('data-blob-only', 'ready', { timeout: 30_000 });
  await expect.poll(() => registryOf(session!.worker, tabId, 0)).toEqual([]);

  // Chrome reports the late response for the same tab and frame 0, after the load cleared them.
  proxy.hold(false);
  await expect
    .poll(async () => (await registryMirror(session!.worker)).find(([t]) => t === tabId)?.[1].find(([f]) => f === 0)?.[1])
    .toEqual([expect.objectContaining({ url: late, documentId: expect.stringMatching(/^[0-9A-F]{32}$/) })]);

  // The page asks the worker for its sources (pc/registry-get with its own document): the old MP4 is not one.
  expect(await activate({ worker: session.worker }, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  // Save waits for that detection to finish, then records: a fast copy would fetch the old page's MP4.
  await saveButton(page).click();
  await expect(bar(page)).toHaveAttribute('data-kind', 'recording', { timeout: 30_000 });
  await expect(modeChip(page).locator('.chip')).toHaveAttribute('data-mode', 'record');
  expect(proxy.requests.filter((r) => r.path === '/media/faststart.mp4')).toHaveLength(1);
});
