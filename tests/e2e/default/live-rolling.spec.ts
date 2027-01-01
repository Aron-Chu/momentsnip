// Review gap (b): a live HLS playlist that really rolls forward between opening the bar and saving.
// The fixture server's /roll/index.m3u8 is a 5-segment window of hls-fmp4 (4 s segments, media times
// kept), moved on by server.roll(); live.html's tiny player re-reads it every 500 ms like hls.js and
// appends new segments. The saved clip's frames are matched one by one against faststart.mp4 (the same
// encode, so the decoded frames are bit-identical): that tells exactly which source seconds it holds.
import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, ROOT, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { actionButton, collectDownloads, message, modeChip, selectedRange, slider } from '../helpers/bar';
import { decodeFile, locateInSource, probeFile } from '../helpers/media';

const SOURCE = join(ROOT, 'tests', 'fixtures', 'media', 'faststart.mp4');
const FRAME = 1 / 30;

let server: FixtureServer;
let session: ExtensionSession;

test.beforeEach(async () => {
  // A fresh server per test: the rolling window is server state.
  server = await startFixtureServer();
  session = await launchWithExtension('e2e');
});
test.afterEach(async () => {
  await session?.close();
  await server?.close();
});

const seekableEnd = (page: Page) =>
  page.evaluate(() => {
    const v = document.querySelector('video')!;
    return v.seekable.length ? v.seekable.end(v.seekable.length - 1) : 0;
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
}

test('live HLS that rolls forward 8 s after the range is chosen: the clip holds exactly the selected frames', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/live.html?playlist=/roll/index.m3u8&reload=500`);
  await waitForVideo(page);
  // Window at open: segments 10..14 = 40..60 s of the source.
  expect(await page.evaluate(() => document.querySelector('video')!.duration)).toBe(Infinity);
  await expect.poll(() => seekableEnd(page)).toBeCloseTo(60, 1);

  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await expect.poll(async () => (await slider(page, 'end')).max).toBeCloseTo(60, 1);

  await setInOut(page, 50, 58);
  const range = await selectedRange(page);
  expect(range).toEqual({ start: 50, end: 58 });

  // The stream goes on: two new segments, and the first two leave the playlist (now 48..68 s).
  expect(server.roll(2)).toBe(12);
  await expect.poll(() => seekableEnd(page), { timeout: 10_000 }).toBeCloseTo(68, 1);
  // The bar follows the live edge; the chosen range stays where the user put it.
  await expect.poll(async () => (await slider(page, 'end')).max, { timeout: 10_000 }).toBeCloseTo(68, 1);
  expect(await selectedRange(page)).toEqual(range);

  server.resetLog();
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  await expect(page.locator('momentsnip-bar section.bar[data-kind="saved"], momentsnip-bar section.bar[data-kind="notice"]')).toBeAttached({
    timeout: 45_000,
  });
  const kind = await page.locator('momentsnip-bar section.bar').getAttribute('data-kind');
  expect(kind, `save ended in a notice: ${kind === 'notice' ? await message(page).textContent() : ''}`).toBe('saved');
  const file = await (await download).path();

  // The engine read the rolled playlist (it starts at segment 12 now) and only segments 12..14.
  const segs = server.requests.map((r) => /\/seg(\d+)\.m4s$/.exec(r.path)?.[1]).filter(Boolean).map(Number);
  console.log(`[live-roll] segments fetched by the save: ${[...new Set(segs)].join(',')}`);
  expect(server.requests.some((r) => r.path === '/roll/index.m3u8')).toBe(true);
  expect(new Set(segs)).toEqual(new Set([12, 13, 14]));

  const where = locateInSource(file, SOURCE);
  const info = probeFile(file);
  console.log(
    `[live-roll] selected 50-58 s; clip frames are source ${where.first.toFixed(3)}..${where.last.toFixed(3)} s ` +
      `(${where.frames} frames, contiguous ${where.contiguous}), duration ${info.duration} s`,
  );
  expect(where.contiguous).toBe(true);
  // The fMP4 rendition has no edit list, so its frames sit 2 frames (0.067 s) later on the media timeline than in
  // faststart.mp4; the cut lands within 2 frames of the selected second (measured: 1 frame).
  expect(Math.abs(where.first - 50)).toBeLessThanOrEqual(2 * FRAME + 1e-6);
  expect(Math.abs(where.last - (58 - FRAME))).toBeLessThanOrEqual(2 * FRAME + 1e-6);
  expect(Math.abs(info.duration - 8)).toBeLessThanOrEqual(FRAME + 1e-3);
  expect(decodeFile(file).errors).toBe('');
});

// 12-Dec-1 / PC-11: a live section is saved only when all of it is in the playlist as read at Save. The player
// advertises 0..59.9675 s (an infinite MediaSource reports seekable from 0), but the playlist holds only 40..60 s.

/** Puts In or Out at `time` like a user: seek, then I or O. A time before the buffered window never finishes
 *  seeking, so this waits for the 'seeking' event (where the bar reads the playhead), not for 'seeked'. */
async function markAt(page: Page, time: number, key: 'i' | 'o'): Promise<void> {
  await page.evaluate(
    (t) =>
      new Promise<void>((done) => {
        const v = document.querySelector('video')!;
        v.addEventListener('seeking', () => setTimeout(done, 0), { once: true });
        v.currentTime = t;
      }),
    time,
  );
  await page.keyboard.press(key);
}

async function openLive(page: Page, playlist: string): Promise<void> {
  // No ?reload: the playlist stays where it is, so nothing moves between choosing and saving.
  await page.goto(`${server.url}/pages/live.html?playlist=${encodeURIComponent(playlist)}`);
  await waitForVideo(page);
  await expect.poll(() => seekableEnd(page)).toBeCloseTo(60, 1);
  expect(await page.evaluate(() => document.querySelector('video')!.seekable.start(0))).toBe(0);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
}

/** The segment numbers Momentsnip read since the last resetLog (the player re-reads nothing without ?reload). */
const segmentsRead = (): number[] =>
  [...new Set(server.requests.map((r) => /\/seg(\d+)\.m4s$/.exec(r.path)?.[1]).filter(Boolean).map(Number))];

function expectExactClip(file: string, start: number, end: number, tag: string): void {
  const where = locateInSource(file, SOURCE);
  const info = probeFile(file);
  console.log(`[${tag}] selected ${start}-${end} s; clip frames are source ${where.first.toFixed(3)}..${where.last.toFixed(3)} s (${where.frames} frames), duration ${info.duration} s`);
  expect(where.contiguous).toBe(true);
  // The same 2-frame allowance as the roll test above (the fMP4 rendition has no edit list).
  expect(Math.abs(where.first - start)).toBeLessThanOrEqual(2 * FRAME + 1e-6);
  expect(Math.abs(where.last - (end - FRAME))).toBeLessThanOrEqual(2 * FRAME + 1e-6);
  expect(Math.abs(where.frames - (end - start) / FRAME)).toBeLessThanOrEqual(1);
  expect(Math.abs(info.duration - (end - start))).toBeLessThanOrEqual(FRAME + 1e-3);
  expect(decodeFile(file).errors).toBe('');
}

test('35–45 on a playlist of 40–60: refused with the live notice, nothing read or downloaded, the range kept', async () => {
  const page = await session.context.newPage();
  await openLive(page, '/roll/index.m3u8');
  const downloads = collectDownloads(page);
  await markAt(page, 35, 'i');
  await markAt(page, 45, 'o');
  expect(await selectedRange(page)).toEqual({ start: 35, end: 45 });

  server.resetLog();
  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText('The live stream moved on before this section could be saved. Check the range, then save again.');
  await expect(actionButton(page, 'Try again')).toBeVisible();
  // Before: the start was floored to the playlist's 40 s and a 5.03 s file named for ten seconds was saved.
  expect(segmentsRead()).toEqual([]);
  await page.waitForTimeout(500);
  expect(downloads).toHaveLength(0);
  expect(await selectedRange(page)).toEqual({ start: 35, end: 45 });
  await expect(page.locator('momentsnip-bar .toast')).toBeHidden();
});

for (const [start, end] of [
  [40, 50],
  [41, 48],
] as const) {
  test(`${start}–${end} on a playlist of 40–60: saved whole, from the selected frames`, async () => {
    const page = await session.context.newPage();
    await openLive(page, '/roll/index.m3u8');
    await markAt(page, start, 'i');
    await markAt(page, end, 'o');
    expect(await selectedRange(page)).toEqual({ start, end });

    const download = page.waitForEvent('download', { timeout: 45_000 });
    await saveButton(page).click();
    await waitForBarKind(page, 'saved', 45_000);
    expectExactClip(await (await download).path(), start, end, `live-${start}-${end}`);
  });
}

test('a stationary 50–54 at 180p: a 503, then an empty playlist, then Try again saves that quality and section', async () => {
  const page = await session.context.newPage();
  // A master of two labels (360p, 180p) over the same media: the read must be the chosen label's playlist, but
  // the file cannot show a different resolution, and this test does not claim one.
  await openLive(page, '/roll/master.m3u8?media=chunks');
  const downloads = collectDownloads(page);
  await markAt(page, 50, 'i');
  await markAt(page, 54, 'o');
  expect(await selectedRange(page)).toEqual({ start: 50, end: 54 });
  await page.locator('momentsnip-bar button.more').click();
  await modeChip(page).locator('button[aria-haspopup="menu"]').click();
  await page.locator('momentsnip-bar [role="menuitemradio"]', { hasText: '180p' }).click();
  await expect(modeChip(page)).toContainText('180p');

  server.answerChunks('lo', 503, 'empty');
  server.resetLog();
  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText('The download stopped because of a network problem. Check your connection and try again.');

  await actionButton(page, 'Try again').click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText("Couldn't check this quality. Try again.");
  // Nothing was read past the playlists, nothing saved, and the range and quality are as chosen.
  expect(segmentsRead()).toEqual([]);
  expect(downloads).toHaveLength(0);
  expect(await selectedRange(page)).toEqual({ start: 50, end: 54 });
  await expect(modeChip(page)).toContainText('180p');

  server.resetLog();
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await actionButton(page, 'Try again').click();
  await waitForBarKind(page, 'saved', 45_000);
  const file = await (await download).path();
  const lists = server.requests.filter((r) => r.path === '/roll/chunks.m3u8').map((r) => r.search);
  console.log(`[live-quality] playlists read by the save: ${lists.join(' ')}; segments ${segmentsRead().join(',')}`);
  expect(lists).toContain('?v=lo');
  // 12 and 13 hold 48..56 s; 10, the first listed, is read for the track facts (the roll test reads its first too).
  expect(segmentsRead().sort((a, b) => a - b)).toEqual([10, 12, 13]);
  expectExactClip(file, 50, 54, 'live-quality');
});
