// Media the page cannot hand over (MSE from extension-less URLs, blob: only) cannot be copied. The bar says so
// before Save and after it, keeps the chosen times, saves nothing and never offers a recording.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { focusedInBar, message, modeChip, playerState, selectedRange } from '../helpers/bar';

let server: FixtureServer;
let session: ExtensionSession;

test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e');
});
test.afterEach(async () => {
  await session?.close();
});

const FOUND = { currentTime: 12.3, paused: true, volume: 0.4, muted: true, playbackRate: 1.5 };
const NOTHING =
  "Momentsnip can't find a file to copy for this video. Open settings, turn on Work on all sites, then reload this page.";

test('blob-only video: says that there is no file to copy, keeps the chosen times, saves nothing', async () => {
  const page = await session.context.newPage();
  let files = 0;
  page.on('download', () => { files++; });
  await page.goto(`${server.url}/pages/blob-only.html`);
  await expect(page.locator('video')).toHaveAttribute('data-blob-only', 'ready', { timeout: 30_000 });
  await waitForVideo(page);
  await page.evaluate((s) => {
    const v = document.querySelector('video')!;
    v.muted = s.muted;
    v.volume = s.volume;
    v.playbackRate = s.playbackRate;
    v.currentTime = s.currentTime;
  }, FOUND);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
  expect(await playerState(page)).toEqual(FOUND);

  // Said before Save, with no mode that promises a copy.
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText(NOTHING);
  await expect(modeChip(page).locator('.chip')).toHaveCount(0);
  await expect(page.locator('momentsnip-bar .acts button')).toHaveText(['Open settings', 'Try again']);
  // The bright button and the gear both lead to the page with the switch the message names.
  await expect(page.locator('momentsnip-bar .acts .primary')).toHaveText('Open settings');
  for (const way of ['.acts .primary', 'button.settings']) {
    const opened = session.context.waitForEvent('page');
    await page.locator('momentsnip-bar ' + way).click();
    const settings = await opened;
    await expect(settings.getByRole('switch', { name: 'Work on all sites' })).toBeInViewport();
    await settings.close();
    await page.bringToFront();
  }
  await page.locator('momentsnip-bar .h').first().focus();

  // A 4 s range from the keyboard: end handle to start + 1 s, then three 1 s steps.
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Home');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  const range = await selectedRange(page);
  expect(range.end - range.start).toBeCloseTo(4, 3);

  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText(NOTHING);
  expect(await selectedRange(page)).toEqual(range);
  await expect(page.locator('momentsnip-bar button', { hasText: /record/i })).toHaveCount(0);
  expect(files).toBe(0);

  // Closing the bar returns the player to how Momentsnip found it.
  await page.keyboard.press('Escape');
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  await expect.poll(() => playerState(page)).toEqual(FOUND);
});

test('a second player over an archive: Save waits for the main video, then saves the same range', async () => {
  const page = await session.context.newPage();
  let files = 0;
  page.on('download', () => { files++; });
  await page.goto(server.url + '/pages/mp4.html');
  await waitForVideo(page);
  await page.locator('main').evaluate(m => m.dataset.aTarget = 'video-ref');
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  const chosen = await selectedRange(page);
  await page.evaluate(async () => {
    const v = document.querySelector('video')!;
    v.pause();
    const overlay = document.createElement('div');
    overlay.dataset.aTarget = 'ax-overlay';
    const second = document.createElement('video');
    second.muted = true;
    second.src = '/media/faststart.mp4';
    overlay.append(second);
    v.parentElement!.append(overlay);
    await second.play();
  });
  await saveButton(page).click();
  await expect(message(page)).toContainText('Wait for the main video');
  expect(await selectedRange(page)).toEqual(chosen);
  expect(files).toBe(0);
  await page.evaluate(async () => {
    document.querySelector('[data-a-target="ax-overlay"]')!.remove();
    await document.querySelector('video')!.play();
  });
  await waitForBarKind(page, 'ready', 6000);
  expect(await selectedRange(page)).toEqual(chosen);
  await saveButton(page).click();
  await waitForBarKind(page, 'saved');
  await expect.poll(() => files).toBe(1);
});
