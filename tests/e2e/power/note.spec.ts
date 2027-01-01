// What a saved file holds besides the section must stay readable until a person dismisses it, whatever the page does
// to the player or the bar. The fixture has no sound: that note takes the same path as the one about hidden footage,
// and such a save takes a second.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, bar, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';

const NOTE = 'Source has no audio.';
let server: FixtureServer;
let session: ExtensionSession;
test.beforeAll(async () => { server = await startFixtureServer(); });
test.afterAll(async () => { await server?.close(); });
test.beforeEach(async () => { session = await launchWithExtension('e2e-power'); });
test.afterEach(async () => { await session?.close(); });

const card = (page: Page) => page.locator('momentsnip-note .c');
const badge = (page: Page) => session.worker.evaluate(async (url) => {
  const tab = (await chrome.tabs.query({})).find((t) => t.url === url)!;
  return chrome.action.getBadgeText({ tabId: tab.id! });
}, page.url());

/** Opens the bar. `gate` holds the copy until release(). */
async function open(url: string, gate = false, setup?: (page: Page) => Promise<unknown>) {
  const page = await session.context.newPage();
  let release = (): void => undefined;
  let held = Promise.resolve();
  await setup?.(page);
  await page.route('**/media/silent.mp4*', async (route) => {
    if (route.request().resourceType() === 'fetch') await held;
    await route.fallback().catch(() => undefined);
  });
  await page.goto(url);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await page.waitForTimeout(400);
  if (gate) held = new Promise((r) => (release = r));
  return { page, release: () => release() };
}
const mp4 = (gate = false) => open(`${server.url}/pages/mp4.html?file=silent.mp4`, gate);

/** Saves, and returns once the bar says the note itself: then no card repeats it. */
async function save(page: Page): Promise<void> {
  const file = page.waitForEvent('download');
  await saveButton(page).click();
  await waitForBarKind(page, 'saved');
  await file;
  await expect(bar(page)).toContainText(NOTE);
  await expect(card(page)).toHaveCount(0);
}

/** The card is up, still there after the bar's own time is over, counted on the button, and gone only when dismissed. */
async function kept(page: Page): Promise<void> {
  await expect(card(page)).toContainText('Check before you share');
  await expect(card(page)).toContainText(NOTE);
  await expect.poll(() => badge(page)).toBe('1');
  // A script of the page cannot dismiss it.
  await page.evaluate(() => document.querySelector('momentsnip-note')!.shadowRoot!.querySelector('button')!.click());
  await page.waitForTimeout(7000);
  await expect(card(page)).toContainText(NOTE);
  await card(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(card(page)).toHaveCount(0);
  await expect.poll(() => badge(page)).toBe('');
}

const PAGE_CHANGES: Record<string, () => void> = {
  'takes the player away': () => document.querySelector('video')!.remove(),
  'puts another player there': () => {
    const v = document.querySelector('video')!, next = v.cloneNode() as HTMLVideoElement;
    next.src = v.src + '?next';
    v.replaceWith(next);
  },
  'loads something else in the player': () => { document.querySelector('video')!.src += '?next'; },
  'goes to another page of the site by itself': () => {
    history.pushState({}, '', '/pages/next');
    document.querySelector('main')!.innerHTML = '<p>Next page</p>';
  },
  'writes itself anew': () => { document.documentElement.innerHTML = '<head></head><body><p>Next page</p></body>'; },
};
for (const [what, change] of Object.entries(PAGE_CHANGES)) {
  test(`after the save, the page ${what}: the note stays`, async () => {
    const { page } = await mp4();
    await save(page);
    await page.evaluate(change);
    await kept(page);
  });
}

/** Saves with the copy held, lets the page do `change` meanwhile, then lets the copy end. */
async function during(change: () => void): Promise<Page> {
  const { page, release } = await mp4(true);
  await saveButton(page).click();
  await waitForBarKind(page, 'saving');
  await page.evaluate(change);
  await page.waitForTimeout(500);
  const file = page.waitForEvent('download');
  release();
  await file;
  return page;
}

test('during the copy, the page takes the player away: the note stays', async () => {
  const page = await during(PAGE_CHANGES['takes the player away']!);
  // The bar says it for a while first, then it goes and the card stays.
  await expect(bar(page)).toHaveCount(0, { timeout: 20_000 });
  await kept(page);
});

test('during the copy, the page loads something else in the player: the note stays', async () => {
  const page = await during(PAGE_CHANGES['loads something else in the player']!);
  // The bar goes on saying it for as long as it is there.
  await expect(bar(page)).toContainText(NOTE);
  await page.waitForTimeout(7000);
  await expect(bar(page)).toContainText(NOTE);
  await page.evaluate(PAGE_CHANGES['takes the player away']!);
  await kept(page);
});

test('Esc as the note appears was meant for the copy: the note stays', async () => {
  const { page } = await mp4();
  await save(page);
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
  await kept(page);
});

test('Esc after there was time to read the note dismisses it', async () => {
  const { page } = await mp4();
  await save(page);
  await page.waitForTimeout(1800);
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
  await page.waitForTimeout(1000);
  await expect(card(page)).toHaveCount(0);
  expect(await badge(page)).toBe('');
});

test('a live clip: the note stays when the stream page takes the player away', async () => {
  const { page } = await open(`${server.url}/pages/live.html?playlist=/media/hls-silent/index.m3u8`, false, async (p) => {
    // The same segments without an end: a live window.
    await p.route('**/hls-silent/index.m3u8', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replace(/#EXT-X-(ENDLIST|PLAYLIST-TYPE.*)\n?/g, '') });
    });
  });
  expect(await page.evaluate(() => document.querySelector('video')!.duration)).toBe(Infinity);
  // The pictures of this short window lie two frames later than its playlist says: stay inside both.
  for (const [time, key] of [[2, 'i'], [8, 'o']] as const) {
    await page.evaluate((t) => { document.querySelector('video')!.currentTime = t; }, time);
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
    await page.keyboard.press(key);
  }
  await save(page);
  await page.evaluate(PAGE_CHANGES['takes the player away']!);
  await kept(page);
});

test('a feed: the bar leaves with the post it belongs to, and the note stays', async () => {
  // Nothing of the real site is read: every request is answered with a fixture.
  const { page } = await open('https://www.instagram.com/pages/mp4.html?file=silent.mp4', false, (p) => p.route('https://www.instagram.com/**', async (route) => {
    const u = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: server.url + u.pathname + u.search }) });
  }));
  await page.evaluate(() => { document.body.style.height = '4000px'; });
  await save(page);
  await page.evaluate(() => scrollTo(0, 2000));
  await expect(bar(page)).toHaveCount(0);
  await kept(page);
});
