// "Work on all sites" (dist/e2e-power) and the blocked-host list (R8; e2e builds block blocked.localhost):
// no Clip button and nothing in the request registry for a blocked page, its subdomains, a player embedded
// in it or a redirect from it, with an allowed page beside each as the positive control. Then: turning the
// grant off removes a Clip button that is already showing, without moving the pointer.
import { expect, test, type Page } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, pills, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { FrameProbe, powerReady, registryMirror, registeredScripts, tabIdOf } from '../helpers/power';

let server: FixtureServer;
let embed: FixtureServer;
let hops: http.Server;
let hopUrl: string;
let session: ExtensionSession;
let ext: string;

test.beforeAll(async () => {
  server = await startFixtureServer();
  embed = await startFixtureServer();
  // Only the two local fixtures can be redirect targets.
  hops = http.createServer((req, res) => {
    if (req.url === '/empty') return void res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Allowed</title>');
    if (req.url === '/opaque') {
      return void res.writeHead(302, { Location: `${server.url}/media/hls-fmp4/index.m3u8`, 'Access-Control-Allow-Origin': '*' }).end();
    }
    if (req.url?.startsWith('/nested/')) {
      const host = req.url.endsWith('/blocked') ? `blocked.localhost:${hopUrl.split(':')[1]}` : hopUrl;
      const src = req.url.endsWith('/middle') ? `${embed.url}/pages/mp4.html` : `http://${host}/nested/middle`;
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      return void res.end(`<iframe width="900" height="700" src="${src}"></iframe>`);
    }
    const target = req.url === '/hop/source/faststart.mp4' ? server
      : req.url === '/hop/embed/faststart.mp4' ? embed : undefined;
    if (!target) return void res.writeHead(404).end();
    res.writeHead(302, { Location: `${target.url}/media/faststart.mp4`, 'Access-Control-Allow-Origin': '*' }).end();
  });
  await new Promise<void>((ok) => hops.listen(0, '127.0.0.1', ok));
  hopUrl = `127.0.0.1:${(hops.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  await server?.close();
  await embed?.close();
  // Chromium can leave a speculative connection open without sending a request.
  if (hops) await new Promise<void>((ok) => {
    hops.close(() => ok());
    hops.closeAllConnections();
  });
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e-power');
  ext = `chrome-extension://${session.extensionId}/`;
  await powerReady(session.worker);
});
test.afterEach(async () => {
  await session?.close();
});

const blockedOrigin = (s: FixtureServer, sub = ''): string => `http://${sub}blocked.localhost:${s.port}`;
/** Every URL the registry's session mirror holds for `tabId` (all frames). */
const mirrored = async (tabId: number): Promise<string[]> =>
  (await registryMirror(session.worker)).filter(([t]) => t === tabId).flatMap(([, frames]) => frames.flatMap(([, e]) => e.map((x) => x.url)));
const allMirrored = async (): Promise<string[]> =>
  (await registryMirror(session.worker)).flatMap(([, frames]) => frames.flatMap(([, e]) => e.map((x) => x.url)));

/** Rests the pointer on the video (in `page` or its #player frame) past boot.js's 300 ms and the worker's answer. */
async function rest(page: Page, inFrame = false): Promise<void> {
  await page.bringToFront();
  await page.mouse.move(1, 1);
  await (inFrame ? page.frameLocator('#player').locator('video') : page.locator('video')).hover();
  await page.waitForTimeout(1000);
}

async function open(url: string, inFrame = false): Promise<Page> {
  const page = await session.context.newPage();
  await page.goto(url);
  if (inFrame) await page.frameLocator('#player').locator('video').waitFor();
  else await waitForVideo(page);
  return page;
}

