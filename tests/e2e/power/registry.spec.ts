// "Work on all sites" (dist/e2e-power): the worker's webRequest media registry, and a worker restart.
import { expect, test, type Page, type Worker } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { modeChip } from '../helpers/bar';
import { probeFile } from '../helpers/media';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import {
  powerReady,
  registeredScripts,
  mirrorTabIds,
  registryMirror,
  registryOf,
  requestListenerAttached,
  stopExtensionWorker,
  tabIdOf,
} from '../helpers/power';

let server: FixtureServer;
let session: ExtensionSession | null = null;

test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server?.close();
});
test.afterEach(async () => {
  await session?.close();
  session = null;
});

const playlist = (): string => `${server.url}/media/hls-fmp4/index.m3u8`;

/**
 * Empties the page's Resource Timing buffer and keeps it empty, so the only way Momentsnip can still
 * find the playlist behind this MSE (blob:) player is the worker's registry.
 */
async function hideResourceTiming(page: Page): Promise<void> {
  await page.evaluate(() => {
    performance.setResourceTimingBufferSize(0);
    performance.clearResourceTimings();
  });
  expect(await page.evaluate(() => performance.getEntriesByType('resource').length)).toBe(0);
}

async function openHls(s: ExtensionSession): Promise<{ page: Page; tabId: number }> {
  const page = await s.context.newPage();
  await page.goto(`${server.url}/pages/hls.html`);
  await waitForVideo(page);
  return { page, tabId: await tabIdOf(s.worker, page.url()) };
}

async function activateWith(worker: Worker, page: Page): Promise<void> {
  expect(await activate({ worker }, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
}

test('the registry holds the .m3u8 for that tab and frame, detection uses it, and it is cleared on navigation and close', async () => {
  session = await launchWithExtension('e2e-power');
  await powerReady(session.worker);
  const { page, tabId } = await openHls(session);

  await expect.poll(async () => (await registryOf(session!.worker, tabId, 0))[0]).toMatchObject({
    url: playlist(),
    kind: 'hls',
    from: 'registry',
  });
  // Per frame: nothing is filed under another frame of this tab.
  expect(await registryOf(session.worker, tabId, 1)).toEqual([]);

  await hideResourceTiming(page);
  await activateWith(session.worker, page);
  // Fast copy of the HLS stream, which the page itself no longer reveals.
  await expect(modeChip(page).locator('.chip')).toHaveAttribute('data-mode', 'fast');
  await expect(modeChip(page)).toContainText('HLS');
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const info = probeFile(await (await download).path());
  expect(info.video).toBeTruthy();
  expect(info.duration).toBeGreaterThan(29);
  expect(info.duration).toBeLessThan(31.5);

  // Another page in the same tab: the playlist is gone, and the new page's media is what the tab holds.
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  await expect.poll(async () => (await registryOf(session!.worker, tabId, 0)).map((c) => c.url)).toEqual([
    `${server.url}/media/faststart.mp4`,
  ]);

  // Closing the tab drops everything it held, in memory and in the session mirror.
  await page.close();
  await expect.poll(() => registryOf(session!.worker, tabId, 0)).toEqual([]);
  await expect.poll(() => mirrorTabIds(session!.worker)).not.toContain(tabId);
});

test('control: without "Work on all sites" the same hidden playlist cannot be found, so the bar records', async () => {
  session = await launchWithExtension('e2e');
  const { page } = await openHls(session);
  await hideResourceTiming(page);
  await activateWith(session.worker, page);
  await expect(modeChip(page).locator('.chip')).toHaveAttribute('data-mode', 'record');
});

test('after the service worker is stopped, the registry and the boot.js registration survive', async () => {
  session = await launchWithExtension('e2e-power');
  await powerReady(session.worker);
  const { page, tabId } = await openHls(session);
  await expect.poll(async () => (await registryOf(session!.worker, tabId, 0))[0]?.url).toBe(playlist());
  await expect.poll(async () => JSON.stringify(await registryMirror(session!.worker))).toContain(playlist());

  const popup = await session.context.newPage();
  await popup.goto(`chrome-extension://${session.extensionId}/popup/popup.html`);
  const worker = session.worker;
  await worker.evaluate(() => ((globalThis as Record<string, unknown>).__pcBeforeStop = true));
  server.resetLog();
  await stopExtensionWorker(popup, session.extensionId);

  // Reopening the popup wakes the worker (it asks for pc/status); nothing touches the HLS tab.
  await popup.reload();
  await popup.locator('body[data-ready]').waitFor({ state: 'attached' });
  // A new instance: what the old one held in memory is gone.
  expect(await worker.evaluate(() => (globalThis as Record<string, unknown>).__pcBeforeStop)).toBeUndefined();

  expect((await registryOf(worker, tabId, 0))[0]).toMatchObject({ url: playlist(), kind: 'hls' });
  expect(server.requests.filter((r) => r.path.endsWith('.m3u8'))).toEqual([]);
  expect((await registeredScripts(worker)).map((s) => s.id)).toEqual(['pc-boot']);
  expect(await requestListenerAttached(worker)).toBe(true);

  // And it still works end to end from the restored registry.
  await popup.close();
  await hideResourceTiming(page);
  await activateWith(worker, page);
  await expect(modeChip(page).locator('.chip')).toHaveAttribute('data-mode', 'fast');
  await expect(modeChip(page)).toContainText('HLS');
});

test('an extension-less MP4 played by the <video> element is found through the registry by its Content-Type, with no probe', async () => {
  session = await launchWithExtension('e2e-power');
  await powerReady(session.worker);
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/noext-mp4.html`);
  await waitForVideo(page);
  const tabId = await tabIdOf(session.worker, page.url());
  const src = `${server.url}/plain/faststart?sig=abc123`;

  await expect.poll(async () => (await registryOf(session!.worker, tabId, 0)).find((c) => c.url === src)).toMatchObject({
    url: src,
    kind: 'mp4',
    from: 'registry',
  });
  server.resetLog();
  await activateWith(session.worker, page);
  await expect(modeChip(page).locator('.chip')).toHaveAttribute('data-mode', 'fast');
  await expect(modeChip(page)).toContainText('Fast copy');
  // The registry already said what it is: the page sent no HEAD or 1-byte probe. Detection awaits its probes
  // before the bar is ready, and the server logs a request as it arrives, so no wait is needed here.
  const probes = server.requests.filter((r) => r.method === 'HEAD' || r.range === 'bytes=0-0');
  expect(probes).toEqual([]);
});
