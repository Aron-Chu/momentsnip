// "Work on all sites" (dist/e2e-power): the extension-context copy for media the page itself may not read
// (no CORS on the media origin). Offscreen document -> blob: URL -> chrome.downloads.
import { expect, test, type Page } from '@playwright/test';
import { statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { actionButton, focusedInBar, message, selectedRange } from '../helpers/bar';
import { CHECK, DOWN } from '../../../src/ui/icons';
import { decodeFile, locateInSource, probeFile } from '../helpers/media';
import {
  activate,
  cancelButton,
  handles,
  launchWithExtension,
  ROOT,
  saveButton,
  waitForBarKind,
  waitForVideo,
  type ExtensionSession,
} from '../helpers/extension';
import {
  downloadsOf,
  hasOffscreen,
  recordOffscreenMessages,
  sentToOffscreen,
  startThrottledProxy,
  type ExtDownload,
} from '../helpers/power';

const MEDIA_SIZE = statSync(join(ROOT, 'tests/fixtures/media/faststart.mp4')).size;

let pages: FixtureServer;
let noCors: FixtureServer;
let noCorsNoRange: FixtureServer;
let session: ExtensionSession;

test.beforeAll(async () => {
  pages = await startFixtureServer();
  noCors = await startFixtureServer({ cors: false });
  noCorsNoRange = await startFixtureServer({ cors: false, range: false });
});
test.afterAll(async () => {
  await pages?.close();
  await noCors?.close();
  await noCorsNoRange?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e-power');
  await recordOffscreenMessages(session.worker);
});
test.afterEach(async () => {
  await session?.close();
});

async function openCrossOrigin(media: string): Promise<Page> {
  const page = await session.context.newPage();
  await page.goto(`${pages.url}/pages/crossorigin-mp4.html?media=${encodeURIComponent(media)}`);
  await waitForVideo(page);
  // The premise: this page may not read the media bytes itself.
  const readable = await page.evaluate((url) => fetch(url, { headers: { Range: 'bytes=0-1' } }).then(() => true, () => false), `${media}/media/faststart.mp4`);
  expect(readable).toBe(false);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  return page;
}

/** Waits for the one completed chrome.downloads item, made by Momentsnip from its own blob: URL. */
async function completedDownload(): Promise<ExtDownload> {
  await expect.poll(async () => (await downloadsOf(session.worker)).map((d) => d.state), { timeout: 45_000 }).toEqual(['complete']);
  const [d] = await downloadsOf(session.worker);
  expect(d!.byExtensionId).toBe(session.extensionId);
  expect(d!.url.startsWith(`blob:chrome-extension://${session.extensionId}/`)).toBe(true);
  return d!;
}

function expectClip(file: string): void {
  const info = probeFile(file);
  expect(info.format).toContain('mp4');
  expect(info.video).toBeTruthy();
  expect(info.audio).toBeTruthy();
  expect(info.duration).toBeGreaterThan(29);
  expect(info.duration).toBeLessThan(31.5);
  const decoded = decodeFile(file);
  expect(decoded.errors).toBe('');
  expect(decoded.seconds).toBeGreaterThan(29);
}

const pathOf = (svg: string): string => / d="([^"]+)"/.exec(svg)![1]!;

/** After a job: the offscreen document is closed and the worker told it to revoke the blob URL it saved. */
async function expectCleanedUp(blobUrl: string): Promise<void> {
  await expect.poll(() => hasOffscreen(session.worker)).toBe(false);
  const sent = await sentToOffscreen(session.worker);
  expect(sent.filter((m) => m.type === 'revoke')).toEqual([{ target: 'offscreen', type: 'revoke', url: blobUrl }]);
}

