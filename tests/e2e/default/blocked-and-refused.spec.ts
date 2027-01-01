// Review gaps (d) and (i): R8 covers the media, not only the page (a page on an allowed host whose video,
// or whose HLS segments, come from the blocked test host), and a server that answers 403 to Momentsnip's
// own requests gets the "site refused" sentence, not "check your connection".
// e2e builds block "blocked.localhost"; *.localhost resolves to this machine.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { actionButton, collectDownloads, focusedInBar, message, modeChip, stopMessage } from '../helpers/bar';

const BLOCKED = 'Momentsnip is turned off on this site in this version. Try a video on another site.';
const REFUSED = 'The site refused to send the video. The link may have expired or need a sign-in. Reload the page and try again.';

let pages: FixtureServer;
let media: FixtureServer | null = null;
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
  await media?.close().catch(() => undefined);
  media = null;
});

/** Every control a user could reach with Tab or a click inside the bar. */
function reachableControls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const root = document.querySelector('momentsnip-bar:last-of-type')!.shadowRoot!;
    return [...root.querySelectorAll<HTMLElement>('button, [role="slider"], [tabindex], a[href]')]
      .filter((el) => el.tabIndex >= 0 && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden')
      .map((el) => el.getAttribute('aria-label') || el.textContent?.trim() || el.title || el.className);
  });
}

async function expectBlockedStop(page: Page): Promise<void> {
  await waitForBarKind(page, 'stop');
  await expect(stopMessage(page)).toHaveText(BLOCKED);
  expect(await reachableControls(page)).toEqual(['Open settings', 'Close Momentsnip']);
  await expect(page.locator('momentsnip-bar button.save')).toBeHidden();
  await expect(page.locator('momentsnip-bar button', { hasText: /record/i })).toHaveCount(0);
  await expect(page.locator('momentsnip-bar .tl canvas')).toBeHidden();
}

test('an allowed page whose <video> comes from the blocked host: the blocked message, no Save, no record', async () => {
  media = await startFixtureServer();
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  await page.goto(`${pages.url}/pages/mp4.html?media=${encodeURIComponent(`http://blocked.localhost:${media.port}`)}`);
  await waitForVideo(page);
  expect(await page.evaluate(() => new URL(document.querySelector('video')!.currentSrc).hostname)).toBe('blocked.localhost');
  media.resetLog();

  expect(await activate(session, page)).toEqual({ ok: true });
  await expectBlockedStop(page);
  await expect.poll(() => focusedInBar(page)).toBe('Close Momentsnip');
  // Momentsnip itself never asked the blocked host for anything (scripted requests; the <video> may still buffer).
  await page.waitForTimeout(500);
  expect(media.requests.filter((r) => r.dest !== 'video')).toEqual([]);
  expect(downloads).toHaveLength(0);
});

test('an allowed HLS master never asks a blocked host for its rendition', async () => {
  media = await startFixtureServer();
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  await page.goto(`${pages.url}/pages/blob-only.html`);
  await waitForVideo(page);
  const child = `http://blocked.localhost:${media.port}/media/hls-fmp4/index.m3u8`;
  await page.route('**/seen/master.m3u8', (route) => route.fulfill({
    contentType: 'application/vnd.apple.mpegurl',
    body: `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n${child}\n`,
  }));
  await page.evaluate(async () => { await (await fetch('/seen/master.m3u8')).text(); });
  await expect.poll(() => page.evaluate(() => performance.getEntriesByType('resource').some((e) => e.name.endsWith('/seen/master.m3u8')))).toBe(true);
  expect(await activate(session, page)).toEqual({ ok: true });
  await expectBlockedStop(page);
  expect(media.requests).toEqual([]);
  expect(downloads).toHaveLength(0);
});

test('a DASH manifest on an allowed host whose BaseURL is the blocked host: Save stops with the blocked message', async () => {
  media = await startFixtureServer();
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  // The tiny player ignores BaseURL, so the page itself plays from its own server.
  await page.route('**/media/dash/index.mpd', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/<Period[^>]*>/, `$&<BaseURL>http://blocked.localhost:${media!.port}/media/dash/</BaseURL>`) });
  });
  await page.goto(`${pages.url}/pages/dash.html`);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.dataset.tinyDash)).toBe('ready');
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await saveButton(page).click();
  await expectBlockedStop(page);
  await page.waitForTimeout(500);
  expect(media.requests).toEqual([]);
  expect(downloads).toHaveLength(0);
});

