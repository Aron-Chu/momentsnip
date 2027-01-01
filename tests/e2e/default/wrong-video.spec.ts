// Pages that change or crowd their players around a choice: Momentsnip never saves a video other than the one
// the user pointed at. When it cannot tell, it saves nothing.
import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { ROOT, activate, launchWithExtension, pills, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { actionButton, collectDownloads, dragRange, message, modeChip, stopMessage } from '../helpers/bar';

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

const NOTHING =
  "Momentsnip can't find a file to copy for this video. Open settings, turn on Work on all sites, then reload this page.";
const ASKS = 'The video changed, so the range was reset. Choose a section again.';
const CHANGED = 'The player changed before the clip was saved. Open Momentsnip on the new video and try again.';

async function open(path: string, ...players: string[]): Promise<Page> {
  const page = await session.context.newPage();
  await page.goto(server.url + path);
  for (const selector of players.length ? players : ['video']) await waitForVideo(page, selector);
  return page;
}

/** Media bytes asked for by a script, so by Momentsnip or the page's own requests, not by a player. */
const copied = () => server.requests.filter((r) => r.dest === 'empty' && /\.(?:m4s|mp4|ts|key|bin)$/.test(r.path));

/** The page asks for `path` itself, as a player or a preview would. */
async function pageFetches(page: Page, path: string): Promise<void> {
  await page.evaluate(async (url) => { await (await fetch(url)).arrayBuffer(); }, path);
  await expect.poll(() => page.evaluate((url) => performance.getEntriesByType('resource').some((r) => r.name.endsWith(url)), path)).toBe(true);
}

// Slowed down, 'loadstart' comes 200 ms and more after the player took the next file: Save must not trust that it will say so.
for (const slow of [1, 6]) test(`the player moves on to the next video before Save: a Save meant for the last one saves nothing${slow > 1 ? ', on a slow page' : ''}`, async () => {
  const page = await open('/pages/mp4.html');
  const downloads = collectDownloads(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  const save = (await saveButton(page).boundingBox())!;
  const at = [save.x + save.width / 2, save.y + save.height / 2] as const;
  const cdp = await session.context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow });
  await page.mouse.move(...at);
  await page.evaluate(() => new Promise<void>((resolve) => {
    const v = document.querySelector('video')!;
    v.addEventListener('emptied', () => resolve(), { once: true });
    v.src = '/media/moov-end.mp4';
  }));
  await page.mouse.click(...at);
  // The new address can come a moment after 'emptied'. A click in between starts a save, which then stops and says so.
  await expect(message(page)).toHaveText(/^(The video changed, so the range was reset\.|The player changed before the clip was saved\.) /);
  await page.waitForTimeout(1000);
  expect(downloads).toHaveLength(0);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await page.waitForTimeout(1000);
  // Pressing the same button again is no answer, however often.
  for (let i = 0; i < 2; i++) {
    await saveButton(page).click();
    await expect(message(page)).toHaveText(ASKS);
    await page.waitForTimeout(500);
  }
  expect(downloads).toHaveLength(0);
  await actionButton(page, 'Save this one anyway').click();
  await waitForBarKind(page, 'saved');
  expect(downloads).toHaveLength(1);
});

/** Two films of one length, size and rate: only what is in them tells them apart. */
const films = { one: ['testsrc2', 440], two: ['mandelbrot', 200] } as const;
type Film = keyof typeof films;
const twin = (film: Film): string => `twin-${process.pid}-${film}.mp4`;
const twinPath = (film: Film): string => join(ROOT, 'tests/fixtures/media', twin(film));
const ffmpeg = (...args: string[]): Buffer => execFileSync('ffmpeg', ['-v', 'error', ...args], { maxBuffer: 1e9 });
const pictures = (path: string): string[] =>
  ffmpeg('-i', path, '-map', '0:v', '-f', 'framemd5', '-').toString().split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1)!.trim());