test('a no-CORS MP4 is saved through the offscreen document and chrome.downloads as a correct 30 s clip', async () => {
  // An unthrottled logging proxy in front of the no-CORS origin tells the player's requests from Momentsnip's.
  const media = await startThrottledProxy(noCors.url, 0);
  try {
    const page = await openCrossOrigin(media.url);
    await saveButton(page).click();
    await waitForBarKind(page, 'saved', 45_000);

    const d = await completedDownload();
    expectClip(d.filename);
    // Chrome reported this download complete: the toast says "Saved" with the green check (V3).
    const toast = page.locator('momentsnip-bar .toast');
    await expect(toast).toBeVisible();
    await expect(toast).toHaveAttribute('data-done', '');
    // It names the file Chrome saved (Playwright's download folder gives it a GUID name).
    await expect(toast.locator('.tt')).toHaveText(`Saved ${basename(d.filename)}. Find it in Downloads.`);
    expect(await toast.locator('.ti path').getAttribute('d')).toBe(pathOf(CHECK));
    expect(pathOf(CHECK)).not.toBe(pathOf(DOWN));
    // The worker ran the clip in the offscreen document, which is gone again.
    expect((await sentToOffscreen(session.worker)).map((m) => m.type)).toEqual(['clip', 'revoke']);
    await expectCleanedUp(d.url);

    // R1: a section, not the file. Momentsnip's fetches (the page attempt and the offscreen engine, not the
    // player) all asked for a Range, and together moved well under half the file.
    const ours = media.requests.filter((r) => r.path === '/media/faststart.mp4' && r.dest === 'empty' && r.status > 0);
    expect(ours.some((r) => r.site === 'none')).toBe(true);
    expect(ours.filter((r) => r.bytes > 0).every((r) => r.range !== null)).toBe(true);
    expect(ours.reduce((n, r) => n + r.bytes, 0)).toBeLessThan(MEDIA_SIZE * 0.45);
  } finally {
    await media.close();
  }
});

test('the page that gets the "Work on all sites" notice in the default build (no-CORS media on localhost) saves through the extension path', async () => {
  // The same page and media origin as the default-build test in fast-copy-edges.spec.ts, which gets the
  // "Turn on Work on all sites" notice. With the switch on (this build), Save just works.
  const page = await openCrossOrigin(`http://localhost:${noCors.port}`);
  await saveButton(page).click();
  await waitForBarKind(page, 'saved', 45_000);
  await expect(page.locator('momentsnip-bar section.bar[data-kind="notice"]')).toHaveCount(0);
  const d = await completedDownload();
  expectClip(d.filename);
  // The offscreen document took the worker's job (it accepts messages from the worker) and is gone again.
  expect((await sentToOffscreen(session.worker)).map((m) => m.type)).toEqual(['clip', 'revoke']);
  await expectCleanedUp(d.url);
});

test('Cancel during an extension-context save stops the transfer and downloads nothing', async () => {
  // A slow media origin for Momentsnip's own fetches (about 300 KB/s), so the save is still running.
  const slow = await startThrottledProxy(noCors.url, 300_000);
  try {
    const page = await openCrossOrigin(slow.url);
    await saveButton(page).click();
    await waitForBarKind(page, 'saving');
    const fromExt = () => slow.requests.filter((r) => r.site === 'none' && r.path === '/media/faststart.mp4');
    // Mid-way: the offscreen engine is reading media data.
    await expect.poll(() => fromExt().reduce((n, r) => n + r.bytes, 0), { timeout: 30_000 }).toBeGreaterThan(200_000);
    expect(fromExt().some((r) => r.state === 'open')).toBe(true);
    await expect(cancelButton(page)).toBeVisible();
    await cancelButton(page).click();

    await waitForBarKind(page, 'notice');
    await expect(message(page)).toHaveText('Save cancelled. Nothing was downloaded.');
    // An interrupted save never gets the success treatment: no toast, no check.
    await expect(page.locator('momentsnip-bar .toast')).toBeHidden();
    await expect(page.locator('momentsnip-bar .toast[data-done]')).toHaveCount(0);
    // The worker told the offscreen document to stop, the transfer was cut, and the document closed. A
    // progress message the document sent before it stopped can reach the worker after it dropped the job,
    // and the worker answers that with another cancel, so there can be more than one.
    await expect.poll(async () => (await sentToOffscreen(session.worker)).map((m) => m.type).join(' ')).toMatch(/^clip( cancel)+$/);
    expect(new Set((await sentToOffscreen(session.worker)).map((m) => m.id)).size).toBe(1);
    await expect.poll(() => fromExt().filter((r) => r.state === 'open').length).toBe(0);
    expect(fromExt().some((r) => r.state === 'aborted')).toBe(true);
    await expect.poll(() => hasOffscreen(session.worker)).toBe(false);
    expect(await downloadsOf(session.worker)).toEqual([]);
  } finally {
    await slow.close();
  }
});

