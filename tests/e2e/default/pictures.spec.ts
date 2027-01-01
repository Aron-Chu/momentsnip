// The strip's pictures: they come by themselves, never move the player, stop with the bar, and
// neither slow a save down nor end up in it.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { selectedRange } from '../helpers/bar';
import { decodeFile } from '../helpers/media';

let server: FixtureServer;
let session: ExtensionSession;

test.beforeAll(async () => { server = await startFixtureServer(); });
test.afterAll(() => server?.close());
test.afterEach(() => session?.close());

/** The share of the strip's middle line that shows a colour. Its own marks and greys show none. */
const coloured = (page: Page) =>
  page.locator('momentsnip-bar .tl canvas').evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext('2d')!.getImageData(0, Math.round(c.height / 2), c.width, 1);
    let n = 0;
    for (let i = 0; i < data.length; i += 4) {
      const rgb = [...data.slice(i, i + 3)];
      if (Math.max(...rgb) - Math.min(...rgb) > 60) n++;
    }
    return n / c.width;
  });

async function open(path: string, pictures: boolean): Promise<Page> {
  session = await launchWithExtension('e2e', { pictures });
  const page = await session.context.newPage();
  await page.goto(server.url + path);
  await waitForVideo(page);
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.pause();
    const w = window as unknown as { moves: number };
    w.moves = 0;
    setTimeout(() => { for (const e of ['seeking', 'play']) v.addEventListener(e, () => w.moves++); }, 0);
  });
  server.resetLog();
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready', undefined, true);
  return page;
}

for (const [name, path] of [['a plain file', '/pages/mp4.html'], ['an HLS stream', '/pages/hls.html']] as const) {
  test(`${name}: pictures fill the strip, the player stays where it is, and a save is exact`, async () => {
    const page = await open(path, true);
    await expect.poll(() => coloured(page), { timeout: 15_000 }).toBeGreaterThan(0.5);
    expect(await page.evaluate(() => (window as unknown as { moves: number }).moves)).toBe(0);
    await waitForBarKind(page, 'ready');
    const { start, end } = await selectedRange(page);
    const download = page.waitForEvent('download', { timeout: 45_000 });
    await saveButton(page).click();
    const decoded = decodeFile(await (await download).path());
    expect(decoded.errors).toBe('');
    expect(Math.abs(decoded.seconds - (end - start))).toBeLessThanOrEqual(0.1);
    await waitForBarKind(page, 'saved');
    await page.locator('momentsnip-bar .close').click();
    await expect(page.locator('momentsnip-bar')).toHaveCount(0);
    await page.waitForTimeout(300);
    const read = server.requests.length;
    await page.waitForTimeout(700);
    expect(server.requests.length, 'nothing is read once the bar has closed').toBe(read);
  });
}

test('data saver on: no pictures are read, the strip keeps its time marks', async () => {
  const page = await open('/pages/hls.html', false);
  test.skip(!session.dataSaver, 'this browser cannot be told to save data');
  await page.waitForTimeout(1500);
  expect(server.requests.filter((r) => /\.(m4s|ts|mp4)$/.test(r.path) && !/init\.mp4$/.test(r.path))).toEqual([]);
  expect(await coloured(page)).toBeLessThan(0.2);
});