const sound = (path: string): Buffer => ffmpeg('-i', path, '-map', '0:a', '-f', 's16le', '-');

test.describe('a feed gives its player another film of the same length', () => {
  test.beforeAll(() => {
    for (const film of ['one', 'two'] as const) {
      const [picture, hertz] = films[film];
      // Without noise substitution, which a decoder fills in by where it began.
      ffmpeg('-y', '-f', 'lavfi', '-i', `${picture}=size=320x180:rate=25`, '-f', 'lavfi', '-i', `sine=frequency=${hertz}:sample_rate=48000:beep_factor=4`, '-t', '12',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-aac_pns', '0', '-movflags', '+faststart', twinPath(film));
    }
  });
  test.afterAll(async () => {
    for (const film of ['one', 'two'] as const) await rm(twinPath(film), { force: true });
  });

  /** Every picture and the sound of the clip are `film`'s, and none are the other's. */
  function onlyFrom(path: string, film: Film): void {
    const clip = pictures(path), heard = sound(path);
    expect(clip.length).toBeGreaterThan(25);
    // A second from the middle: the first packets of a copy are decoded without the ones before them.
    const middle = heard.subarray((heard.length >> 3) << 2, ((heard.length >> 3) << 2) + 96_000);
    for (const f of ['one', 'two'] as const) {
      const all = pictures(twinPath(f));
      expect(all.length).toBe(300);
      const at = all.indexOf(clip[0]!);
      expect(at >= 0 && clip.every((p, i) => p === all[at + i]), 'pictures of ' + f).toBe(f === film);
      expect(sound(twinPath(f)).includes(middle), 'sound of ' + f).toBe(f === film);
    }
  }

  for (const answer of ['the button', 'a new section'] as const) test(`it is saved only after ${answer} says so`, async () => {
    const page = await session.context.newPage();
    await page.goto(server.url + '/pages/two-videos.html');
    /** Both players are used again, as a feed does it: each goes on with the film the other had. */
    const show = (first: Film, second: Film) => page.evaluate(([a, b]) => {
      for (const [id, src] of [['first', a], ['second', b]] as const) document.querySelector<HTMLVideoElement>('#' + id)!.src = '/media/' + src;
    }, [twin(first), twin(second)] as const);
    await show('two', 'one');
    for (const id of ['#first', '#second']) await waitForVideo(page, id);
    await page.locator('#second').scrollIntoViewIfNeeded();
    const downloads = collectDownloads(page);
    const srcUrl = await page.locator('#second').evaluate((v: HTMLVideoElement) => v.currentSrc);
    expect(await activate(session, page, { frameId: 0, srcUrl })).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
    await dragRange(page, 2, 6, [0, 12]);
    await show('one', 'two');
    await expect(message(page)).toHaveText(ASKS);
    await page.waitForTimeout(1100);
    server.resetLog();
    await saveButton(page).click();
    await expect(actionButton(page, 'Save this one anyway')).toBeVisible();
    await page.waitForTimeout(500);
    expect(copied()).toHaveLength(0);
    expect(downloads).toHaveLength(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(600);
      const box = (await page.locator('momentsnip-bar section.bar').boundingBox())!;
      const act = (await actionButton(page, 'Save this one anyway').boundingBox())!;
      expect(box.x >= 0 && box.x + box.width <= width && act.x >= box.x && act.x + act.width <= box.x + box.width).toBe(true);
      if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `changed-${width}.png`) });
    }
    if (answer === 'the button') await actionButton(page, 'Save this one anyway').click();
    else {
      await dragRange(page, 3, 7, [0, 12]);
      await saveButton(page).click();
    }
    await waitForBarKind(page, 'saved');
    expect(downloads).toHaveLength(1);
    onlyFrom((await downloads[0]!.path())!, 'two');
    await page.close();
  });
});

