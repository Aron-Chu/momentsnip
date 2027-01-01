// REQUIREMENTS §10 checks 7, 8, 11 and the "too small" sentence: DRM and blocked-host stops offer no way
// to save or record; two videos get two pills; a tiny video gets its own sentence.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, pills, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { focusedInBar, slider, stopMessage } from '../helpers/bar';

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

/** Every control a user could reach with Tab or a click inside the bar. */
function reachableControls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const root = document.querySelector('momentsnip-bar')!.shadowRoot!;
    return [...root.querySelectorAll<HTMLElement>('button, [role="slider"], [tabindex], a[href]')]
      .filter((el) => el.tabIndex >= 0 && el.offsetParent !== null && getComputedStyle(el).visibility !== 'hidden')
      .map((el) => el.getAttribute('aria-label') || el.textContent?.trim() || el.title || el.className);
  });
}

async function expectHardStop(page: Page, sentence: string): Promise<void> {
  await waitForBarKind(page, 'stop');
  await expect(stopMessage(page)).toBeVisible();
  await expect(stopMessage(page)).toHaveText(sentence);
  // One sentence and Close: no timeline, no Save, no Record (R3).
  expect(await reachableControls(page)).toEqual(['Open settings', 'Close Momentsnip']);
  await expect(page.locator('momentsnip-bar .tl canvas')).toBeHidden();
  await expect(page.locator('momentsnip-bar button.save')).toBeHidden();
  await expect(page.locator('momentsnip-bar button', { hasText: /record/i })).toHaveCount(0);
  // Focus is on Close (never on a hidden control); Enter there closes, and nothing was saved.
  await expect.poll(() => focusedInBar(page)).toBe('Close Momentsnip');
  const downloads: unknown[] = [];
  page.on('download', (d) => downloads.push(d));
  await page.keyboard.press('Enter');
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  expect(downloads).toHaveLength(0);
}

const DRM = "This video is protected and can't be clipped.";

test('a video with mediaKeys set shows the protected message and no save or record action (check 7)', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/drm.html`);
  await waitForVideo(page);
  // Real EME, no real DRM: Chromium's built-in Clear Key system gives the video a MediaKeys object.
  await page.evaluate(async () => {
    const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [
      { initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.64001e"' }] },
    ]);
    await document.querySelector('video')!.setMediaKeys(await access.createMediaKeys());
  });
  expect(await page.evaluate(() => document.querySelector('video')!.mediaKeys !== null)).toBe(true);
  expect(await activate(session, page)).toEqual({ ok: true });
  await expectHardStop(page, DRM);
});

test('an encrypted event while the video plays (picker injected after it started) stops the bar', async () => {
  const page = await session.context.newPage();
  // ?auto=1 fires "encrypted" at load (before Momentsnip exists) and again on every "playing".
  await page.goto(`${server.url}/pages/drm.html?auto=1`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await page.evaluate(() => document.querySelector('video')!.play());
  await expectHardStop(page, DRM);
});

test('DRM that starts after the bar is open flips the bar to the stop', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/drm.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await expect(page.locator('momentsnip-bar button.save')).toBeVisible();

  // The page's own button starts "protected playback" (fires an encrypted event on the video).
  await page.locator('#protect').dispatchEvent('click');
  await expectHardStop(page, DRM);
});

test('a page on a blocked host shows the blocked message (check 8)', async () => {
  const page = await session.context.newPage();
  // e2e builds list "blocked.localhost"; *.localhost resolves to this machine.
  await page.goto(`http://blocked.localhost:${server.port}/pages/mp4.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await expectHardStop(page, 'Momentsnip is turned off on this site in this version. Try a video on another site.');
});

