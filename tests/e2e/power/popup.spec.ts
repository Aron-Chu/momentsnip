// "Work on all sites" (dist/e2e-power): the popup switch, and what the worker does when the grant goes away.
//
// What automation cannot drive: Chrome's permission prompt. Turning the switch ON in a store build calls
// chrome.permissions.request, whose prompt Playwright cannot answer; and in this build the three permissions
// are required (pre-granted), so chrome.permissions.remove refuses them. The revoke below therefore goes
// through Chrome's own "Site access" setting (chrome://extensions, via its developerPrivate API), which fires
// the same chrome.permissions.onRemoved/onAdded events the worker listens to, and then sends the popup's own
// follow-up message (pc/power-changed) from the real toolbar popup. The prompt and a real optional-permission
// removal from the popup stay manual checks.
//
// popup.html opened in a tab is used for what a user sees (roles, names, text); messages from such a tab
// carry sender.tab and the worker rightly refuses popup-only messages from it, so the messaging runs in the
// real popup (chrome.action.openPopup).
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { launchWithExtension, waitForVideo, type ExtensionSession } from '../helpers/extension';
import {
  activeTabIdOf,
  FrameProbe,
  openActionPopup,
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

test('the popup shows "Work on all sites" on, and a refused removal leaves it on and says so', async () => {
  const popup = await openPopup();
  await expect(allSitesSwitch(popup)).toHaveAttribute('aria-checked', 'true');

  // The popup's Off path calls chrome.permissions.remove with exactly these; required ones are refused here.
  const removed = await popup.evaluate(() =>
    chrome.permissions.remove({ origins: ['<all_urls>'], permissions: ['webRequest', 'downloads'] }).then(
      (r) => `removed: ${r}`,
      (e: Error) => `refused: ${e.message}`,
    ),
  );
  expect(removed).toBe('refused: You cannot remove required permissions.');

  // The real popup: the switch is on; turning it off is refused by Chrome, the worker confirms all-sites is
  // still on, so the switch stays on and the reason is shown.
  const real = await openActionPopup(session.context, session.worker, session.extensionId);
  try {
    await expect.poll(() => real.evaluate("document.body.hasAttribute('data-ready')")).toBe(true);
    expect(await real.evaluate("document.getElementById('all').getAttribute('aria-checked')")).toBe('true');
    await real.evaluate("document.getElementById('all').click()");
    await expect.poll(() => real.evaluate("document.getElementById('all-msg').textContent")).toBe("Couldn't turn it off. Try again.");
    expect(await real.evaluate("document.getElementById('all').getAttribute('aria-checked')")).toBe('true');
    expect(await real.evaluate("chrome.runtime.sendMessage({ type: 'pc/power-changed' })")).toEqual({ allSites: true });
  } finally {
    await real.close();
  }
  // The same sentence and state in the tab copy, read the way assistive technology sees it.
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
  const real = await openActionPopup(session.context, session.worker, session.extensionId);
  try {
    expect(await real.evaluate("chrome.runtime.sendMessage({ type: 'pc/power-changed' })")).toEqual({ allSites: false });
  } finally {
    await real.close();
  }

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

  // Granted again (permissions.onAdded): registered and listening, and the popup shows it on.
  await setSiteAccess('ON_ALL_SITES');
  await expect.poll(async () => (await registeredScripts(session.worker)).map((s) => s.id)).toEqual(['pc-boot']);
  await expect.poll(() => requestListenerAttached(session.worker)).toBe(true);
  await popup.reload();
  await popup.locator('body[data-ready]').waitFor({ state: 'attached' });
  await expect(allSitesSwitch(popup)).toHaveAttribute('aria-checked', 'true');
});