test('a blocked host and its subdomains get no boot.js, no Clip button and no registry entry; an allowed page beside them gets all three', async () => {
  expect((await registeredScripts(session.worker))[0]?.excludeMatches).toEqual(['*://*.blocked.localhost/*']);
  const tabs: number[] = [];
  for (const origin of [blockedOrigin(server), blockedOrigin(server, 'sub.'), blockedOrigin(server, 'a.b.')]) {
    const page = await session.context.newPage();
    const probe = await FrameProbe.attach(session.context, page);
    await page.goto(`${origin}/pages/mp4.html`);
    await waitForVideo(page);
    expect(probe.scriptUrls(ext), origin).toEqual([]);
    await rest(page);
    await expect(pills(page), origin).toHaveCount(0);
    tabs.push(await tabIdOf(session.worker, page.url()));
    await probe.detach();
  }

  // Positive control, loaded after them: boot.js, a Clip button and its MP4 in the registry.
  const allowed = await session.context.newPage();
  const probe = await FrameProbe.attach(session.context, allowed);
  await allowed.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(allowed);
  await expect.poll(() => probe.scriptUrls(ext)).toEqual([`${ext}content/boot.js`]);
  await rest(allowed);
  await expect(pills(allowed)).toHaveCount(1);
  const allowedTab = await tabIdOf(session.worker, allowed.url());
  await expect.poll(() => mirrored(allowedTab)).toEqual([`${server.url}/media/faststart.mp4`]);
  await probe.detach();

  // The blocked pages' requests came first, so the worker has handled them by now.
  for (const t of tabs) expect(await mirrored(t)).toEqual([]);
  expect((await allMirrored()).filter((u) => new URL(u).hostname.endsWith('blocked.localhost'))).toEqual([]);
});

test('an allowed player embedded in a blocked page gets no Clip button and no registry entry; embedded in an allowed page it gets both', async () => {
  // A blocked page embedding an allowed player: boot.js runs in the player's frame (its address is
  // allowed) but the worker answers "off" for any frame of a tab showing a blocked page.
  const inBlocked = await open(`${blockedOrigin(server)}/pages/iframe.html?embed=${encodeURIComponent(embed.url)}`, true);
  await rest(inBlocked, true);
  await expect(inBlocked.frameLocator('#player').locator('momentsnip-pill')).toHaveCount(0);
  const blockedTab = await tabIdOf(session.worker, inBlocked.url());

  // An allowed page embedding a blocked player: nothing in that frame.
  const blockedPlayer = await open(`${server.url}/pages/iframe.html?embed=${encodeURIComponent(blockedOrigin(embed))}`, true);
  await rest(blockedPlayer, true);
  await expect(blockedPlayer.frameLocator('#player').locator('momentsnip-pill')).toHaveCount(0);
  const blockedPlayerTab = await tabIdOf(session.worker, blockedPlayer.url());

  // Positive control: the same allowed player embedded in an allowed page of another site.
  const top = new URL(server.url);
  top.hostname = 'localhost';
  const control = await open(`${top.origin}/pages/iframe.html?embed=${encodeURIComponent(embed.url)}`, true);
  await rest(control, true);
  await expect(control.frameLocator('#player').locator('momentsnip-pill')).toHaveCount(1);
  const controlTab = await tabIdOf(session.worker, control.url());
  await expect.poll(() => mirrored(controlTab)).toEqual([`${embed.url}/media/faststart.mp4`]);

  expect(await mirrored(blockedTab)).toEqual([]);
  expect(await mirrored(blockedPlayerTab)).toEqual([]);

  // An explicit start (the shortcut's path) on the same tabs: the bar stops inside the blocked page and
  // opens normally in the control.
  const frameBar = (p: Page) => p.frameLocator('#player').locator('momentsnip-bar section.bar');
  expect(await activate(session, inBlocked)).toEqual({ ok: true });
  await expect(frameBar(inBlocked)).toHaveAttribute('data-kind', 'stop');
  await expect(frameBar(inBlocked)).toContainText('turned off for this player');
  expect(await activate(session, control)).toEqual({ ok: true });
  await expect(frameBar(control)).toHaveAttribute('data-kind', 'ready', { timeout: 30_000 });
});