test('an HLS playlist on an allowed host whose segments are on the blocked host: Save stops with the blocked message', async () => {
  media = await startFixtureServer();
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  // The playlist is served by the page's own (allowed) server, with every URI pointing at blocked.localhost.
  const playlist = `/rewrite/hls-fmp4/index.m3u8?base=${encodeURIComponent(`http://blocked.localhost:${media.port}/media/hls-fmp4/`)}`;
  await page.goto(`${pages.url}/pages/hls.html?playlist=${encodeURIComponent(playlist)}`);
  await waitForVideo(page);

  expect(await activate(session, page)).toEqual({ ok: true });
  // The playlist's own host is allowed, so the bar opens for a fast copy...
  await waitForBarKind(page, 'ready');
  await expect(modeChip(page)).toContainText('HLS');
  media.resetLog();

  // ...and the save stops at the first blocked segment, with the blocked sentence and nothing to retry.
  await saveButton(page).click();
  await expectBlockedStop(page);
  await page.waitForTimeout(500);
  const segs = media.requests.filter((r) => /\/seg\d+\.m4s$/.test(r.path));
  console.log(`[blocked-hls] segment requests that reached the blocked host during the save: ${segs.length}`);
  expect(segs).toEqual([]);
  expect(downloads).toHaveLength(0);
});

test('a media server that answers 403 to the copy: "the site refused", with Try again and no connection advice', async () => {
  media = await startFixtureServer({ refuseFetches: 403 });
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  await page.goto(`${pages.url}/pages/mp4.html?media=${encodeURIComponent(media.url)}`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');

  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText(REFUSED);
  await expect(message(page)).not.toContainText(/connection/i);
  // A new link can replace an expired one, so another try can work.
  await expect(page.locator('momentsnip-bar .acts button')).toHaveText(['Try again']);
  // It was the server's answer, not a dropped connection: Momentsnip's request got a 403.
  expect(media.requests.some((r) => r.path === '/media/faststart.mp4' && r.status === 403)).toBe(true);
  expect(downloads).toHaveLength(0);
});

test('a same-origin media URL that answers 403 to the copy: "the site refused", and Try again asks once more', async () => {
  // The page's own server refuses scripted requests for /media/ but still plays the <video>.
  const own = await startFixtureServer({ refuseFetches: 403 });
  try {
    const page = await session.context.newPage();
    await page.goto(`${own.url}/pages/mp4.html`);
    await waitForVideo(page);
    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');

    await saveButton(page).click();
    await waitForBarKind(page, 'notice');
    await expect(message(page)).toHaveText(REFUSED);
    await expect(page.locator('momentsnip-bar .acts button.primary')).toHaveText(['Try again']);
    // …and it looks it: the one lime action, with Save quiet until the notice is answered (the class alone was there before).
    const fill = (sel: string) => page.locator(sel).evaluate((b) => getComputedStyle(b).backgroundColor);
    await expect.poll(() => fill('momentsnip-bar .acts button.primary'), { message: 'the main action is lime' }).toBe('rgb(232, 255, 90)');
    await expect.poll(() => fill('momentsnip-bar button.save'), { message: 'Save steps back' }).toBe('rgb(36, 28, 33)');
    await page.waitForTimeout(500);
    await expect(page.locator('momentsnip-bar section.bar')).toHaveAttribute('data-kind', 'notice');
    const asked = () => own.requests.filter((r) => r.path === '/media/faststart.mp4' && r.status === 403).length;
    const before = asked();
    await actionButton(page, 'Try again').click();
    await expect.poll(asked).toBeGreaterThan(before);
    await waitForBarKind(page, 'notice');
    await expect(message(page)).toHaveText(REFUSED);
  } finally {
    await own.close();
  }
});
