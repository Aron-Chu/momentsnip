// The review's stock 15 s drag (it was really 42-58) made deterministic: a free mouse drag
// from 42 s to 57 s on the 120 s MP4. The readout says 0:42 to 0:57 and 15 s before Save, and the file is that
// section: 15 s within one frame, its first frame is the source's frame at 42 s, every frame follows its
// predecessor, timestamps only go up, audio and video start and end together, every frame decodes, and
// Chromium plays and seeks it. A valid shorter file would still fail. The page-download toast says "Download
// started" with the neutral arrow, never the green check of a confirmed save.
import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, ROOT, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { dragRange, modeChip, selectedRange } from '../helpers/bar';
import { decodeFile, locateInSource, probeFile } from '../helpers/media';
import { playInChromium } from '../helpers/playback';
import { CHECK, DOWN } from '../../../src/ui/icons';

const SOURCE = join(ROOT, 'tests', 'fixtures', 'media', 'faststart.mp4');
const FPS = 30;
const FRAME = 1 / FPS;
/** One AAC frame at 48 kHz. */
const AAC_FRAME = 1024 / 48000;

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

interface Timing {
  /** Presentation times of the decoded frames, in order. */
  frames: number[];
  /** Decode timestamps of the packets, in file order. */
  dts: number[];
  /** Where the stream's first frame starts and its last frame ends, seconds. */
  start: number;
  end: number;
}

function timing(file: string, stream: 'v' | 'a'): Timing {
  const run = (entries: string) =>
    JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-select_streams', `${stream}:0`, '-show_entries', entries, '-of', 'json', file], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  const frames = (run('frame=pts_time,duration_time').frames as { pts_time: string; duration_time?: string }[]).map((f) => ({
    t: Number(f.pts_time),
    d: Number(f.duration_time ?? 0),
  }));
  const dts = (run('packet=dts_time').packets as { dts_time: string }[]).map((p) => Number(p.dts_time));
  const last = frames[frames.length - 1]!;
  return { frames: frames.map((f) => f.t), dts, start: frames[0]!.t, end: last.t + last.d };
}

const increasing = (xs: number[]): boolean => xs.every((x, i) => i === 0 || x > xs[i - 1]!);

const pathOf = (svg: string): string => / d="([^"]+)"/.exec(svg)![1]!;

test('a free mouse drag from 42 s to 57 s saves exactly that 15 s section', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await expect(modeChip(page)).toContainText('Fast copy');

  // Draw the range on the field (not on a handle): press at 42 s, move, release at 57 s. Release settles each
  // edge on the 0.1 s grid; there are no segment marks on an MP4 and the playhead (0) is far away.
  await dragRange(page, 42, 57, [0, 120]);
  await expect.poll(async () => (await selectedRange(page)).start).toBeGreaterThan(40);
  // The bar draws on the next frame, so wait for the release to show instead of reading the last move.
  await expect.poll(async () => (await selectedRange(page)).end).toBeCloseTo(57, 3);
  const range = await selectedRange(page);
  expect(range.start).toBeCloseTo(42, 3);
  expect(range.end).toBeCloseTo(57, 3);
  // The readout says the same before Save.
  const readout = await page.locator('momentsnip-bar .ro bdi').allTextContents();
  console.log(`[free drag] range ${range.start}-${range.end}, readout ${JSON.stringify(readout)}`);
  expect(readout[0]).toMatch(/^0:42(\.0)?$/);
  expect(readout[1]).toMatch(/^0:57(\.0)?$/);
  await expect(page.locator('momentsnip-bar .save .len bdi')).toHaveText('15 s');

  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const dl = await download;
  const file = await dl.path();
  await waitForBarKind(page, 'saved');
  expect(dl.suggestedFilename()).toMatch(/\.mp4$/);

  // A page download: the browser took the file, nothing confirmed it finished.
  const toast = page.locator('momentsnip-bar .toast');
  await expect(toast).toBeVisible();
  await expect(toast).not.toHaveAttribute('data-done', /.*/);
  await expect(toast.locator('.tt')).toHaveText(`Download started: ${dl.suggestedFilename()}. Check Downloads.`);
  expect(await toast.locator('.ti path').getAttribute('d')).toBe(pathOf(DOWN));
  expect(pathOf(DOWN)).not.toBe(pathOf(CHECK));

  // Length: 15 s within one frame, by the container and by a full decode.
  const info = probeFile(file);
  expect(info.video?.codec).toBe('h264');
  expect(info.audio?.codec).toBe('aac');
  expect(Math.abs(info.duration - 15)).toBeLessThanOrEqual(FRAME + 1e-3);
  const decoded = decodeFile(file);
  expect(decoded.errors).toBe('');
  expect(Math.abs(decoded.seconds - 15)).toBeLessThanOrEqual(FRAME + 0.03);

  // The frames are the source's frames from 42 s to the last one before 57 s, none missing or repeated.
  const where = locateInSource(file, SOURCE, FPS);
  console.log(`[free drag] clip frames are source ${where.first.toFixed(3)}..${where.last.toFixed(3)} s (${where.frames} frames, contiguous ${where.contiguous})`);
  expect(where.contiguous).toBe(true);
  expect(Math.abs(where.first - 42)).toBeLessThanOrEqual(1e-6);
  expect(Math.abs(where.last - (57 - FRAME))).toBeLessThanOrEqual(1e-6);
  expect(where.frames).toBe(15 * FPS);

  // Timestamps only go up, and the tracks start and end together.
  const v = timing(file, 'v');
  const a = timing(file, 'a');
  console.log(
    `[free drag] video ${v.start.toFixed(4)}..${v.end.toFixed(4)} s (${v.frames.length} frames), ` +
      `audio ${a.start.toFixed(4)}..${a.end.toFixed(4)} s (${a.frames.length} frames)`,
  );
  for (const [name, t] of [['video', v], ['audio', a]] as const) {
    expect(increasing(t.frames), `${name} frame times increase`).toBe(true);
    expect(increasing(t.dts), `${name} packet decode times increase`).toBe(true);
  }
  expect(Math.abs(v.start)).toBeLessThanOrEqual(1e-3);
  expect(Math.abs(v.end - 15)).toBeLessThanOrEqual(FRAME + 1e-3);
  expect(Math.abs(a.start - v.start)).toBeLessThanOrEqual(AAC_FRAME + 1e-3);
  expect(Math.abs(a.end - v.end)).toBeLessThanOrEqual(FRAME + AAC_FRAME + 1e-3);

  // Chromium opens, plays and seeks it.
  const played = await playInChromium(session.context, file, '.mp4');
  console.log(`[free drag] chromium ${JSON.stringify(played)}`);
  expect(played.error).toBe(0);
  expect([played.width, played.height]).toEqual([640, 360]);
  expect(Math.abs(played.duration - 15)).toBeLessThanOrEqual(0.1);
  expect(Math.abs(played.seekedTo - played.duration / 2)).toBeLessThanOrEqual(0.1);
  expect(played.readyStateAfterSeek).toBeGreaterThanOrEqual(2);
});
