// "Work on all sites" (dist/e2e-power): a media response of the previous page that arrives after the
// next page loaded cannot be verified in its original document and is discarded.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { modeChip } from '../helpers/bar';
import { activate, bar, launchWithExtension, saveButton, type ExtensionSession } from '../helpers/extension';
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

  // Confirm that the old request received a response after navigation.
  proxy.hold(false);
  await expect.poll(() => proxy.requests.find((r) => r.path === '/media/faststart.mp4')?.status).toBe(200);

  // The page asks the worker for its sources (pc/registry-get with its own document): the old MP4 is not one.
  expect(await activate({ worker: session.worker }, page)).toEqual({ ok: true });
  // Save waits for that detection to finish, then says there is nothing to copy: a copy would fetch the old page's MP4.
  await saveButton(page).click();
  await expect(page.locator('momentsnip-bar #pc-msg')).toContainText("can't find a file to copy", { timeout: 30_000 });
  await expect(bar(page)).toHaveAttribute('data-kind', 'notice');
  await expect(modeChip(page).locator('.chip')).toHaveCount(0);
  expect(JSON.stringify(await registryMirror(session.worker))).not.toContain(late);
  expect(proxy.requests.filter((r) => r.path === '/media/faststart.mp4')).toHaveLength(1);
});
