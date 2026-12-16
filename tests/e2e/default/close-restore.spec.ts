// REQUIREMENTS §10 check 10: Esc / Close removes every node and listener Momentsnip added, and the player
// is left as it was found (time, pause state, volume, mute, rate), even after drags and Play selection.
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, closeButton, launchWithExtension, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { dragRange, playerState, momentsnipNodes, selectedRange } from '../helpers/bar';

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

/**
 * Event listeners on window, document and the video, in one JS world (DevTools protocol reports the
 * listeners of the world the object was read in): the page's own world, or Momentsnip's isolated world.
 */
async function listeners(cdp: CDPSession, contextId?: number): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [name, expr] of [
    ['window', 'window'],
    ['document', 'document'],
    ['video', 'document.querySelector("video")'],
  ] as const) {
    const { result } = await cdp.send('Runtime.evaluate', contextId ? { expression: expr, contextId } : { expression: expr });
    const { listeners: list } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId! });
    out[name] = list.map((l) => `${l.type}${l.useCapture ? ':capture' : ''}`).sort();
    await cdp.send('Runtime.releaseObject', { objectId: result.objectId! });
  }
  return out;
}

/** The execution context of the extension's content scripts in the top frame. */
async function isolatedWorld(cdp: CDPSession, extensionId: string): Promise<number> {
  const contexts: { id: number; origin: string; auxData?: { type?: string; isDefault?: boolean } }[] = [];
  cdp.on('Runtime.executionContextCreated', (e) => contexts.push(e.context as (typeof contexts)[number]));
  await cdp.send('Runtime.enable');
  const ctx = contexts.find((c) => c.auxData?.type === 'isolated' && c.origin.includes(extensionId));
  await cdp.send('Runtime.disable');
  if (!ctx) throw new Error(`no isolated world for ${extensionId} among ${JSON.stringify(contexts)}`);
  return ctx.id;
}

const none = { window: [], document: [], video: [] };

const FOUND = { currentTime: 7.5, paused: true, volume: 0.3, muted: false, playbackRate: 1.25 };

async function prepare(page: Page): Promise<void> {
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  await page.evaluate((s) => {
    const v = document.querySelector('video')!;
    v.pause();
    v.muted = s.muted;
    v.volume = s.volume;
    v.playbackRate = s.playbackRate;
    v.currentTime = s.currentTime;
  }, FOUND);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
  expect(await playerState(page)).toEqual(FOUND);
}

for (const how of ['Esc', 'Close button'] as const) {
  test(`${how} removes everything Momentsnip added and restores the player`, async () => {
    const page = await session.context.newPage();
    await prepare(page);
    const cdp = await session.context.newCDPSession(page);
    const before = await listeners(cdp);

    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
    const world = await isolatedWorld(cdp, session.extensionId);
    const during = await listeners(cdp, world);
    // The open bar does listen in its world (so this check can see Momentsnip's listeners at all).
    expect(during.video!.length).toBeGreaterThan(0);
    expect(during.window!.length).toBeGreaterThan(0);

    // Use the player through the bar: a drag seeks the video (live preview), Play selection plays it.
    await dragRange(page, 60, 80, [0, 120]);
    await expect.poll(async () => (await selectedRange(page)).start).toBeGreaterThan(55);
    await page.locator('momentsnip-bar button.play').click();
    await expect.poll(() => page.evaluate(() => !document.querySelector('video')!.paused)).toBe(true);
    expect((await playerState(page)).currentTime).toBeGreaterThan(55);

    if (how === 'Esc') await page.keyboard.press('Escape');
    else await closeButton(page).click();

    await expect(page.locator('momentsnip-bar')).toHaveCount(0);
    expect(await momentsnipNodes(page)).toBe(0);
    await expect.poll(() => playerState(page)).toEqual(FOUND);
    expect(await listeners(cdp)).toEqual(before);
    expect(await listeners(cdp, world)).toEqual(none);
  });
}

// Review gap (a): restoring the player must not undo the user's own playback. A video that plays while the
// bar is open has moved on by itself; closing must leave it where it is and still playing.
for (const how of ['Esc', 'Close button'] as const) {
  test(`${how} on a video that has been playing for a few seconds does not rewind or pause it`, async () => {
    const page = await session.context.newPage();
    await page.goto(`${server.url}/pages/mp4.html`);
    await waitForVideo(page);
    await page.evaluate(() => {
      const v = document.querySelector('video')!;
      v.currentTime = 20;
      return v.play();
    });
    await expect.poll(async () => (await playerState(page)).currentTime).toBeGreaterThan(20.2);

    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
    const atOpen = (await playerState(page)).currentTime;
    // Let it play on for a few seconds with the bar open.
    await expect.poll(async () => (await playerState(page)).currentTime, { timeout: 10_000 }).toBeGreaterThan(atOpen + 3);
    const beforeClose = await playerState(page);
    expect(beforeClose.paused).toBe(false);

    if (how === 'Esc') await page.keyboard.press('Escape');
    else await closeButton(page).click();
    await expect(page.locator('momentsnip-bar')).toHaveCount(0);

    // Not rewound to where it was at open (or anywhere before the close), and still playing.
    const after = await playerState(page);
    console.log(`[close-playing ${how}] open ${atOpen.toFixed(2)} s, close ${beforeClose.currentTime.toFixed(2)} s, after ${after.currentTime.toFixed(2)} s`);
    expect(after.paused).toBe(false);
    expect(after.currentTime).toBeGreaterThanOrEqual(beforeClose.currentTime);
    await expect.poll(async () => (await playerState(page)).currentTime).toBeGreaterThan(after.currentTime + 0.3);
    expect((await playerState(page)).paused).toBe(false);
  });
}
