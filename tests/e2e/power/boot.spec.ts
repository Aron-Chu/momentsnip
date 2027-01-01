// "Work on all sites" (dist/e2e-power): content/boot.js, the hover Clip pill, and what boot.js costs a page.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { slider } from '../helpers/bar';
import { activate, bar, launchWithExtension, pills, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { FrameProbe, registeredScripts } from '../helpers/power';

let server: FixtureServer;
let embed: FixtureServer;
let session: ExtensionSession;
let ext: string;

test.beforeAll(async () => {
  server = await startFixtureServer();
  embed = await startFixtureServer();
});
test.afterAll(async () => {
  await server?.close();
  await embed?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e-power');
  ext = `chrome-extension://${session.extensionId}/`;
  // syncPower runs on install; the registration is what every page load depends on.
  await expect.poll(() => registeredScripts(session.worker)).toEqual([
    // Never on a blocked host or its subdomains (R8; e2e builds block blocked.localhost).
    { id: 'pc-boot', js: ['content/boot.js'], allFrames: true, matches: ['<all_urls>'], excludeMatches: ['*://*.blocked.localhost/*'] },
  ]);
});
test.afterEach(async () => {
  await session?.close();
});

const BOOT = (): string => `${ext}content/boot.js`;
/** Listeners the extension's isolated world added to `document` / `window` in this frame. */
const extListeners = async (probe: FrameProbe) => (await probe.listeners(ext)).filter((l) => l.world !== 'main');
/** What boot.js may add while idle: passive capture pointerover, pause and contextmenu listeners on document, nothing on window. */
const BOOT_LISTENERS = () => [
  // Right-click works immediately. Hover is registered only after local preferences allow it.
  { on: 'document', type: 'contextmenu', useCapture: true, passive: true, url: BOOT(), world: ext.replace(/\/$/, '') },
  { on: 'document', type: 'pause', useCapture: true, passive: true, url: BOOT(), world: ext.replace(/\/$/, '') },
  { on: 'document', type: 'pointerover', useCapture: true, passive: true, url: BOOT(), world: ext.replace(/\/$/, '') },
];

/** Records, in the page's own world, every element added after `load` and when the pointer reaches a video. */
async function watchDom(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __added: { name: string; at: number }[]; __loaded: boolean; __over: number[] };
    w.__added = [];
    w.__over = [];
    w.__loaded = false;
    addEventListener('load', () => (w.__loaded = true));
    addEventListener('pointerover', (e) => e.target instanceof HTMLVideoElement && w.__over.push(performance.now()), true);
    new MutationObserver((records) => {
      if (!w.__loaded) return;
      for (const r of records) for (const n of r.addedNodes) w.__added.push({ name: n.nodeName, at: performance.now() });
    }).observe(document, { childList: true, subtree: true });
  });
}

const added = (page: Page): Promise<{ name: string; at: number }[]> =>
  page.evaluate(() => (window as unknown as { __added: { name: string; at: number }[] }).__added);