test('an inaccessible player-sized frame nested in web components gets the access hint', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/blank.html`);
  await page.evaluate(async () => {
    const outer = document.body.appendChild(document.createElement('section')).attachShadow({ mode: 'open' });
    const inner = outer.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    const frame = document.createElement('iframe');
    frame.width = '360';
    frame.height = '240';
    const loaded = new Promise<void>((resolve) => frame.addEventListener('load', () => resolve(), { once: true }));
    // e2e has access to every localhost origin. An opaque sandbox models an unreadable frame.
    frame.setAttribute('sandbox', '');
    frame.srcdoc = '<body>Embedded player</body>';
    inner.appendChild(frame);
    await loaded;
    if (frame.contentDocument) throw Error('The fixture must be cross-origin');
  });
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'stop');
  await expect(stopMessage(page)).toContainText('turn on Work on all sites');
  expect(await reachableControls(page)).toEqual(['Open settings', 'Close Momentsnip']);
});

for (const fixture of ['blank', 'tiny', 'two-videos']) {
  test(`blocked host takes priority over player detection on ${fixture} (check 8)`, async () => {
    const page = await session.context.newPage();
    await page.goto(`http://blocked.localhost:${server.port}/pages/${fixture}.html`);
    expect(await activate(session, page)).toEqual({ ok: true });
    await expect(page.locator('momentsnip-pill')).toHaveCount(0);
    await expectHardStop(page, 'Momentsnip is turned off on this site in this version. Try a video on another site.');
  });
}

test('two videos: two pills; choosing the second opens the bar on it (check 11)', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/two-videos.html`);
  await waitForVideo(page, '#first');
  await waitForVideo(page, '#second');
  // Bring both players on screen (only visible videos are eligible) without moving them under the viewport edge.
  await page.evaluate(() => document.querySelector('#first')!.scrollIntoView({ block: 'start' }));

  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(pills(page)).toHaveCount(2);
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  // The hint says what to do while the pills are up (DESIGN §6).
  await expect(page.locator('momentsnip-hint [role="status"]')).toHaveText('Press Clip on the video you want. Press Esc to cancel.');

  // Each pill sits on its own video; take the one inside the second player's rect.
  const second = (await page.locator('#second').boundingBox())!;
  const buttons = page.locator('momentsnip-pill .p');
  await expect(buttons).toHaveCount(2);
  let target = -1;
  for (let i = 0; i < 2; i++) {
    const b = (await buttons.nth(i).boundingBox())!;
    if (b.y >= second.y && b.y < second.y + second.height && b.x >= second.x && b.x < second.x + second.width) target = i;
  }
  expect(target).toBeGreaterThanOrEqual(0);
  await expect(buttons.nth(target)).toHaveText('Clip');
  // Pills are numbered in page order: the second video's pill is "2 of 2".
  await expect(buttons.nth(target)).toHaveAttribute('aria-label', 'Clip video 2 of 2');
  await expect(buttons.nth(1 - target)).toHaveAttribute('aria-label', 'Clip video 1 of 2');
  await buttons.nth(target).click();
  await expect(page.locator('momentsnip-hint')).toHaveCount(0);

  await waitForBarKind(page, 'ready');
  await expect(pills(page)).toHaveCount(0);
  // The bar's window is the second video's (3 s, short.mp4), not the first's (120 s).
  const secondDuration = await page.evaluate(() => document.querySelector<HTMLVideoElement>('#second')!.duration);
  expect(secondDuration).toBeLessThan(10);
  await expect.poll(async () => (await slider(page, 'end')).max).toBeCloseTo(secondDuration, 2);
  expect((await slider(page, 'end')).now).toBeCloseTo(secondDuration, 2);
  // Anchored to the second player (no room below it here, so lifted inside it, DESIGN §3), not the first.
  const first = (await page.locator('#first').boundingBox())!;
  const barBox = (await page.locator('momentsnip-bar section.bar').boundingBox())!;
  expect(barBox.y).toBeGreaterThanOrEqual(second.y);
  expect(barBox.y).toBeGreaterThan(first.y + first.height);
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
});

test('a video under 200x112 gets the too-small sentence', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/tiny.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'stop');
  await expect(stopMessage(page)).toHaveText(
    'This video is too small to clip. Make it bigger or play it full screen, then try again.',
  );
  expect(await reachableControls(page)).toEqual(['Open settings', 'Close Momentsnip']);
});
