// The bar on hostile pages and players (DESIGN §3, §7, REQUIREMENTS §5 live rule) and the popup on its own.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { focusedInBar, hitTestable, message, selectedRange, slider } from '../helpers/bar';
import { probeFile } from '../helpers/media';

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

test('hostile page CSS (RTL, all:unset !important, max z-index overlays): the bar is visible, laid out and usable', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/hostile-css.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');

  const bar = page.locator('momentsnip-bar section.bar');
  await expect(bar).toBeVisible();
  const box = (await bar.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(box.width).toBeGreaterThanOrEqual(320);
  expect(box.height).toBeGreaterThan(60);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);

  // The page's Impact 22 px / magenta rules do not reach the bar's own type.
  const save = await page.evaluate(() => {
    const el = document.querySelector('momentsnip-bar')!.shadowRoot!.querySelector<HTMLElement>('button.save')!;
    const cs = getComputedStyle(el);
    return { size: cs.fontSize, color: cs.color, family: cs.fontFamily };
  });
  expect(save.size).toBe('14px');
  expect(save.family).not.toMatch(/Impact/i);
  expect(save.color).not.toBe('rgb(255, 0, 255)');

  // Above the sticky ad and the cookie wall: every control is where a click lands.
  // (The handles are placed by the bar's first animation frame, so these poll.)
  for (const sel of ['button.save', 'button.close', 'button.play', '[role="slider"]', '[role="slider"] ~ [role="slider"]']) {
    await expect.poll(async () => (await hitTestable(page, sel)).hit, sel).toMatch(/^momentsnip-bar > /);
    await expect.poll(async () => (await hitTestable(page, sel)).ok, sel).toBe(true);
  }
  // Time flows left to right even on an RTL page: 0 s sits left of 30 s.
  const handles = page.locator('momentsnip-bar [role="slider"]');
  expect((await handles.nth(0).boundingBox())!.x).toBeLessThan((await handles.nth(1).boundingBox())!.x);

  // Usable: keyboard and a real click on Save.
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await slider(page, 'start')).now).toBeCloseTo(1, 3);
  const range = await selectedRange(page);
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  expect(Math.abs(probeFile(file).duration - (range.end - range.start))).toBeLessThanOrEqual(1 / 30 + 1e-3);
});

test('the bar survives fullscreen of the video: visible and hit-testable, and back in place after', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');

  // page.evaluate runs with a user gesture, as a click on the player's fullscreen button would.
  await page.evaluate(() => document.querySelector('video')!.requestFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.localName ?? null)).toBe('video');

  const bar = page.locator('momentsnip-bar section.bar');
  await expect(bar).toBeVisible();
  for (const sel of ['button.save', 'button.close', '[role="slider"]', '[role="slider"] ~ [role="slider"]']) {
    await expect.poll(async () => (await hitTestable(page, sel)).ok, sel).toBe(true);
  }
  // Docked to the bottom of the (fullscreen) viewport.
  const vp = page.viewportSize()!;
  const box = (await bar.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
  expect(box.y + box.height).toBeGreaterThan(vp.height - 120);
  // A real click works there: Play selection plays the video.
  await page.locator('momentsnip-bar button.play').click();
  await expect.poll(() => page.evaluate(() => !document.querySelector('video')!.paused)).toBe(true);

  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(bar).toBeVisible();
  await expect.poll(async () => (await hitTestable(page, 'button.save')).ok).toBe(true);
  // Docked below the video again.
  const video = (await page.locator('video').boundingBox())!;
  await expect.poll(async () => (await bar.boundingBox())!.y).toBeGreaterThanOrEqual(video.y + video.height);
});