async function center(page: Page, selector: string): Promise<{ x: number; y: number }> {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`${selector} has no box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const pillButton = (page: Page) => page.locator('momentsnip-pill button');

test('boot.js is registered and runs in the page and in a cross-site frame, with its three document listeners each', async () => {
  // Top page on "localhost", player frame on "127.0.0.1": two sites, so the frame is out of process.
  const top = new URL(server.url);
  top.hostname = 'localhost';
  const page = await session.context.newPage();
  const topProbe = await FrameProbe.attach(session.context, page);
  await page.goto(`${top.origin}/pages/iframe.html?embed=${encodeURIComponent(embed.url)}`);
  const frame = page.frameLocator('#player');
  await frame.locator('video').waitFor();
  const child = page.frames().find((f) => f.url().startsWith(embed.url));
  expect(child, 'the player frame').toBeTruthy();

  await expect.poll(() => topProbe.scriptUrls(ext)).toEqual([BOOT()]);
  await expect.poll(() => extListeners(topProbe)).toEqual(BOOT_LISTENERS());

  const frameProbe = await FrameProbe.attach(session.context, child!);
  await expect.poll(() => frameProbe.scriptUrls(ext)).toEqual([BOOT()]);
  await expect.poll(() => extListeners(frameProbe)).toEqual(BOOT_LISTENERS());

  // And it works there: resting on the embedded video shows the pill inside the frame.
  await frame.locator('video').hover();
  await expect(frame.locator('momentsnip-pill button')).toBeVisible();
  await expect(frame.locator('momentsnip-pill button')).toHaveAccessibleName('Clip this video');
  await topProbe.detach();
  await frameProbe.detach();
});

test('idle boot.js: no timers, no animation frames and no DOM nodes until the pointer rests on a video', async () => {
  const page = await session.context.newPage();
  await watchDom(page);
  const probe = await FrameProbe.attach(session.context, page);
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  await expect.poll(() => probe.scriptUrls(ext)).toEqual([BOOT()]);
  await expect.poll(() => extListeners(probe)).toEqual(BOOT_LISTENERS());

  // An observation window with the page busy but no pointer: play 1.5 s of the video.
  await page.evaluate(() => document.querySelector('video')!.play());
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.currentTime), { timeout: 15_000 }).toBeGreaterThan(1.5);

  expect(probe.timersFrom(ext), 'timers or animation frames from the extension').toEqual([]);
  expect(await added(page), 'elements added after load').toEqual([]);
  expect(await pills(page).count()).toBe(0);

  // Control: the probe does catch each kind of call (here from the page's own world).
  const seen = probe.timers.length;
  // Run the control as a page task. DevTools evaluation can suppress the
  // first instrumentation pause when the command itself installs the timer.
  await page.evaluate(() => new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      clearInterval(setInterval(() => undefined, 1000));
      requestAnimationFrame(() => resolve());
    };
    channel.port2.postMessage(null);
  }));
  await expect.poll(() => new Set(probe.timers.slice(seen).map((t) => t.kind))).toEqual(new Set(['setInterval', 'requestAnimationFrame']));

  // The pointer arrives: exactly one timer from boot.js (the rest delay), then the pill. This also shows the
  // probe does see timers from boot.js's isolated world, so the empty list above is a real measurement.
  const c = await center(page, 'video');
  await page.mouse.move(c.x, c.y);
  await expect(pillButton(page)).toBeVisible();
  expect(probe.timersFrom(ext)).toEqual([{ kind: 'setTimeout', url: BOOT() }]);
  const nodes = await added(page);
  expect(nodes.map((n) => n.name)).toEqual(['MOMENTSNIP-PILL']);
  const over = await page.evaluate(() => (window as unknown as { __over: number[] }).__over);
  expect(over).toHaveLength(1);
  // Not on arrival: only after the pointer rested (REST_MS = 300 in boot.ts).
  expect(nodes[0]!.at - over[0]!).toBeGreaterThanOrEqual(290);
  await probe.detach();
});

test('the pill hides when the pointer leaves the video, and a click opens the bar on that video', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/two-videos.html`);
  await waitForVideo(page, '#first');
  await waitForVideo(page, '#second');

  await page.locator('#first').hover();
  await expect(pillButton(page)).toBeVisible();
  await expect(pills(page)).toHaveCount(1);
  // Leave for the page heading: gone.
  await page.locator('h1').hover();
  await expect(pills(page)).toHaveCount(0);

  // Rest on the second player and click its pill.
  await page.locator('#second').hover();
  await expect(pillButton(page)).toBeVisible();
  await pillButton(page).click();
  await waitForBarKind(page, 'ready');
  await expect(bar(page)).toBeVisible();
  await expect(pills(page)).toHaveCount(0);

  // The bar works on the second video: its timeline ends at that video's duration, not the first's.
  const [first, second] = await page.evaluate(() =>
    ['#first', '#second'].map((s) => document.querySelector<HTMLVideoElement>(s)!.duration),
  );
  expect(Math.abs(first! - second!)).toBeGreaterThan(5);
  const end = await slider(page, 'end');
  expect(end.max).toBeCloseTo(second!, 0);
});

