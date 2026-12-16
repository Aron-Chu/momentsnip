// REQUIREMENTS §10 check 6: media the page cannot hand over (MSE from extension-less URLs, blob: only)
// falls back to recording, labelled "Real-time recording"; the file has the right length and real sound,
// and the player is put back exactly as it was.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { focusedInBar, modeChip, playerState, selectedRange } from '../helpers/bar';
import { decodeFile, maxVolumeDb, probeFile } from '../helpers/media';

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

const FOUND = { currentTime: 12.3, paused: true, volume: 0.4, muted: true, playbackRate: 1.5 };
const LENGTH = 4;

test('blob-only video: records in real time, right length, real audio, player restored', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/blob-only.html`);
  await expect(page.locator('video')).toHaveAttribute('data-blob-only', 'ready', { timeout: 30_000 });
  await waitForVideo(page);
  await page.evaluate((s) => {
    const v = document.querySelector('video')!;
    v.muted = s.muted;
    v.volume = s.volume;
    v.playbackRate = s.playbackRate;
    v.currentTime = s.currentTime;
  }, FOUND);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
  expect(await playerState(page)).toEqual(FOUND);

  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  // R2: the honest label next to Save.
  await expect(modeChip(page)).toContainText('Real-time recording');

  // A 4 s range from the keyboard: end handle to start + 1 s, then three 1 s steps.
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Home');
  for (let i = 0; i < LENGTH - 1; i++) await page.keyboard.press('Shift+ArrowRight');
  const range = await selectedRange(page);
  expect(range.end - range.start).toBeCloseTo(LENGTH, 3);
  // The chip names the mode and what it costs: recording takes as long as the clip.
  await expect(modeChip(page)).toHaveText(`Real-time recording · takes ${LENGTH} s`);

  // The keyboard moved the range, and the live preview seeked the video to the moved edge.
  await expect.poll(async () => (await playerState(page)).currentTime).toBeCloseTo(range.end, 1);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
  const beforeSave = await playerState(page);
  const download = page.waitForEvent('download', { timeout: 60_000 });
  const started = Date.now();
  await saveButton(page).click();
  await waitForBarKind(page, 'recording');
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  // Real time: it cannot have taken much less than the clip itself.
  expect(Date.now() - started).toBeGreaterThan((LENGTH - 0.5) * 1000);

  const info = probeFile(file);
  console.log(`[record] ${info.format} ${info.video?.codec}/${info.audio?.codec} ${info.duration} s`);
  expect(info.video, 'video track').toBeDefined();
  expect(info.audio, 'audio track').toBeDefined();
  const decoded = decodeFile(file);
  // Chromium's recorder writes some frames with repeated timestamps (a real-time capture drops and repeats
  // frames). ffmpeg's null *muxer* reports those; they are not decode errors, so only they are allowed.
  const decodeErrors = decoded.errors.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/non monotonically increasing dts to muxer/.test(l));
  expect(decodeErrors).toEqual([]);
  const length = Number.isFinite(info.duration) ? info.duration : decoded.seconds;
  expect(Math.abs(length - LENGTH)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(decoded.seconds - LENGTH)).toBeLessThanOrEqual(0.5);
  // A muted, volume 0.4 player still records its sound at full level (recorder.ts).
  expect(maxVolumeDb(file)).toBeGreaterThan(-40);

  // The recorder played, seeked and changed the rate; all of it is put back as it was at Save...
  await expect.poll(() => playerState(page)).toEqual(beforeSave);
  // ...and closing the bar returns the player to how Momentsnip found it.
  await page.keyboard.press('Escape');
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  await expect.poll(() => playerState(page)).toEqual(FOUND);
});
