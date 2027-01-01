// REQUIREMENTS §10 check 9 (and §5, §8, DESIGN §7): open, set in/out, save and close with the keyboard
// only, with the ARIA values a screen reader would announce.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { focusedInBar, momentsnipNodes, slider } from '../helpers/bar';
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

async function press(page: Page, key: string): Promise<void> {
  await page.keyboard.press(key);
}

/**
 * The page seeks its video to `time`, as its own player would. Waits until the seek is done and checks
 * that the video stayed there: a preview seek Momentsnip still had queued must not have replaced it.
 */
async function pageSeek(page: Page, time: number): Promise<void> {
  await page.evaluate((t) => (document.querySelector('video')!.currentTime = t), time);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
  const at = await page.evaluate(() => document.querySelector('video')!.currentTime);
  expect(at, `the video is at ${at} s after the page's seek to ${time} s`).toBeCloseTo(time, 3);
}

async function expectSlider(page: Page, which: 'start' | 'end', now: number, text: string, bounds?: [number, number]): Promise<void> {
  await expect.poll(async () => (await slider(page, which)).now).toBeCloseTo(now, 3);
  const s = await slider(page, which);
  expect(s.text).toBe(text);
  if (bounds) expect([s.min, s.max]).toEqual(bounds);
}

test('keyboard only: Tab order, slider keys, I/O, Enter saves, Esc closes and focus returns', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  const duration = await page.evaluate(() => document.querySelector('video')!.duration);
  expect(duration).toBeCloseTo(120, 0);
  // The end of the video as the bar sees it (ARIA values are rounded to ms). Not always 120: an MP4 whose
  // tracks start apart (AAC priming) runs a little longer, depending on the muxer.
  const videoEnd = Math.round(duration * 1000) / 1000;

  // The user is somewhere on the page (the first link) when they invoke Momentsnip.
  await page.bringToFront();
  await press(page, 'Tab');
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Home');

  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready', undefined, true);

  // Focus moves into the bar, on the start handle; the sliders sit in a labelled group.
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
  await expect(page.locator('momentsnip-bar [role="group"]')).toHaveAttribute('aria-label', 'Clip range');
  await expect(page.locator('momentsnip-bar #pc-msg')).toContainText('← → Move this end · Esc Close');
  for (const slider of await page.locator('momentsnip-bar [role=slider]').all()) {
    await expect(slider).toHaveAccessibleDescription('← → Move this end · Esc Close');
  }
  await expectSlider(page, 'start', 0, '0 seconds', [0, 29]);
  await expectSlider(page, 'end', 30, '30 seconds', [1, videoEnd]);

  // DESIGN §7 Tab order (no quality menu for a single-height MP4).
  // Everything on the dock can be reached at rest. The second pair are the written times, which can be typed over.
  const dock = ['Clip end', 'Clip start', 'Clip end', 'Play selection', 'Open settings', 'More tools', 'Close Momentsnip'];
  const order: string[] = [];
  const walk = async (): Promise<void> => {
    order.length = 0;
    for (let i = 0; i < 8; i++) {
      await press(page, 'Tab');
      order.push(await focusedInBar(page));
    }
    console.log(`[keyboard] ${order.join(' | ')}`);
    expect(order.slice(0, 7)).toEqual(dock);
    expect(order[7]).toContain('save');
    for (let i = 0; i < 8; i++) await press(page, 'Shift+Tab');
    expect(await focusedInBar(page)).toBe('Clip start');
  };
  await walk();
  // The first Enter opens the line under the dock and saves nothing. The order stays.
  await press(page, 'Enter');
  await expect(page.locator('momentsnip-bar .msgrow')).toBeVisible();
  await waitForBarKind(page, 'ready');
  await walk();

  // Start handle: 0.1 s, 1 s with Shift, 10 s with PageUp; Home/End to its limits; never closer than 1 s to the end.
  await press(page, 'ArrowRight');
  await expectSlider(page, 'start', 0.1, '0.1 seconds');
  await press(page, 'Shift+ArrowRight');
  await expectSlider(page, 'start', 1.1, '1.1 seconds');
  await press(page, 'PageUp');
  await expectSlider(page, 'start', 11.1, '11.1 seconds');
  await press(page, 'ArrowLeft');
  await expectSlider(page, 'start', 11, '11 seconds');
  await press(page, 'End');
  await expectSlider(page, 'start', 29, '29 seconds', [0, 29]);
  await press(page, 'ArrowRight');
  await press(page, 'PageUp');
  await expectSlider(page, 'start', 29, '29 seconds');
  await press(page, 'Home');
  await expectSlider(page, 'start', 0, '0 seconds');

  // End handle: same keys, limits are start + 1 s and the end of the video.
  await press(page, 'Tab');
  expect(await focusedInBar(page)).toBe('Clip end');
  await press(page, 'Home');
  await expectSlider(page, 'end', 1, '1 second', [1, videoEnd]);
  await press(page, 'ArrowLeft');
  await press(page, 'PageDown');
  await expectSlider(page, 'end', 1, '1 second');
  await press(page, 'PageUp');
  await expectSlider(page, 'end', 11, '11 seconds');
  await press(page, 'Shift+ArrowLeft');
  await expectSlider(page, 'end', 10, '10 seconds');
  await press(page, 'End');
  await expectSlider(page, 'end', videoEnd, '2 minutes');
  await press(page, 'ArrowRight');
  await expectSlider(page, 'end', videoEnd, '2 minutes');

  // I / O set in and out at the playback position.
  await pageSeek(page, 50);
  await press(page, 'i');
  await expectSlider(page, 'start', 50, '50 seconds');
  await pageSeek(page, 65.5);
  await press(page, 'o');
  await expectSlider(page, 'end', 65.5, '1 minute 5.5 seconds', [51, videoEnd]);
  await expect(page.locator('momentsnip-bar .save .len bdi')).toHaveText(/^15\.5\s*s$/);
  expect(await focusedInBar(page)).toBe('Clip end');

  // Enter saves the 15.5 s selection.
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await press(page, 'Enter');
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  const info = probeFile(file);
  expect(Math.abs(info.duration - 15.5)).toBeLessThanOrEqual(1 / 30 + 1e-3);
  // The edges stay usable while a clip is saved, so the focus stays on the one that had it (DESIGN §7).
  expect(await focusedInBar(page)).toBe('Clip end');

  // Esc closes; every Momentsnip node is gone and focus is back on the link.
  expect(await pickerState(page)).toEqual({ guard: true, answers: true });
  await press(page, 'Escape');
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  expect(await momentsnipNodes(page)).toBe(0);
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Home');

  // Check 10: the picker's message listener went with the bar, and Momentsnip still opens again.
  await expect.poll(() => pickerState(page)).toEqual({ guard: false, answers: false });
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
});

/** Whether Momentsnip's picker is installed in the page's top frame: its guard set, and an answer to a ping. */
async function pickerState(page: Page): Promise<{ guard: boolean; answers: boolean }> {
  return session.worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
    if (tab?.id === undefined) throw new Error(`no tab for ${url}`);
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      func: () => Symbol.for('momentsnip.picker') in globalThis,
    });
    const answers = await chrome.tabs.sendMessage(tab.id, { type: 'pc/ping' }, { frameId: 0 }).then(
      () => true,
      () => false,
    );
    return { guard: r?.result === true, answers };
  }, page.url());
}