test("a player's layer over the video: the pill shows under it, and a right-click there opens the bar on that video", async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/two-videos.html`);
  await waitForVideo(page, '#first');
  await waitForVideo(page, '#second');
  // A transparent click layer over the second player, as many players put over the picture.
  await page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('#second')!;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:relative;max-width:640px';
    v.before(wrap);
    const layer = document.createElement('div');
    layer.id = 'layer';
    layer.style.cssText = 'position:absolute;inset:0;z-index:1';
    wrap.append(v, layer);
  });
  await waitForVideo(page, '#second');

  await page.locator('#layer').hover();
  await expect(pillButton(page)).toBeVisible();
  await page.locator('h1').hover();
  await expect(pills(page)).toHaveCount(0);
  await page.locator('#layer').hover();
  await expect(pillButton(page)).toBeVisible();

  // Chrome offers the page's menu there (no video under the pointer for it): the activation has a frame, no URL.
  // The menu takes over from the pill.
  await page.locator('#layer').click({ button: 'right' });
  await expect(pills(page)).toHaveCount(0);
  expect(await activate(session, page, { frameId: 0 })).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  // Past the pill's rest delay, none has come back over the player whose bar is open.
  await page.waitForTimeout(600);
  await expect(pills(page)).toHaveCount(0);
  const second = await page.evaluate(() => document.querySelector<HTMLVideoElement>('#second')!.duration);
  expect((await slider(page, 'end')).max).toBeCloseTo(second, 0);
});

test('the pill hides when the page scrolls, not when something beside it scrolls, and stays in view on a player cut off at the top', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/two-videos.html`);
  await waitForVideo(page, '#first');
  await page.evaluate(() => {
    const chat = document.createElement('div');
    chat.id = 'chat';
    chat.style.cssText = 'position:fixed;right:0;top:0;width:120px;height:200px;overflow:auto';
    chat.innerHTML = '<div style="height:2000px"></div>';
    document.body.append(chat, Object.assign(document.createElement('div'), { style: 'height:1500px' }));
  });
  await page.locator('#first').hover();
  await expect(pillButton(page)).toBeVisible();

  // A chat scrolling beside the player: its scroll event has gone by a frame later, and the pill is still there.
  await page.evaluate(
    () =>
      new Promise((done) => {
        const chat = document.getElementById('chat')!;
        chat.addEventListener('scroll', () => requestAnimationFrame(() => done(null)), { once: true });
        chat.scrollTop = 300;
      }),
  );
  await expect(pills(page)).toHaveCount(1);
  // The page scrolling: the pill would stay where the player was, so it goes.
  await page.evaluate(() => scrollBy(0, 40));
  await expect(pills(page)).toHaveCount(0);

  // The player's top above the viewport: the button sits at the top of the part in view.
  await page.evaluate(() => scrollTo(0, document.querySelector('#first')!.getBoundingClientRect().top + scrollY + 150));
  const box = (await page.locator('#first').boundingBox())!;
  expect(box.y).toBeLessThan(0);
  await page.mouse.move(1, 1);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 40);
  await expect(pillButton(page)).toBeVisible();
  expect((await pillButton(page).boundingBox())!.y).toBeGreaterThanOrEqual(0);
});

test('two players of one file: the pill opens the bar on the video it was shown on', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/two-videos.html`);
  await waitForVideo(page, '#first');
  // Both players now play the same file: its address cannot tell them apart.
  await page.evaluate(() => {
    const [a, b] = ['#first', '#second'].map((s) => document.querySelector<HTMLVideoElement>(s)!);
    b!.src = a!.currentSrc;
  });
  await waitForVideo(page, '#second');

  await page.locator('#second').hover();
  await pillButton(page).click();
  await waitForBarKind(page, 'ready');
  // Play selection plays the bar's own video: the second one, not the first with the same address.
  await page.locator('momentsnip-bar button.play').click();
  const paused = (s: string) => page.evaluate((sel) => document.querySelector<HTMLVideoElement>(sel)!.paused, s);
  await expect.poll(() => paused('#second')).toBe(false);
  expect(await paused('#first')).toBe(true);
});

test('no pill on a tiny video, and none on a blocked host', async () => {
  // Tiny: boot.js sees the pointer but starts no timer, so no pill can ever follow.
  const tiny = await session.context.newPage();
  const tinyProbe = await FrameProbe.attach(session.context, tiny);
  await tiny.goto(`${server.url}/pages/tiny.html`);
  await waitForVideo(tiny, '#tiny');
  await expect.poll(() => tinyProbe.scriptUrls(ext)).toEqual([BOOT()]);
  await expect.poll(() => extListeners(tinyProbe)).toEqual(BOOT_LISTENERS());
  await tiny.locator('#tiny').hover();
  await tiny.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
  expect(tinyProbe.timersFrom(ext)).toEqual([]);
  await expect(pills(tiny)).toHaveCount(0);
  await tinyProbe.detach();

  // blocked.localhost (R8 in e2e builds): Chrome does not inject boot.js at all (excludeMatches), so no
  // listener either. tests/e2e/power/blocked.spec.ts covers subdomains, frames and the registry.
  const blocked = await session.context.newPage();
  const probe = await FrameProbe.attach(session.context, blocked);
  await blocked.goto(`http://blocked.localhost:${server.port}/pages/mp4.html`);
  await waitForVideo(blocked);
  expect(probe.scriptUrls(ext)).toEqual([]);
  expect(await extListeners(probe)).toEqual([]);
  await blocked.locator('video').hover();
  await blocked.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
  expect(probe.timersFrom(ext)).toEqual([]);
  await expect(pills(blocked)).toHaveCount(0);
  await probe.detach();
});
