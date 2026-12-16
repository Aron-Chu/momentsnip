// Review gap (k): a saved file is only useful if a player can open it. Each one must decode cleanly in
// ffmpeg and play in Chromium's own <video>: metadata loads, the duration is right, and a seek to the
// middle lands on a decoded frame. Covered for a fast copy (MP4 page) and for a recording (blob-only page).
import { expect, test } from '@playwright/test';
import { extname } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { focusedInBar, modeChip, selectedRange } from '../helpers/bar';
import { decodeFile, probeFile } from '../helpers/media';
import { playInChromium } from '../helpers/playback';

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

/** Recorder output repeats timestamps when a real-time capture drops frames; ffmpeg's null muxer reports
 * those, and they are not decode errors (as in record.spec.ts). */
const decodeErrors = (errors: string): string[] =>
  errors
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/non monotonically increasing dts to muxer/.test(l));

test('a fast copy (MP4 page, default range) decodes cleanly and plays and seeks in Chromium', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await expect(modeChip(page)).toContainText('Fast copy');
  const range = await selectedRange(page);
  const length = range.end - range.start;

  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const dl = await download;
  const file = await dl.path();
  await waitForBarKind(page, 'saved');
  expect(extname(dl.suggestedFilename())).toBe('.mp4');

  const media = probeFile(file);
  const frame = 1 / (media.video!.fps || 30);
  expect(decodeErrors(decodeFile(file).errors)).toEqual([]);
  expect(Math.abs(media.duration - length)).toBeLessThanOrEqual(frame + 1e-3);

  const played = await playInChromium(session.context, file, '.mp4');
  console.log(`[playback fast copy] range ${length.toFixed(3)} s, ffprobe ${media.duration} s, chromium ${JSON.stringify(played)}`);
  expect(played.error).toBe(0);
  // The fixture is 640x360; a stream copy keeps it.
  expect([played.width, played.height]).toEqual([640, 360]);
  expect(Math.abs(played.duration - media.duration)).toBeLessThanOrEqual(0.1);
  expect(Math.abs(played.seekedTo - played.duration / 2)).toBeLessThanOrEqual(0.1);
  expect(played.readyStateAfterSeek).toBeGreaterThanOrEqual(2);
});

test('a recording (blob-only page, 4 s) decodes cleanly and plays and seeks in Chromium', async () => {
  const LENGTH = 4;
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/blob-only.html`);
  await expect(page.locator('video')).toHaveAttribute('data-blob-only', 'ready', { timeout: 30_000 });
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await expect(modeChip(page)).toContainText('Real-time recording');
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Home');
  for (let i = 0; i < LENGTH - 1; i++) await page.keyboard.press('Shift+ArrowRight');
  const range = await selectedRange(page);
  expect(range.end - range.start).toBeCloseTo(LENGTH, 3);

  const download = page.waitForEvent('download', { timeout: 60_000 });
  await saveButton(page).click();
  const dl = await download;
  const file = await dl.path();
  await waitForBarKind(page, 'saved');
  // The recorder writes MP4 where Chromium supports it, otherwise WebM; the name says which.
  const ext = extname(dl.suggestedFilename());
  expect(['.mp4', '.webm']).toContain(ext);

  const media = probeFile(file);
  const decoded = decodeFile(file);
  expect(decodeErrors(decoded.errors)).toEqual([]);
  const ffLength = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : decoded.seconds;
  expect(Math.abs(ffLength - LENGTH)).toBeLessThanOrEqual(0.5);

  const played = await playInChromium(session.context, file, ext);
  console.log(`[playback recording ${ext}] ffprobe ${media.duration} s, decoded ${decoded.seconds} s, chromium ${JSON.stringify(played)}`);
  expect(played.error).toBe(0);
  expect(played.width).toBeGreaterThan(0);
  expect(played.height).toBeGreaterThan(0);
  expect(Math.abs(played.duration - LENGTH)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(played.seekedTo - played.duration / 2)).toBeLessThanOrEqual(0.25);
  expect(played.readyStateAfterSeek).toBeGreaterThanOrEqual(2);
});
