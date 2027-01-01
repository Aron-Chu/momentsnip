// Fast copy over real HTTP edge cases: index at the end (§10 check 5), no Range support, no CORS,
// the media origin dropping off the network mid-save, and Cancel. The media is served by a second
// origin behind a logging proxy that tells Momentsnip's fetch() apart from the page's <video> requests.
import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import {
  activate,
  cancelButton,
  handles,
  launchWithExtension,
  saveButton,
  waitForBarKind,
  waitForVideo,
  ROOT,
  type ExtensionSession,
} from '../helpers/extension';
import { actionButton, collectDownloads, dragRange, focusedInBar, message, modeChip, selectedRange } from '../helpers/bar';
import { paced, startLoggingProxy, type LoggingProxy } from '../helpers/proxy';
import { decodeFile, locateInSource, probeFile } from '../helpers/media';

const MEDIA = join(ROOT, 'tests', 'fixtures', 'media');
const FILE_BYTES = statSync(join(MEDIA, 'moov-end.mp4')).size;
/** The engine's range cap and read block (src/engine/clip.ts MAX_RANGE_BYTES). */
const MAX_RANGE_BYTES = 512 * 1024;
/** mp4.html plays faststart.mp4. */
const FASTSTART_BYTES = statSync(join(MEDIA, 'faststart.mp4')).size;

let pages: FixtureServer;
let media: FixtureServer | null = null;
let proxy: LoggingProxy | null = null;
let session: ExtensionSession;

test.beforeAll(async () => {
  pages = await startFixtureServer();
});
test.afterAll(async () => {
  await pages?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e');
});
test.afterEach(async () => {
  await session?.close();
  await proxy?.close().catch(() => undefined);
  await media?.close().catch(() => undefined);
  proxy = null;
  media = null;
});

async function openBar(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await expect(modeChip(page)).toContainText('Fast copy');
}