test('all sites: a 10 s MP4 under one read block from a no-CORS server without Range is asked first; Dismiss saves nothing; going on gives 3-5 s', async () => {
  const page = await session.context.newPage();
  await page.goto(`${pages.url}/pages/crossorigin-mp4.html?file=tiny.mp4&media=${encodeURIComponent(noCorsNoRange.url)}`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  // 3-5 s from the keyboard: the start 3 s on, then the end 1 s after the start and 1 s more.
  await expect.poll(() => focusedInBar(page)).toBe('Clip start');
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  await handles(page).nth(1).focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(() => selectedRange(page)).toEqual({ start: 3, end: 5 });

  await saveButton(page).click();
  await waitForBarKind(page, 'notice', 45_000);
  await expect(message(page)).toHaveText("This server can't send just a section. Saving it means downloading the whole file first.");
  await expect(page.locator('momentsnip-bar .acts button')).toHaveText(['Download the whole file and trim', 'Dismiss']);
  expect(await downloadsOf(session.worker)).toEqual([]);

  await actionButton(page, 'Dismiss').click();
  await waitForBarKind(page, 'ready');
  expect(await selectedRange(page)).toEqual({ start: 3, end: 5 });
  await expect.poll(() => hasOffscreen(session.worker)).toBe(false);
  expect(await downloadsOf(session.worker)).toEqual([]);

  await saveButton(page).click();
  await waitForBarKind(page, 'notice', 45_000);
  await actionButton(page, 'Download the whole file and trim').click();
  await waitForBarKind(page, 'saved', 45_000);
  const d = await completedDownload();
  const info = probeFile(d.filename);
  expect(Math.abs(info.duration - 2)).toBeLessThanOrEqual(1 / 30 + 1e-3);
  expect(decodeFile(d.filename).errors).toBe('');
  const where = locateInSource(d.filename, join(ROOT, 'tests/fixtures/media/tiny.mp4'));
  expect(where.contiguous).toBe(true);
  expect(where.frames).toBe(60);
  expect(Math.abs(where.first - 3)).toBeLessThanOrEqual(1e-6);
  await expectCleanedUp(d.url);
});

test('a no-CORS server without Range: the user is asked first, then the full-file answer is read and trimmed', async () => {
  const page = await openCrossOrigin(noCorsNoRange.url);
  await saveButton(page).click();
  await waitForBarKind(page, 'notice', 45_000);
  await expect(message(page)).toHaveText(
    "This server can't send just a section. Saving it means downloading the whole file first.",
  );
  expect(await downloadsOf(session.worker)).toEqual([]);
  await expect.poll(() => hasOffscreen(session.worker)).toBe(false);

  noCorsNoRange.resetLog();
  await actionButton(page, 'Download the whole file and trim').click();
  await waitForBarKind(page, 'saved', 45_000);
  const d = await completedDownload();
  expectClip(d.filename);
  await expectCleanedUp(d.url);
  // The clip came from plain full-file answers (200, no Content-Range): the server never sent a section.
  // The engine reads that stream only as far as the selection needs and then stops.
  const media = noCorsNoRange.requests.filter((r) => r.path === '/media/faststart.mp4' && r.method === 'GET');
  expect(media.length).toBeGreaterThan(0);
  expect(media.every((r) => r.status === 200)).toBe(true);
  expect(Math.max(...media.map((r) => r.bytes))).toBeGreaterThan(1_000_000);
});
