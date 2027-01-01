// Chrome Options runs as a top-level extension tab. This build requires all-site access.
// Exercise refusal to remove required permissions and Chrome's separate site-access setting.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { launchWithExtension, waitForVideo, type ExtensionSession } from '../helpers/extension';
import {
  activeTabIdOf,
  FrameProbe,
  powerReady,
  registeredScripts,
  registryMirror,
  registryOf,
  requestListenerAttached,
  tabIdOf,
} from '../helpers/power';

let server: FixtureServer;
let session: ExtensionSession;

test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e-power');
  await powerReady(session.worker);
});
test.afterEach(async () => {
  await session?.close();
});

async function openPopup(): Promise<Page> {
  const popup = await session.context.newPage();
  await popup.goto(`chrome-extension://${session.extensionId}/popup/popup.html`);
  await popup.locator('body[data-ready]').waitFor({ state: 'attached' });
  return popup;
}

const allSitesSwitch = (popup: Page) => popup.getByRole('switch', { name: 'Work on all sites' });

/** Chrome's per-extension "Site access" setting, as chrome://extensions changes it. */
async function setSiteAccess(access: 'ON_CLICK' | 'ON_ALL_SITES'): Promise<void> {
  const page = await session.context.newPage();
  await page.goto(`chrome://extensions/?id=${session.extensionId}`);
  await page.evaluate(
    ({ id, access }) =>
      (chrome as unknown as { developerPrivate: { updateExtensionConfiguration(u: object): Promise<void> } }).developerPrivate
        .updateExtensionConfiguration({ extensionId: id, hostAccess: access }),
    { id: session.extensionId, access },
  );
  await page.close();
}

test('the settings tab shows "Work on all sites" on, and a refused removal leaves it on and says so', async () => {
  const popup = await openPopup();
  await expect(allSitesSwitch(popup)).toHaveAttribute('aria-checked', 'true');
  await expect(popup.locator('#all-summary')).toBeVisible();
  // One line on the page; what Chrome will ask is one press away.
  await expect(popup.locator('#all-hint')).toBeHidden();
  await popup.getByText('What Chrome asks for').click();
  await expect(popup.locator('#all-hint')).toContainText('If Fast copy is missing, restart Chrome.');
  await expect(popup.locator('#all-hint')).toContainText('With hover on, it notes video addresses in this browser');
  await expect(popup.locator('#all-hint')).toContainText('until you turn this off');
  await expect(popup.locator('#hover')).toBeVisible();
  await expect(popup.locator('#all-hint')).toBeVisible();

  // The switch’s Off path calls chrome.permissions.remove with exactly these; required ones are refused here.
  const removed = await popup.evaluate(() =>
    chrome.permissions.remove({ origins: ['<all_urls>'], permissions: ['downloads'] }).then(
      (r) => `removed: ${r}`,
      (e: Error) => `refused: ${e.message}`,
    ),
  );
  expect(removed).toBe('refused: You cannot remove required permissions.');

  expect(await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'pc/power-changed' }))).toEqual({ allSites: true });
  await allSitesSwitch(popup).click();
  await expect(popup.locator('#all-msg')).toHaveText("Couldn't turn it off. Try again.");
  await expect(allSitesSwitch(popup)).toHaveAttribute('aria-checked', 'true');
  expect((await registeredScripts(session.worker)).map((s) => s.id)).toEqual(['pc-boot']);
  expect(await requestListenerAttached(session.worker)).toBe(true);
});

test('when the all-sites grant is revoked the worker unregisters boot.js, detaches and forgets; granting it again restores both', async () => {
  // Something in the registry to forget.
  const hls = await session.context.newPage();
  await hls.goto(`${server.url}/pages/hls.html`);
  await waitForVideo(hls);
  const tabId = await tabIdOf(session.worker, hls.url());
  await expect.poll(async () => (await registryOf(session.worker, tabId, 0)).length).toBeGreaterThan(0);
  expect(await requestListenerAttached(session.worker)).toBe(true);

  await setSiteAccess('ON_CLICK');
  const options = await openPopup();
  expect(await options.evaluate(() => chrome.runtime.sendMessage({ type: 'pc/power-changed' }))).toEqual({ allSites: false });
  await options.close();

  await expect.poll(() => registeredScripts(session.worker)).toEqual([]);
  await expect.poll(() => requestListenerAttached(session.worker)).toBe(false);
  expect(await registryOf(session.worker, tabId, 0)).toEqual([]);
  await expect.poll(() => registryMirror(session.worker)).toEqual([]);
  // The page loaded before the revoke still runs its boot.js: resting on its video shows no pill now.
  // A negative check: wait past the 300 ms rest and the worker's answer, then look.
  await hls.bringToFront();
  await hls.locator('video').hover();
  await hls.waitForTimeout(1000);
  await expect(hls.locator('momentsnip-pill')).toHaveCount(0);
  // Opened now, the popup reads the worker's answer and shows the switch off.
  const popup = await openPopup();
  await expect(allSitesSwitch(popup)).toHaveAttribute('aria-checked', 'false');

  // A page loaded now gets no boot.js, and its media is not recorded.
  const page = await session.context.newPage();
  const probe = await FrameProbe.attach(session.context, page);
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  expect(probe.scriptUrls(`chrome-extension://${session.extensionId}/`)).toEqual([]);
  expect(await registryOf(session.worker, await activeTabIdOf(session.worker, page), 0)).toEqual([]);
  await probe.detach();

  // Granted again (permissions.onAdded): registered and listening, and the settings tab shows it on.
  await setSiteAccess('ON_ALL_SITES');
  await expect.poll(async () => (await registeredScripts(session.worker)).map((s) => s.id)).toEqual(['pc-boot']);
  await expect.poll(() => requestListenerAttached(session.worker)).toBe(true);
  await popup.reload();
  await popup.locator('body[data-ready]').waitFor({ state: 'attached' });
  await expect(allSitesSwitch(popup)).toHaveAttribute('aria-checked', 'true');
});
