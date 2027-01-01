// A player fed by a DASH manifest: the page asks for an .mpd and for segments named like whole MP4 files, and the
// video plays from blob:. The clip comes from the manifest, holds exactly the selected frames and has its sound.
import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, ROOT, saveButton, waitForBarKind, type ExtensionSession } from '../helpers/extension';
import { collectDownloads, modeChip, selectedRange, stopMessage } from '../helpers/bar';
import { decodeFile, locateInSource, maxVolumeDb, probeFile } from '../helpers/media';

const SOURCE = join(ROOT, 'tests', 'fixtures', 'media', 'faststart.mp4');
const FRAME = 1 / 30;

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

async function open(query = ''): Promise<Page> {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/dash.html${query}`);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.dataset.tinyDash)).toBe('ready');
  expect(await page.evaluate(() => document.querySelector('video')!.currentSrc)).toMatch(/^blob:/);
  expect(await activate(session, page)).toEqual({ ok: true });
  return page;
}

for (const [start, end, how] of [[42, 57, 'on a key frame, copied'], [43.5, 51.5, 'between key frames, on that frame']] as const) {
  test(`a DASH video is copied: ${start}–${end} s, ${how}`, async () => {
    const page = await open();
    await waitForBarKind(page, 'ready');
    await expect(modeChip(page)).toContainText('Fast copy');
    for (const [time, key] of [[start, 'i'], [end, 'o']] as const) {
      await page.evaluate((t) => (document.querySelector('video')!.currentTime = t), time);
      await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
      await page.keyboard.press(key);
    }
    expect(await selectedRange(page)).toEqual({ start, end });

    server.resetLog();
    const download = page.waitForEvent('download', { timeout: 45_000 });
    await saveButton(page).click();
    const file = await (await download).path();
    await waitForBarKind(page, 'saved');

    // Only the segments around the selection were read, not the two minutes. The first one tells where the media's
    // own clock starts.
    const parts = new Set(server.requests.map((r) => /part-0-(\d+)\.mp4$/.exec(r.path)?.[1]).filter(Boolean).map(Number));
    console.log(`[dash] picture segments read: ${[...parts].join(',')}`);
    parts.delete(1);
    expect(Math.min(...parts)).toBeGreaterThanOrEqual(Math.floor(start / 4));
    expect(Math.max(...parts)).toBeLessThanOrEqual(Math.ceil(end / 4) + 2);

    const info = probeFile(file);
    expect(info.video?.codec).toBe('h264');
    expect(info.audio?.codec).toBe('aac');
    expect(Math.abs(info.duration - (end - start))).toBeLessThanOrEqual(FRAME + 1e-3);
    expect(decodeFile(file).errors).toBe('');
    expect(maxVolumeDb(file)).toBeGreaterThan(-30);
    const where = locateInSource(file, SOURCE);
    console.log(`[dash] ${start}-${end} s: frames ${where.first.toFixed(3)}..${where.last.toFixed(3)} s (${where.frames}, contiguous ${where.contiguous})`);
    expect(where.contiguous).toBe(true);
    expect(Math.abs(where.first - start)).toBeLessThanOrEqual(FRAME + 1e-6);
    expect(Math.abs(where.last - (end - FRAME))).toBeLessThanOrEqual(FRAME + 1e-6);
  });
}

test('a manifest that says it is protected stops Momentsnip: no copy', async () => {
  const page = await open('?manifest=/media/dash/protected.mpd');
  const downloads = collectDownloads(page);
  await waitForBarKind(page, 'stop');
  await expect(stopMessage(page)).toHaveText("This video is protected and can't be clipped.");
  await expect(saveButton(page)).toBeHidden();
  expect(downloads).toHaveLength(0);
});
