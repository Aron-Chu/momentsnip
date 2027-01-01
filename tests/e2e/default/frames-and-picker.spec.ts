// Review gaps (c) and (h): one activation never opens two bars when videos sit in several frames, and the
// picker works from the keyboard (focus on the first pill, distinct names, Enter opens, Esc leaves).
import { expect, test, type Frame, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, pills, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { slider } from '../helpers/bar';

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

/** Momentsnip elements of one kind in every frame of the page: the total and a count per frame. */
async function countEverywhere(page: Page, tag: string): Promise<{ total: number; byFrame: Record<string, number> }> {
  const byFrame: Record<string, number> = {};
  let total = 0;
  for (const f of page.frames()) {
    const n = await f.locator(tag).count();
    byFrame[f === page.mainFrame() ? 'top' : new URL(f.url()).pathname] = n;
    total += n;
  }
  return { total, byFrame };
}

async function childFrame(page: Page): Promise<Frame> {
  await expect.poll(() => page.frames().length).toBe(2);
  const child = page.frames().find((f) => f !== page.mainFrame())!;
  await child.waitForFunction(() => {
    const v = document.querySelector('video');
    return !!v && v.readyState >= 1 && v.duration > 0;
  });
  return child;
}

test('a video in the top frame and one in a same-origin frame: one activation shows a pill in each and no bar', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/video-and-frame.html`);
  await waitForVideo(page);
  const child = await childFrame(page);

  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(page.locator('momentsnip-pill')).toHaveCount(1);
  await expect(child.locator('momentsnip-pill')).toHaveCount(1);
  // Give a second bar every chance to appear, then count across all frames.
  await page.waitForTimeout(500);
  const bars = await countEverywhere(page, 'momentsnip-bar');
  const shown = await countEverywhere(page, 'momentsnip-pill');
  console.log(`[frames] pills ${JSON.stringify(shown.byFrame)}, bars ${JSON.stringify(bars.byFrame)}`);
  expect(bars.total).toBe(0);
  expect(shown.total).toBe(2);

  // Choosing the framed video's pill opens exactly one bar, in that frame, on its 120 s video.
  await child.locator('momentsnip-pill .p').click();
  await expect(child.locator('momentsnip-bar section.bar[data-kind="ready"]')).toBeVisible();
  await expect
    .poll(async () => Number(await child.locator('momentsnip-bar [role="slider"]').nth(1).getAttribute('aria-valuemax')))
    .toBeCloseTo(120, 0);
  // The top frame's pill and hint go too (pc/picked -> pc/cancel-picking): no leftover pill can open a second bar.
  await expect(page.locator('momentsnip-pill')).toHaveCount(0);
  await expect(page.locator('momentsnip-hint')).toHaveCount(0);
  await page.waitForTimeout(300);
  expect((await countEverywhere(page, 'momentsnip-bar')).total).toBe(1);
  expect((await countEverywhere(page, 'momentsnip-pill')).total).toBe(0);
});

test('a page whose only video is in a frame opens exactly one bar, in that frame', async () => {
  const page = await session.context.newPage();
  // iframe.html embeds /pages/mp4.html from its own origin by default.
  await page.goto(`${server.url}/pages/iframe.html`);
  const child = await childFrame(page);

  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(child.locator('momentsnip-bar section.bar[data-kind="ready"]')).toBeVisible();
  await page.waitForTimeout(500);
  const bars = await countEverywhere(page, 'momentsnip-bar');
  console.log(`[frames] only-in-frame bars ${JSON.stringify(bars.byFrame)}`);
  expect(bars.total).toBe(1);
  expect(bars.byFrame.top).toBe(0);
  expect((await countEverywhere(page, 'momentsnip-pill')).total).toBe(0);
  // Activating again keeps that one bar; it never opens a second one.
  expect(await activate(session, page)).toEqual({ ok: true });
  await page.waitForTimeout(300);
  expect((await countEverywhere(page, 'momentsnip-bar')).total).toBe(1);
});

/** Accessible name of the focused pill button, or '' when focus is not on a pill. */
function focusedPill(page: Page): Promise<string> {
  return page.evaluate(() => {
    const host = document.activeElement;
    if (host?.localName !== 'momentsnip-pill') return '';
    return host.shadowRoot?.activeElement?.getAttribute('aria-label') ?? '';
  });
}

async function openTwoVideos(page: Page): Promise<void> {
  await page.goto(`${server.url}/pages/two-videos.html`);
  await waitForVideo(page, '#first');
  await waitForVideo(page, '#second');
  await page.evaluate(() => document.querySelector('#first')!.scrollIntoView({ block: 'start' }));
}

test('a menu URL shared by two players asks which playhead to use', async () => {
  const page = await session.context.newPage();
  await openTwoVideos(page);
  const srcUrl = await page.evaluate(() => {
    const first = document.querySelector<HTMLVideoElement>('#first')!;
    const second = document.querySelector<HTMLVideoElement>('#second')!;
    second.src = first.currentSrc;
    return first.currentSrc;
  });
  await waitForVideo(page, '#second');
  await page.evaluate(() => {
    document.querySelector<HTMLVideoElement>('#first')!.currentTime = 2;
    document.querySelector<HTMLVideoElement>('#second')!.currentTime = 45;
  });
  // The default install gets a frame and URL hint, without a resident hover script.
  expect(await activate(session, page, { frameId: 0, srcUrl })).toEqual({ ok: true });
  await expect(pills(page)).toHaveCount(2);
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  await page.getByRole('button', { name: 'Clip video 2 of 2' }).click();
  await waitForBarKind(page, 'ready');
  await page.locator('momentsnip-bar button.play').click();
  await expect.poll(() => page.locator('#second').evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  expect(await page.locator('#first').evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(2, 1);
});

test('several videos by keyboard: focus on the first pill, distinct names, Tab then Enter opens the bar on that video', async () => {
  const page = await session.context.newPage();
  await openTwoVideos(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(pills(page)).toHaveCount(2);

  // Focus moved to the first pill.
  await expect.poll(() => focusedPill(page)).toBe('Clip video 1 of 2');
  const names = await page.locator('momentsnip-pill .p').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(names).toEqual(['Clip video 1 of 2', 'Clip video 2 of 2']);
  // Real buttons with those names for assistive technology.
  await expect(page.getByRole('button', { name: 'Clip video 2 of 2' })).toHaveCount(1);

  // Tab reaches the second pill; Enter opens the bar on the second video (short.mp4, 3 s).
  await page.keyboard.press('Tab');
  await expect.poll(() => focusedPill(page)).toBe('Clip video 2 of 2');
  await page.keyboard.press('Enter');
  await waitForBarKind(page, 'ready');
  await expect(pills(page)).toHaveCount(0);
  await expect(page.locator('momentsnip-hint')).toHaveCount(0);
  const second = await page.evaluate(() => document.querySelector<HTMLVideoElement>('#second')!.duration);
  await expect.poll(async () => (await slider(page, 'end')).max).toBeCloseTo(second, 2);
});

test('several videos by keyboard: Esc leaves the picker without a bar; Enter on the first pill opens that video', async () => {
  const page = await session.context.newPage();
  await openTwoVideos(page);
  await page.evaluate(() => {
    const w = window as unknown as { escs: number };
    w.escs = 0;
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') w.escs++;
    });
  });
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect.poll(() => focusedPill(page)).toBe('Clip video 1 of 2');

  // Esc: pills and hint go, nothing opens, and the picker consumed the key (the page never saw it).
  await page.keyboard.press('Escape');
  await expect(pills(page)).toHaveCount(0);
  await expect(page.locator('momentsnip-hint')).toHaveCount(0);
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { escs: number }).escs)).toBe(0);

  // Again, and Enter on the first pill: the bar opens on the first video (120 s).
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect.poll(() => focusedPill(page)).toBe('Clip video 1 of 2');
  await page.keyboard.press('Enter');
  await waitForBarKind(page, 'ready');
  await expect.poll(async () => (await slider(page, 'end')).max).toBeCloseTo(120, 0);
  await expect(pills(page)).toHaveCount(0);
});

// --- pills and bars across frames (this round: open: true, cross-frame Esc, numbering) ---------------------

/** Puts keyboard focus on the page's "Home" link, the element focus must come back to. */
async function focusHome(page: Page): Promise<void> {
  await page.locator('header a', { hasText: 'Home' }).focus();
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Home');
}

async function openWatchParty(page: Page): Promise<Frame> {
  await page.goto(`${server.url}/pages/video-and-frame.html`);
  await waitForVideo(page);
  return childFrame(page);
}

test('a bar open on the video in a frame: activating the tab again shows no pills, no second bar, and puts focus in that bar', async () => {
  const page = await session.context.newPage();
  const child = await openWatchParty(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await child.locator('momentsnip-pill .p').click();
  await expect(child.locator('momentsnip-bar section.bar[data-kind="ready"]')).toBeVisible();

  // The user goes back to the top page, then invokes Momentsnip again (toolbar, shortcut).
  await focusHome(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect
    .poll(() => child.evaluate(() => document.hasFocus() && document.activeElement?.localName === 'momentsnip-bar'))
    .toBe(true);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('player');
  // Give pills or a second bar every chance to appear.
  await page.waitForTimeout(500);
  const bars = await countEverywhere(page, 'momentsnip-bar');
  const shown = await countEverywhere(page, 'momentsnip-pill');
  console.log(`[frames] second activation: pills ${JSON.stringify(shown.byFrame)}, bars ${JSON.stringify(bars.byFrame)}`);
  expect(shown.total).toBe(0);
  expect((await countEverywhere(page, 'momentsnip-hint')).total).toBe(0);
  expect(bars.total).toBe(1);
  expect(bars.byFrame.top).toBe(0);
});

test('pills in the top page and in a frame: Esc in the top page removes pills and hint in both and gives focus back', async () => {
  const page = await session.context.newPage();
  const child = await openWatchParty(page);
  await focusHome(page);

  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(page.locator('momentsnip-pill')).toHaveCount(1);
  await expect(child.locator('momentsnip-pill')).toHaveCount(1);
  await expect(child.locator('momentsnip-hint')).toHaveCount(1);
  // Only the frame with pill 1 takes focus, so the key goes to the top page.
  await expect.poll(() => focusedPill(page)).toBe('Clip video 1 of 2');

  await page.keyboard.press('Escape');
  for (const f of [page.mainFrame(), child]) {
    await expect(f.locator('momentsnip-pill')).toHaveCount(0);
    await expect(f.locator('momentsnip-hint')).toHaveCount(0);
  }
  expect((await countEverywhere(page, 'momentsnip-bar')).total).toBe(0);
  await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Home');
});

for (const layout of ['two players', 'page and frame'] as const) {
  test(`a repeat activation, then Esc, gives focus back where it was before the first (${layout})`, async () => {
    const page = await session.context.newPage();
    if (layout === 'two players') await openTwoVideos(page);
    else await openWatchParty(page);
    // Without scrolling: the two players stay where openTwoVideos put them.
    await page.evaluate(() => document.querySelector<HTMLElement>('header a')!.focus({ preventScroll: true }));
    for (let i = 0; i < 2; i++) {
      expect(await activate(session, page)).toEqual({ ok: true });
      await expect.poll(async () => (await countEverywhere(page, 'momentsnip-pill')).total).toBe(2);
      await expect.poll(() => focusedPill(page)).toBe('Clip video 1 of 2');
    }
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await countEverywhere(page, 'momentsnip-pill')).total).toBe(0);
    expect((await countEverywhere(page, 'momentsnip-bar')).total).toBe(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe('Home');
  });
}

test('pills across frames have different accessible names: "Clip video 1 of 2" and "Clip video 2 of 2"', async () => {
  const page = await session.context.newPage();
  const child = await openWatchParty(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(page.locator('momentsnip-pill')).toHaveCount(1);
  await expect(child.locator('momentsnip-pill')).toHaveCount(1);

  const top = await page.locator('momentsnip-pill .p').getAttribute('aria-label');
  const framed = await child.locator('momentsnip-pill .p').getAttribute('aria-label');
  console.log(`[frames] pill names: top "${top}", frame "${framed}"`);
  expect([top, framed].sort()).toEqual(['Clip video 1 of 2', 'Clip video 2 of 2']);
  expect(top).not.toBe(framed);
  // Real buttons with those names, one in each frame.
  await expect(page.getByRole('button', { name: top! })).toHaveCount(1);
  await expect(child.getByRole('button', { name: framed! })).toHaveCount(1);
});

test('removing the videos while picking ends the picker on a same-document navigation', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/two-videos.html`);
  await waitForVideo(page, '#first');
  await waitForVideo(page, '#second');
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(pills(page)).toHaveCount(2);
  await page.evaluate(() => {
    history.pushState({}, '', '/next');
    for (const v of document.querySelectorAll('video')) v.remove();
  });
  await expect(page.locator('momentsnip-pill, momentsnip-hint, momentsnip-bar')).toHaveCount(0);
});

