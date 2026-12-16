// Review gap (e): a media origin that allows CORS but does not expose Content-Range (the default CORS of
// many CDNs and buckets). The page may read the bytes but not the total size, so the engine must not take
// a capped answer's Content-Length for the file size. Each saved clip must be complete, the selected
// length, and hold exactly the selected frames (matched one by one against faststart.mp4, the same encode).
import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, ROOT, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { message, selectedRange } from '../helpers/bar';
import { decodeFile, locateInSource, probeFile } from '../helpers/media';

const SOURCE = join(ROOT, 'tests', 'fixtures', 'media', 'faststart.mp4');
const FRAME = 1 / 30;
const IN = 70;
const OUT = 85;

let pages: FixtureServer;
let media: FixtureServer;
let session: ExtensionSession;

test.beforeAll(async () => {
  pages = await startFixtureServer();
  media = await startFixtureServer({ exposeHeaders: false });
});
test.afterAll(async () => {
  await pages?.close();
  await media?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e');
});
test.afterEach(async () => {
  await session?.close();
});

async function setInOut(page: Page, start: number, end: number): Promise<void> {
  for (const [t, key] of [
    [start, 'i'],
    [end, 'o'],
  ] as const) {
    await page.evaluate((time) => (document.querySelector('video')!.currentTime = time), t);
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
    await page.keyboard.press(key);
  }
  expect(await selectedRange(page)).toEqual({ start, end });
}

const CASES = [
  { name: 'MP4, index first', path: () => `/pages/mp4.html?media=${encodeURIComponent(media.url)}`, probe: '/media/faststart.mp4' },
  { name: 'MP4, index last', path: () => `/pages/mp4-moov-end.html?media=${encodeURIComponent(media.url)}`, probe: '/media/moov-end.mp4' },
  {
    name: 'HLS, 20 s segments of about 2.4 MB',
    path: () => `/pages/hls.html?playlist=${encodeURIComponent(`${media.url}/big/index.m3u8`)}`,
    probe: '/big/big3.m4s',
  },
];

for (const c of CASES) {
  test(`CORS without an exposed Content-Range, ${c.name}: the saved 15 s clip is complete and exact`, async () => {
    const page = await session.context.newPage();
    await page.goto(`${pages.url}${c.path()}`);
    await waitForVideo(page);
    // The premise: the page may read the media, a ranged answer is 206, but Content-Range is hidden from it.
    const seen = await page.evaluate(async (url) => {
      const res = await fetch(url, { headers: { Range: 'bytes=0-99' } });
      await res.arrayBuffer();
      return { status: res.status, contentRange: res.headers.get('content-range'), length: res.headers.get('content-length') };
    }, `${media.url}${c.probe}`);
    expect(seen).toEqual({ status: 206, contentRange: null, length: '100' });

    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
    await setInOut(page, IN, OUT);

    const download = page.waitForEvent('download', { timeout: 60_000 });
    await saveButton(page).click();
    await expect(page.locator('momentsnip-bar section.bar[data-kind="saved"], momentsnip-bar section.bar[data-kind="notice"]')).toBeAttached({
      timeout: 60_000,
    });
    const kind = await page.locator('momentsnip-bar section.bar').getAttribute('data-kind');
    expect(kind, `save ended in a notice: ${kind === 'notice' ? await message(page).textContent() : ''}`).toBe('saved');
    const file = await (await download).path();

    const info = probeFile(file);
    const decoded = decodeFile(file);
    const where = locateInSource(file, SOURCE);
    console.log(
      `[no-content-range] ${c.name}: ${info.duration.toFixed(3)} s, decoded ${decoded.seconds.toFixed(3)} s, ` +
        `frames ${where.first.toFixed(3)}..${where.last.toFixed(3)} s (${where.frames}, contiguous ${where.contiguous})`,
    );
    expect(info.video, 'video track').toBeDefined();
    expect(info.audio, 'audio track').toBeDefined();
    expect(decoded.errors).toBe('');
    expect(Math.abs(info.duration - (OUT - IN))).toBeLessThanOrEqual(FRAME + 1e-3);
    expect(Math.abs(decoded.seconds - (OUT - IN))).toBeLessThanOrEqual(FRAME + 0.03);
    // Complete: every frame of the selection, in order, none missing. (The fMP4 rendition's timeline sits
    // 2 frames later than faststart.mp4's, so its cut may land up to 2 frames off; see live-rolling.spec.ts.)
    expect(where.contiguous).toBe(true);
    expect(Math.abs(where.first - IN)).toBeLessThanOrEqual(2 * FRAME + 1e-6);
    expect(Math.abs(where.last - (OUT - FRAME))).toBeLessThanOrEqual(2 * FRAME + 1e-6);
    expect(where.frames).toBeGreaterThanOrEqual((OUT - IN) * 30 - 1);
  });
}