test('live HLS: the range cannot pass the live edge; a save from the seekable window works', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/live.html`);
  await waitForVideo(page);
  const edge = await page.evaluate(() => {
    const v = document.querySelector('video')!;
    return { duration: v.duration, seekEnd: v.seekable.end(v.seekable.length - 1), bufStart: v.buffered.start(0) };
  });
  expect(edge.duration).toBe(Infinity);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');

  // The end handle's maximum is the live edge, and no key moves it past.
  const end0 = await slider(page, 'end');
  expect(end0.max).toBeLessThanOrEqual(edge.seekEnd + 1e-3);
  await page.keyboard.press('Tab');
  expect(await focusedInBar(page)).toBe('Clip end');
  await page.keyboard.press('End');
  await expect.poll(async () => (await slider(page, 'end')).now).toBeCloseTo(edge.seekEnd, 2);
  await page.keyboard.press('PageUp');
  await page.keyboard.press('Shift+ArrowRight');
  expect((await slider(page, 'end')).now).toBeLessThanOrEqual(edge.seekEnd + 1e-3);

  // A 10 s range inside what the player holds: In at +4 s, Out at +14 s from the start of the buffer.
  for (const [t, key] of [
    [edge.bufStart + 4, 'i'],
    [edge.bufStart + 14, 'o'],
  ] as const) {
    await page.evaluate((time) => (document.querySelector('video')!.currentTime = time), t);
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
    await page.keyboard.press(key);
  }
  const range = await selectedRange(page);
  expect(range.end - range.start).toBeCloseTo(10, 1);
  expect(range.end).toBeLessThanOrEqual(edge.seekEnd);

  // The live fixture is fMP4 HLS the engine can copy: the save must succeed. Any notice
  // here, however honest its sentence, is a failed save and fails the test with that sentence.
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  await expect(page.locator('momentsnip-bar section.bar[data-kind="saved"], momentsnip-bar section.bar[data-kind="notice"]')).toBeAttached({
    timeout: 45_000,
  });
  const kind = await page.locator('momentsnip-bar section.bar').getAttribute('data-kind');
  expect(kind, `live save ended in a notice: ${kind === 'notice' ? await message(page).textContent() : ''}`).toBe('saved');
  const file = await (await download).path();
  const info = probeFile(file);
  console.log(`[live] saved ${info.duration} s for a ${range.end - range.start} s range`);
  expect(Math.abs(info.duration - (range.end - range.start))).toBeLessThanOrEqual(1 / 30 + 1e-3);
});

test('the toolbar has no popup and Chrome Options opens the access and shortcut controls', async () => {
  const action = await session.worker.evaluate(() => chrome.runtime.getManifest().action);
  expect(action?.default_popup).toBeUndefined();
  // Chrome may reuse the initial blank tab or create one.
  const url = `chrome-extension://${session.extensionId}/popup/popup.html`;
  await session.worker.evaluate(() => chrome.runtime.openOptionsPage());
  const settingsPage = () => session.context.pages().find((p) => p.url() === url);
  await expect.poll(() => !!settingsPage()).toBe(true);
  const page = settingsPage()!;
  await expect(page.locator('body')).toHaveAttribute('data-ready', '');
  await expect(page.locator('#title')).toHaveText('Momentsnip settings');
  await expect(page.locator('#popupStatusOnClick')).toContainText('Click Momentsnip in the toolbar');
  await expect(page.locator('#clip')).toHaveCount(0);
  const sw = page.getByRole('switch', { name: 'Work on all sites' });
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('#rightsLine')).toHaveText('Only clip video you have the right to use.');
  await expect(page.locator('#all-summary')).toContainText('Adds a Clip button to videos and copies from more sites.');
  await expect(page.locator('#all-hint')).toBeVisible();
  await expect(page.locator('#all-hint')).toContainText('With hover on, Momentsnip notes video addresses in this browser');
  await expect(page.locator('#hover')).toBeHidden();
  await expect(page.locator('#side')).toBeHidden();
  await expect(page.locator('#quiet')).toBeEnabled();
  await expect(page.locator('#except')).toBeHidden();
  await expect(page.locator('#all-hint')).toContainText('read and change all your data');
  const shortcut = page.locator('#shortcut');
  await expect(shortcut).not.toBeEmpty();
  const [settings] = await Promise.all([session.context.waitForEvent('page'), shortcut.click()]);
  await expect(settings).toHaveURL(/^(chrome|edge):\/\/extensions\/shortcuts$/);
});
