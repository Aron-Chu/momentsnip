// REQUIREMENTS §10 checks 2, 3, 4: invoke on an HLS page, drag a ~15 s range with the mouse, save,
// and prove from the server's request log and ffprobe/ffmpeg that only that section was fetched and saved.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { dragRange, focusedInBar, modeChip, selectedRange } from '../helpers/bar';
import { decodeFile, probeFile } from '../helpers/media';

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

/** REQUIREMENTS §7: the bar is interactive within 150 ms, held as the median of five activations. */
const INTERACTIVE_BUDGET_MS = 150;
const ACTIVATIONS = 5;
/** No single activation may take longer than this (a cold first one included). */
const INTERACTIVE_BOUND_MS = 1000;
const SEGMENT_SECONDS = 4;

test('activate opens an interactive bar (median of 5 within 150 ms); a dragged 15 s range saves only its segments as an exact MP4', async ({}, info) => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/hls.html`);
  await waitForVideo(page);
  // The page's own player has fetched every segment by now; from here on the log is Momentsnip's.
  server.resetLog();

  // --- check 2: invoke -> bar interactive (focus on the start handle of a ready bar) ---------------
  // Five activations, each closed with Esc before the next; the median is held to the 150 ms budget
  // (REQUIREMENTS §7). The last one stays open for the rest of the test.
  await page.bringToFront();
  const samples: number[] = [];
  for (let i = 0; i < ACTIVATIONS; i++) {
    const interactiveAt = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const tick = (): void => {
            const host = document.querySelector('momentsnip-bar');
            const ready = host?.shadowRoot?.querySelector('section.bar[data-kind="ready"]');
            const focused = host?.shadowRoot?.activeElement?.getAttribute('role') === 'slider';
            if (ready && focused && document.activeElement === host) resolve(performance.timeOrigin + performance.now());
            else requestAnimationFrame(tick);
          };
          tick();
        }),
    );
    const invokedAt = await session.worker.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
      const pc = (globalThis as unknown as { __pc: { activate(id: number): Promise<{ ok: boolean }> } }).__pc;
      const t0 = performance.timeOrigin + performance.now();
      const res = await pc.activate(tab!.id!);
      if (!res.ok) throw new Error('activate failed');
      return t0;
    }, page.url());
    const ms = (await interactiveAt) - invokedAt;
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThan(INTERACTIVE_BOUND_MS);
    samples.push(ms);
    if (i < ACTIVATIONS - 1) {
      await page.keyboard.press('Escape');
      // Close plays a short exit motion before the element goes.
      await expect.poll(() => page.locator('momentsnip-bar').count()).toBe(0);
    }
  }
  const median = [...samples].sort((a, b) => a - b)[Math.floor(ACTIVATIONS / 2)]!;
  info.annotations.push({ type: 'activate-to-interactive', description: `median ${median.toFixed(0)} ms of ${samples.map((m) => m.toFixed(0)).join(', ')}` });
  console.log(`[hls] activate -> interactive: ${samples.map((m) => m.toFixed(0)).join(', ')} ms; median ${median.toFixed(0)} ms`);
  expect(median).toBeLessThanOrEqual(INTERACTIVE_BUDGET_MS);
  await expect(page.locator('momentsnip-bar')).toHaveCount(1);
  expect(await focusedInBar(page)).toBe('Clip start');
  await expect(modeChip(page)).toContainText('Fast copy');
  await expect(modeChip(page)).toContainText('HLS');

  // --- check 3: drag a ~15 s range on the timeline with the mouse ------------------------------------
  const duration = await page.evaluate(() => document.querySelector('video')!.duration);
  expect(duration).toBeCloseTo(120, 0);
  // Both edges 2 s (about 10 px) from the 4 s segment marks, so release does not snap them onto a mark.
  await dragRange(page, 42, 58, [0, duration]);
  await expect.poll(async () => (await selectedRange(page)).start).toBeGreaterThan(40);
  const range = await selectedRange(page);
  const length = range.end - range.start;
  expect(length).toBeGreaterThan(14.5);
  expect(length).toBeLessThan(17);
  // The readout agrees with the sliders.
  const readout = await page.locator('momentsnip-bar .save .len bdi').textContent();
  expect(Number.parseFloat(readout ?? '')).toBeCloseTo(length, 1);

  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  await expect(page.locator('momentsnip-bar .toast')).toContainText('.mp4');

  // R1: only the playlist, the init segment, segment 0 (probe) and the segments covering the range.
  const first = Math.floor(range.start / SEGMENT_SECONDS);
  const last = Math.ceil(range.end / SEGMENT_SECONDS) - 1;
  const allowed = new Set([0, ...Array.from({ length: last - first + 1 }, (_, i) => first + i)]);
  const log = server.requests.filter((r) => r.method === 'GET');
  const segs = log.map((r) => /\/hls-fmp4\/seg(\d+)\.m4s$/.exec(r.path)).filter((m) => m !== null).map((m) => Number(m![1]));
  const other = log.filter((r) => !/\/hls-fmp4\/(seg\d+\.m4s|init\.mp4|index\.m3u8)$/.test(r.path));
  console.log(`[hls] range ${range.start}-${range.end}: segments fetched ${[...new Set(segs)].sort((a, b) => a - b).join(',')}`);
  expect(other.map((r) => r.path)).toEqual([]);
  expect(log.some((r) => r.path.endsWith('/index.m3u8'))).toBe(true);
  expect(log.some((r) => r.path.endsWith('/init.mp4'))).toBe(true);
  // Where the strip's pictures can't be turned off, their reads are in this log too.
  if (session.dataSaver) for (const s of segs) expect(allowed.has(s), `segment ${s} is outside ${first}..${last} and is not 0`).toBe(true);
  for (let s = first; s <= last; s++) expect(segs, `covering segment ${s}`).toContain(s);

  // Check 4: the file decodes to the selected length within one frame, with audio and video in step.
  const media = probeFile(file);
  expect(media.format).toContain('mp4');
  expect(media.video?.codec).toBe('h264');
  expect(media.audio?.codec).toBe('aac');
  const frame = 1 / (media.video!.fps || 30);
  expect(Math.abs(media.duration - length)).toBeLessThanOrEqual(frame + 1e-3);
  const decoded = decodeFile(file);
  expect(decoded.errors).toBe('');
  expect(Math.abs(decoded.seconds - length)).toBeLessThanOrEqual(frame + 0.03);
  // Audio in sync: both tracks cover the clip, so neither runs ahead of the other by more than a frame
  // plus one AAC frame (1024 samples at 48 kHz).
  expect(Math.abs(media.audio!.duration - media.video!.duration)).toBeLessThanOrEqual(frame + 1024 / 48000 + 1e-3);
});