test('a numbered choice ends when a feed gives one of its players another file', async () => {
  const page = await open('/pages/two-videos.html', '#first', '#second');
  const downloads = collectDownloads(page);
  await page.evaluate(() => document.querySelector('#first')!.scrollIntoView({ block: 'start' }));
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(pills(page)).toHaveCount(2);
  const pill = (await page.getByRole('button', { name: 'Clip video 1 of 2' }).boundingBox())!;
  await page.locator('#first').evaluate((v: HTMLVideoElement) => { v.src = '/media/moov-end.mp4'; });
  await page.mouse.click(pill.x + pill.width / 2, pill.y + pill.height / 2);
  await expect(pills(page)).toHaveCount(0);
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  expect(downloads).toHaveLength(0);
});

test('right-clicked, and gone before the menu was used: another player is not opened in its place', async () => {
  const page = await open('/pages/two-videos.html', '#first', '#second');
  const srcUrl = await page.locator('#first').evaluate((v: HTMLVideoElement) => v.currentSrc);
  await page.locator('#first').evaluate((v) => v.remove());
  await page.locator('#second').scrollIntoViewIfNeeded();
  expect(await activate(session, page, { frameId: 0, srcUrl })).toEqual({ ok: true });
  await waitForBarKind(page, 'stop');
  await expect(stopMessage(page)).toHaveText(CHANGED);
  await expect(saveButton(page)).toBeHidden();
  await expect(pills(page)).toHaveCount(0);
});

test('a small looping film beside a player that hides its file is never taken for that file', async () => {
  const page = await open('/pages/blob-only.html');
  await page.evaluate(async () => {
    const hero = document.createElement('video');
    hero.id = 'hero';
    hero.muted = hero.loop = true;
    hero.style.cssText = 'position:fixed;top:0;left:0;width:160px;height:90px';
    hero.src = '/media/short.mp4';
    document.body.append(hero);
    await hero.play();
  });
  await pageFetches(page, '/media/short.mp4');
  server.resetLog();
  const downloads = collectDownloads(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText(NOTHING);
  await expect(modeChip(page).locator('.chip')).toHaveCount(0);
  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  expect(copied()).toHaveLength(0);
  expect(downloads).toHaveLength(0);
});

test('another playlist of the same length, asked for later: the one whose pieces the player loaded is saved', async () => {
  const page = await open('/pages/hls.html');
  await pageFetches(page, '/media/hls-ts/index.m3u8');
  await pageFetches(page, '/media/hls-fmp4/index.m3u8?other=1');
  server.resetLog();
  const downloads = collectDownloads(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await saveButton(page).click();
  await waitForBarKind(page, 'saved');
  expect(downloads).toHaveLength(1);
  expect(copied().length).toBeGreaterThan(0);
  expect(copied().filter((r) => !r.path.startsWith('/media/hls-fmp4/'))).toHaveLength(0);
});

test('two playlists of one length and no sign of which one plays: not one piece of either is taken on a guess', async () => {
  const page = await open('/pages/hls.html');
  await page.evaluate(() => performance.clearResourceTimings());
  await pageFetches(page, '/media/hls-ts/index.m3u8');
  await pageFetches(page, '/media/hls-fmp4/index.m3u8');
  server.resetLog();
  const downloads = collectDownloads(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'notice');
  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  expect(copied()).toHaveLength(0);
  expect(downloads).toHaveLength(0);
});

test('an encrypted playlist of the same length on the page: a stop, and neither its key nor a segment is read', async () => {
  const page = await open('/pages/hls.html');
  await pageFetches(page, '/media/hls-aes/index.m3u8');
  server.resetLog();
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'stop');
  await expect(stopMessage(page)).toHaveText("This video is protected and can't be clipped.");
  await expect(saveButton(page)).toBeHidden();
  await expect(page.locator('momentsnip-bar button', { hasText: /record/i })).toHaveCount(0);
  expect(server.requests.filter((r) => r.path.startsWith('/media/hls-aes/') && !r.path.endsWith('.m3u8'))).toHaveLength(0);
});