test('removing one player ends the numbered pick across frames and permits a fresh choice', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/video-and-frame.html`);
  await waitForVideo(page);
  const child = await childFrame(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(pills(page)).toHaveCount(1);
  await expect(child.locator('momentsnip-pill')).toHaveCount(1);

  await page.evaluate(() => document.querySelector('video')!.remove());
  for (const frame of [page, child]) {
    await expect(frame.locator('momentsnip-pill, momentsnip-hint, momentsnip-bar')).toHaveCount(0);
  }
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(child.locator('momentsnip-bar')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(child.locator('momentsnip-bar')).toHaveCount(0);
});

for (const change of ['remove', 'navigate'] as const) {
  test(`a child frame leaving the numbered picker cancels the stale choices (${change})`, async () => {
    const page = await session.context.newPage();
    await page.goto(`${server.url}/pages/video-and-frame.html`);
    await waitForVideo(page);
    const child = await childFrame(page);
    expect(await activate(session, page)).toEqual({ ok: true });
    await expect(pills(page)).toHaveCount(1);
    await expect(child.locator('momentsnip-pill')).toHaveCount(1);

    if (change === 'remove') await page.locator('iframe').evaluate((el) => el.remove());
    else await child.goto(`${server.url}/pages/tiny.html`);
    await expect(page.locator('momentsnip-pill, momentsnip-hint, momentsnip-bar')).toHaveCount(0);

    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
  });
}