test('an allowed player under a blocked middle frame stays excluded across history navigation', async () => {
  const page = await session.context.newPage();
  const frame = page.frameLocator('iframe').frameLocator('iframe');
  const tab = async () => mirrored(await tabIdOf(session.worker, page.url()));
  async function hover(count: number) {
    await page.mouse.move(1, 1);
    await frame.locator('video').hover();
    await page.waitForTimeout(800);
    await expect(frame.locator('momentsnip-pill')).toHaveCount(count);
  }
  await page.goto(`http://${hopUrl}/nested/blocked`);
  await hover(0);
  expect(await tab()).toEqual([]);
  await page.goto(`http://${hopUrl}/nested/allowed`);
  await hover(1);
  await expect.poll(tab).toEqual([`${embed.url}/media/faststart.mp4`]);
  await page.goBack();
  await hover(0);
  await expect.poll(tab).toEqual([]);
});

test('the registry keeps no blocked media address and nothing a blocked address redirects to; the allowed playlist beside them is kept', async () => {
  const unknown = await fetch(`http://${hopUrl}/hop/example.invalid/faststart.mp4`, { redirect: 'manual' });
  expect(unknown.status).toBe(404);
  expect(unknown.headers.has('location')).toBe(false);

  // A blocked playlist played by an allowed page.
  const blockedMedia = await open(`${server.url}/pages/hls.html?playlist=${encodeURIComponent(`${blockedOrigin(server)}/media/hls-fmp4/index.m3u8`)}`);
  const blockedMediaTab = await tabIdOf(session.worker, blockedMedia.url());
  // An allowed MP4 reached through a redirect from a blocked address (the hop server answers on both names).
  const hop = `http://blocked.localhost:${hopUrl.split(':')[1]}/hop/source/`;
  const fromBlocked = await open(`${server.url}/pages/mp4.html?media=${encodeURIComponent(hop)}`);
  const fromBlockedTab = await tabIdOf(session.worker, fromBlocked.url());

  // A script can fetch an extensionless blocked URL that redirects to an allowed playlist.
  const scriptPage = await session.context.newPage();
  await scriptPage.goto(`http://${hopUrl}/empty`);
  const scriptTab = await tabIdOf(session.worker, scriptPage.url());
  const reached = scriptPage.waitForResponse(`${server.url}/media/hls-fmp4/index.m3u8`);
  await scriptPage.evaluate(async (url) => { await fetch(url, { mode: 'no-cors' }); }, new URL('/opaque', hop).href);
  expect((await reached).ok()).toBe(true);

  // Positive controls: the allowed playlist, and an allowed redirect to an allowed MP4.
  const control = await open(`${server.url}/pages/hls.html`);
  const controlTab = await tabIdOf(session.worker, control.url());
  await expect.poll(() => mirrored(controlTab)).toEqual([`${server.url}/media/hls-fmp4/index.m3u8`]);
  const allowedHop = await open(`${server.url}/pages/mp4.html?media=${encodeURIComponent(`http://${hopUrl}/hop/embed/`)}`);
  const allowedHopTab = await tabIdOf(session.worker, allowedHop.url());
  await expect.poll(() => mirrored(allowedHopTab)).toEqual([`${embed.url}/media/faststart.mp4`]);

  expect(await mirrored(blockedMediaTab)).toEqual([]);
  expect(await mirrored(fromBlockedTab)).toEqual([]);
  expect(await mirrored(scriptTab)).toEqual([]);
});

test('turning the grant off removes a Clip button that is already showing, without the pointer moving (CA-15)', async () => {
  // Chrome's own "Site access" control, opened before the pointer rests so nothing takes focus later.
  const settings = await session.context.newPage();
  await settings.goto(`chrome://extensions/?id=${session.extensionId}`);

  const page = await open(`${server.url}/pages/mp4.html`);
  await rest(page);
  await expect(pills(page)).toHaveCount(1);

  const t0 = Date.now();
  await settings.evaluate(
    (id) =>
      (chrome as unknown as { developerPrivate: { updateExtensionConfiguration(u: object): Promise<void> } }).developerPrivate
        .updateExtensionConfiguration({ extensionId: id, hostAccess: 'ON_CLICK' }),
    session.extensionId,
  );
  await expect(pills(page)).toHaveCount(0, { timeout: 2000 });
  console.log(`[ca-15] Clip button gone ${Date.now() - t0} ms after the grant was removed`);
  // And none comes back on the same video.
  await page.mouse.move(1, 1);
  await page.locator('video').hover();
  await page.waitForTimeout(1000);
  await expect(pills(page)).toHaveCount(0);
});