test('a clip chosen between key frames starts on that frame, with nothing from before it in the file', async () => {
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  await openBar(page, pages.url + '/pages/mp4.html');
  await dragRange(page, 41.35, 55, [0, 120]);
  const range = await selectedRange(page);
  await expect(message(page)).toHaveAttribute('tabindex', '0');
  await saveButton(page).click();
  await waitForBarKind(page, 'saved');
  await expect(page.locator('momentsnip-bar').locator('.toast')).not.toContainText('from before your start');
  await expect.poll(() => downloads.length).toBe(1);
  const file = await downloads[0]!.path();
  // The frames a player shows, and those one that ignores edit lists shows, are the same ones.
  const count = (ignore: string): number =>
    Number(execFileSync('ffprobe', ['-v', 'error', '-ignore_editlist', ignore, '-count_frames', '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]).toString().trim());
  expect(count('1')).toBe(count('0'));
  expectClipLength(file, range.end - range.start);
});

function expectClipLength(file: string, length: number): void {
  const info = probeFile(file);
  expect(info.format).toContain('mp4');
  expect(info.video, 'video track').toBeDefined();
  expect(info.audio, 'audio track').toBeDefined();
  const frame = 1 / (info.video!.fps || 30);
  expect(Math.abs(info.duration - length)).toBeLessThanOrEqual(frame + 1e-3);
  const decoded = decodeFile(file);
  expect(decoded.errors).toBe('');
  expect(Math.abs(decoded.seconds - length)).toBeLessThanOrEqual(frame + 0.03);
}

const fetchedBytes = (p: LoggingProxy): number => p.fetches().reduce((n, r) => n + r.bytes, 0);

/** Mediabunny's packet reader runs up to about a second of media ahead of the copy. */
const READ_AHEAD_S = 1.2;

/** Last byte of a packet of `file` shown before `seconds` (ffprobe), and where its moov box starts. */
function layout(file: string, seconds: number): { lastByte: number; moovStart: number } {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts_time,pos,size', '-of', 'json', file], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const packets = (JSON.parse(out) as { packets: { pts_time?: string; pos?: string; size: string }[] }).packets;
  let lastByte = 0;
  for (const p of packets) {
    if (p.pts_time === undefined || p.pos === undefined || Number(p.pts_time) >= seconds) continue;
    lastByte = Math.max(lastByte, Number(p.pos) + Number(p.size) - 1);
  }
  const bytes = readFileSync(file);
  let moovStart = -1;
  for (let pos = 0; pos + 8 <= bytes.length; ) {
    let size = bytes.readUInt32BE(pos);
    if (size === 1) size = Number(bytes.readBigUInt64BE(pos + 8));
    else if (size === 0) size = bytes.length - pos;
    if (bytes.toString('latin1', pos + 4, pos + 8) === 'moov') moovStart = pos;
    pos += size;
  }
  return { lastByte, moovStart };
}

const rangeStart = (r: { range: string | null }): number => Number(/^bytes=(\d+)-/.exec(r.range ?? '')?.[1] ?? NaN);

test('moov at the end: a 15 s section of 120 s fetches at most 25 % of the file (check 5)', async () => {
  media = await startFixtureServer();
  proxy = await startLoggingProxy(media.url);
  const page = await session.context.newPage();
  await openBar(page, `${pages.url}/pages/mp4-moov-end.html?media=${proxy.url}`);
  await expect(modeChip(page)).toContainText('MP4');

  await dragRange(page, 40, 55, [0, 120]);
  await expect.poll(async () => (await selectedRange(page)).start).toBeGreaterThan(38);
  const range = await selectedRange(page);
  expect(range.end - range.start).toBeCloseTo(15, 0);

  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');

  const fetches = proxy.fetches();
  const bytes = fetchedBytes(proxy);
  console.log(`[moov-end] ${fetches.length} fetches, ${bytes} of ${FILE_BYTES} bytes (${((100 * bytes) / FILE_BYTES).toFixed(1)} %)`);
  console.log(`[moov-end] ${fetches.map((r) => `${r.range ?? '-'} ${r.status} ${r.bytes} ${r.state}`).join('; ')}`);
  expect(fetches.length).toBeGreaterThan(0);
  expect(fetches.every((r) => r.path === '/media/moov-end.mp4')).toBe(true);
  expect(bytes).toBeLessThanOrEqual(FILE_BYTES * 0.25);
  // Reads happen on demand: no fetch starts past the block of the last byte the cut reads, other than
  // the index (moov) at the end of the file.
  const { lastByte, moovStart } = layout(join(MEDIA, 'moov-end.mp4'), range.end + READ_AHEAD_S);
  const block = (pos: number): number => Math.floor(pos / MAX_RANGE_BYTES);
  console.log(`[moov-end] range ${range.start.toFixed(3)}-${range.end.toFixed(3)} s, last byte read ${lastByte}, moov at ${moovStart}`);
  expect(moovStart).toBeGreaterThan(lastByte);
  const past = fetches.filter((r) => block(rangeStart(r)) > block(lastByte) && rangeStart(r) < moovStart - 2 * 64 * 1024);
  expect(past.map((r) => r.range), 'fetches past the block of the last byte the cut reads').toEqual([]);
  expect(fetches.every((r) => Number.isFinite(rangeStart(r)))).toBe(true);
  expectClipLength(file, range.end - range.start);
});

test('a server without Range support: warn first, then "Download the whole file and trim" saves the right clip', async () => {
  media = await startFixtureServer({ range: false });
  proxy = await startLoggingProxy(media.url);
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  // A link of about 5 MB/s: on loopback the kernel's socket buffers alone take ~4 MB before any
  // cancel can land, so the unpaced byte count measured the machine, not when Momentsnip stopped.
  // From the start: the bar asks for the file once when it opens, and Save once more.
  proxy.pace({ bytes: 64 * 1024, everyMs: 12 });
  await openBar(page, `${pages.url}/pages/mp4.html?media=${proxy.url}`);
  const range = await selectedRange(page);

  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText("This server can't send just a section. Saving it means downloading the whole file first.");
  // R1: it said so before downloading the file. The browser cut the whole-file answer short.
  await expect.poll(() => proxy!.fetches().filter((r) => r.state === 'open').length).toBe(0);
  const answers = proxy.fetches().filter((r) => r.method === 'GET');
  console.log(`[no-range] before the notice: ${answers.map((r) => `${r.status} ${r.bytes} ${r.state}`).join('; ')} of ${FASTSTART_BYTES}`);
  expect(answers.length).toBeGreaterThan(0);
  for (const r of answers) expect(r.state, 'the whole-file answer was cut short').toBe('aborted');
  expect(fetchedBytes(proxy)).toBeLessThan(FASTSTART_BYTES * 0.25);
  expect(fetchedBytes(proxy)).toBeLessThanOrEqual(MAX_RANGE_BYTES);
  expect(downloads).toHaveLength(0);

  proxy.pace(null);
  const download = page.waitForEvent('download', { timeout: 60_000 });
  await actionButton(page, 'Download the whole file and trim').click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  expectClipLength(file, range.end - range.start);
});

// R1 for a file smaller than one 512 KB read block (tiny.mp4, about 275 KB): the server's whole-file answer
// covers every byte asked for, and it is still not used without asking.
test('a 10 s MP4 under one read block, from a server without Range: asked first, Dismiss saves nothing, then the full file gives 3-5 s', async () => {
  media = await startFixtureServer({ range: false });
  proxy = await startLoggingProxy(media.url);
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  await openBar(page, `${pages.url}/pages/mp4.html?file=tiny.mp4&media=${proxy.url}`);
  // 3-5 s from the keyboard: the start 3 s on, then the end 1 s after the start and 1 s more.
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await handles(page).nth(1).focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(() => selectedRange(page)).toEqual({ start: 3, end: 5 });

  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText("This server can't send just a section. Saving it means downloading the whole file first.");
  const answers = proxy.fetches().filter((r) => r.method === 'GET');
  console.log(`[no-range tiny] before the notice: ${answers.map((r) => `${r.range ?? '-'} ${r.status} ${r.bytes} ${r.state}`).join('; ')}`);
  expect(answers.length).toBeGreaterThan(0);
  expect(answers.every((r) => r.status === 200)).toBe(true);
  await expect(page.locator('momentsnip-bar .acts button')).toHaveText(['Download the whole file and trim', 'Dismiss']);
  expect(downloads).toHaveLength(0);

  // Dismiss: back to ready with the range kept, and no file.
  await actionButton(page, 'Dismiss').click();
  await waitForBarKind(page, 'ready');
  expect(await selectedRange(page)).toEqual({ start: 3, end: 5 });
  await page.waitForTimeout(500);
  expect(downloads).toHaveLength(0);

  // Save again asks again; this time the user goes on, once.
  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await actionButton(page, 'Download the whole file and trim').click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  expect(downloads).toHaveLength(1);
  expectClipLength(file, 2);
  const where = locateInSource(file, join(MEDIA, 'tiny.mp4'));
  console.log(`[no-range tiny] clip frames are source ${where.first.toFixed(3)}..${where.last.toFixed(3)} s (${where.frames} frames)`);
  expect(where.contiguous).toBe(true);
  expect(where.frames).toBe(60);
  expect(Math.abs(where.first - 3)).toBeLessThanOrEqual(1e-6);
});

test('a media origin without CORS (default build): the notice names "Work on all sites"', async () => {
  media = await startFixtureServer({ cors: false });
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  // localhost vs 127.0.0.1: another origin, and it answers without Access-Control-Allow-Origin.
  await openBar(page, `${pages.url}/pages/crossorigin-mp4.html?media=http://localhost:${media.port}`);
  await saveButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText(
    'This page blocks direct copying. Open settings and turn on Work on all sites. Then try saving again.',
  );
  await expect(page.locator('momentsnip-bar .acts button')).toHaveText(['Open settings']);
  // The mode chip still says what Save does; Save stays offered for after the switch is on.
  await expect(modeChip(page)).toContainText('Fast copy');
  await expect(saveButton(page)).toBeVisible();
  expect(downloads).toHaveLength(0);
});

test('the media origin drops off the network mid-save: a retry notice, and Try again saves once it is back', async () => {
  media = await startFixtureServer();
  proxy = await startLoggingProxy(media.url);
  const port = proxy.port;
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  await openBar(page, `${pages.url}/pages/mp4.html?media=${proxy.url}`);
  const range = await selectedRange(page);

  proxy.hold(true);
  await saveButton(page).click();
  await waitForBarKind(page, 'saving');
  await expect.poll(() => proxy!.requests.some((r) => r.state === 'held')).toBe(true);
  await proxy.kill();

  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText('The download stopped because of a network problem. Check your connection and try again.');
  expect(downloads).toHaveLength(0);
  // V4: Try again is the notice's one main action; Save steps back, and focus stays where it was (on Save).
  await expect(page.locator('momentsnip-bar .acts button.primary')).toHaveText(['Try again']);
  // …and it looks it: the one lime action, with Save quiet until the notice is answered (the class alone was there before).
  const fill = (sel: string) => page.locator(sel).evaluate((b) => getComputedStyle(b).backgroundColor);
  await expect.poll(() => fill('momentsnip-bar .acts button.primary'), { message: 'the main action is lime' }).toBe('rgb(232, 255, 90)');
  await expect.poll(() => fill('momentsnip-bar button.save'), { message: 'Save steps back' }).toBe('rgb(36, 28, 33)');
  await expect(page.locator('momentsnip-bar section.bar')).toHaveAttribute('data-kind', 'notice');
  await expect.poll(() => focusedInBar(page)).toContain('save');

  proxy = await startLoggingProxy(media.url, port);
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await actionButton(page, 'Try again').click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  expectClipLength(file, range.end - range.start);
});

test('Cancel during a save stops its requests and leaves no download', async () => {
  media = await startFixtureServer();
  proxy = await startLoggingProxy(media.url);
  const page = await session.context.newPage();
  const downloads = collectDownloads(page);
  await openBar(page, `${pages.url}/pages/mp4.html?media=${proxy.url}`);

  proxy.hold(true);
  await saveButton(page).click();
  await waitForBarKind(page, 'saving');
  await expect.poll(() => proxy!.requests.some((r) => r.state === 'held')).toBe(true);
  // Focus moved to Cancel when saving started (DESIGN §7).
  await expect.poll(() => focusedInBar(page)).toContain('cancel');

  await cancelButton(page).click();
  await waitForBarKind(page, 'notice');
  await expect(message(page)).toHaveText('Save cancelled. No clip was saved.');
  // The browser dropped the held request: the engine stopped fetching.
  await expect.poll(() => proxy!.fetches().filter((r) => r.state === 'held' || r.state === 'open').length).toBe(0);
  const fetched = proxy.fetches().length;
  proxy.hold(false);
  // Focus is back on Save (DESIGN §7) and no request or download followed the cancel.
  await expect.poll(() => focusedInBar(page)).toContain('save');
  await expect(saveButton(page)).toBeVisible();
  expect(proxy.fetches().length).toBe(fetched);
  expect(downloads).toHaveLength(0);
});

for (const cancel of [false, true]) {
  test(`post-206 stall: ${cancel ? 'Cancel interrupts the read' : 'the idle deadline offers a retry'} without a download`, async () => {
    media = await startFixtureServer();
    proxy = await startLoggingProxy(media.url);
    const page = await session.context.newPage();
    const downloads = collectDownloads(page);
    await openBar(page, `${pages.url}/pages/mp4.html?media=${proxy.url}`);

    proxy.pace({ bytes: 1024, everyMs: 30_000 });
    await saveButton(page).click();
    await expect.poll(() => proxy!.fetches().some(r => r.status === 206 && r.bytes > 0 && r.state === 'open')).toBe(true);
    if (cancel) await cancelButton(page).click();
    await waitForBarKind(page, 'notice', cancel ? 3000 : 25_000);
    if (cancel) {
      await expect(message(page)).toHaveText('Save cancelled. No clip was saved.');
    } else {
      await expect(message(page)).toContainText('network problem');
      await expect(actionButton(page, 'Try again')).toBeVisible();
    }
    await expect.poll(() => proxy!.fetches().some(r => r.state === 'open')).toBe(false);
    expect(downloads).toHaveLength(0);
  });
}

test('a single 206 body that makes progress for longer than the idle deadline still saves', async () => {
  // Use one socket. Time the first 128 KiB on the wire, independently of
  // downstream retries, file processing and subsequent range requests.
  // It is the bar's own first read of the file, which Save waits for.
  const slow = paced({ bytes: 8192, everyMs: 1100, pieces: 16 });
  let bytes = 0;
  let first = 0;
  let elapsed = 0;
  slow.on('data', (chunk: Buffer) => {
    if (!bytes) first = performance.now();
    bytes += chunk.length;
    if (!elapsed && bytes >= 128 * 1024) elapsed = performance.now() - first;
  });
  media = await startFixtureServer({ firstFetchRange: slow });
  const page = await session.context.newPage();
  await openBar(page, `${pages.url}/pages/mp4.html?media=${media.url}`);
  const range = await selectedRange(page);
  const download = page.waitForEvent('download', { timeout: 50_000 });
  await saveButton(page).click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  expect(bytes).toBeGreaterThanOrEqual(128 * 1024);
  expect(elapsed).toBeGreaterThan(15_000);
  expectClipLength(file, range.end - range.start);
});
