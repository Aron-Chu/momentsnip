// The bar's own controls in a real page: Play selection toggles (BarModel.playingSelection), and a notice
// replaced by a longer one while the bar is docked inside the video is placed again (bar.ts update()).
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, cancelButton, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { message, selectedRange } from '../helpers/bar';
import { startLoggingProxy, type LoggingProxy } from '../helpers/proxy';

let pages: FixtureServer;
let media: FixtureServer | null = null;
let proxy: LoggingProxy | null = null;
let session: ExtensionSession;

test.beforeAll(async () => {
  pages = await startFixtureServer();
});
test.afterAll(async () => {
  await pages?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e');
});
test.afterEach(async () => {
  await session?.close();
  await proxy?.close().catch(() => undefined);
  await media?.close().catch(() => undefined);
  proxy = null;
  media = null;
});

const playControl = (page: Page) => page.locator('momentsnip-bar button.play');
const video = (page: Page) =>
  page.evaluate(() => {
    const v = document.querySelector('video')!;
    return { paused: v.paused, currentTime: v.currentTime };
  });

test('Play selection: the control is named "Pause selection" while the selection plays, and pressing it again stops playback', async () => {
  const page = await session.context.newPage();
  await page.goto(`${pages.url}/pages/mp4.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  const range = await selectedRange(page);
  await expect(playControl(page)).toHaveAttribute('aria-label', 'Play selection');
  expect((await video(page)).paused).toBe(true);

  await playControl(page).click();
  await expect(playControl(page)).toHaveAttribute('aria-label', 'Pause selection');
  await expect(playControl(page)).toHaveAttribute('title', 'Pause selection');
  await expect.poll(async () => (await video(page)).paused).toBe(false);
  // It is really playing the selection: the playhead moves forward from the start of the range.
  await expect.poll(async () => (await video(page)).currentTime).toBeGreaterThan(range.start + 0.3);

  await playControl(page).click();
  await expect.poll(async () => (await video(page)).paused).toBe(true);
  await expect(playControl(page)).toHaveAttribute('aria-label', 'Play selection');
  // Stopped where it was: no seek back, and it stays stopped.
  const at = (await video(page)).currentTime;
  expect(at).toBeGreaterThan(range.start);
  expect(at).toBeLessThan(range.end);
  await page.waitForTimeout(600);
  const later = await video(page);
  console.log(`[play selection] range ${range.start}-${range.end}, stopped at ${at.toFixed(3)}, 600 ms later ${later.currentTime.toFixed(3)}`);
  expect(later.paused).toBe(true);
  expect(later.currentTime).toBeCloseTo(at, 3);
});

interface Box {
  top: number;
  bottom: number;
  height: number;
}
async function boxes(page: Page): Promise<{ bar: Box; video: Box; vh: number }> {
  return page.evaluate(() => {
    const pick = (r: DOMRect) => ({ top: r.top, bottom: r.bottom, height: r.height });
    const bar = document.querySelector('momentsnip-bar')!.shadowRoot!.querySelector('section.bar')!.getBoundingClientRect();
    return { bar: pick(bar), video: pick(document.querySelector('video')!.getBoundingClientRect()), vh: innerHeight };
  });
}

/** The player's own control row: the bottom 56 px of the video (DESIGN §3), which a docked bar must not cover. */
const CONTROL_ROW = 56;

test('a notice replaced by a longer notice while the bar is docked inside the video stays above the control row and in the viewport', async () => {
  media = await startFixtureServer();
  proxy = await startLoggingProxy(media.url);
  const page = await session.context.newPage();
  // Not enough room below the video, so the bar docks inside it; narrow, so a longer sentence wraps.
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto(`${pages.url}/pages/mp4.html?media=${proxy.url}`);
  await waitForVideo(page);
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.style.width = '360px';
    v.style.height = '420px';
  });
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');

  // A short notice: Save, then Cancel while the copy is held.
  proxy.hold(true);
  await saveButton(page).click();
  await waitForBarKind(page, 'saving');
  await cancelButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText('Save cancelled. Nothing was downloaded.');
  proxy.hold(false);
  const before = await boxes(page);
  console.log(`[docked notice] short: ${JSON.stringify(before)}`);
  // Docked inside the video, above its control row.
  expect(before.bar.top).toBeGreaterThanOrEqual(before.video.top);
  expect(before.bar.bottom).toBeLessThanOrEqual(before.video.bottom - CONTROL_ROW + 0.5);

  // The page swaps the source: the notice becomes the longer "video changed" one; the video box stays put.
  await page.evaluate((src) => (document.querySelector('video')!.src = src), `${proxy.url}/media/short.mp4`);
  await expect(message(page)).toHaveText('The video changed, so the range was reset. Choose a section again.');
  const after = await boxes(page);
  console.log(`[docked notice] long: ${JSON.stringify(after)}`);
  // Meaningful only if the new notice really is taller.
  expect(after.bar.height).toBeGreaterThan(before.bar.height + 4);
  expect(after.video).toEqual(before.video);
  expect(after.bar.top).toBeGreaterThanOrEqual(after.video.top);
  expect(after.bar.bottom).toBeLessThanOrEqual(after.video.bottom - CONTROL_ROW + 0.5);
  expect(after.bar.bottom).toBeLessThanOrEqual(after.vh);
  // Placed again: it grew upwards and keeps the same 8 px gap above the control row as before.
  expect(after.bar.bottom).toBeCloseTo(before.bar.bottom, 0);
  expect(after.bar.top).toBeLessThan(before.bar.top);
});
