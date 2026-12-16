// A progressive MP4 served as video/mp4 from a URL with no extension (tests/fixtures/pages/noext-mp4.html).
// The default install learns what it is with one HEAD from the page, then copies it fast.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { modeChip, selectedRange } from '../helpers/bar';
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

test('default build: an extension-less MP4 is probed once with HEAD, offered as a fast copy, and saves the right clip', async () => {
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/noext-mp4.html`);
  await waitForVideo(page);
  expect(await page.evaluate(() => document.querySelector('video')!.currentSrc)).toBe(`${server.url}/plain/faststart?sig=abc123`);
  server.resetLog();

  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await expect(modeChip(page).locator('.chip')).toHaveAttribute('data-mode', 'fast');
  await expect(modeChip(page)).toContainText('Fast copy');
  const probes = server.requests.filter((r) => r.method === 'HEAD');
  console.log(`[extension-less] probes ${JSON.stringify(probes)}`);
  expect(probes).toHaveLength(1);
  expect(probes[0]).toMatchObject({ path: '/plain/faststart', dest: 'empty', status: 200 });

  const range = await selectedRange(page);
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  const info = probeFile(file);
  const frame = 1 / (info.video!.fps || 30);
  expect(info.format).toContain('mp4');
  expect(Math.abs(info.duration - (range.end - range.start))).toBeLessThanOrEqual(frame + 1e-3);
  expect(decodeFile(file).errors).toBe('');
  // Fetched with Range like any MP4 copy, never the whole file.
  const copied = server.requests.filter((r) => r.path === '/plain/faststart' && r.dest === 'empty' && r.method === 'GET');
  expect(copied.length).toBeGreaterThan(0);
  expect(copied.every((r) => r.range !== null)).toBe(true);
  // Still one probe: the copy did not ask again.
  expect(server.requests.filter((r) => r.method === 'HEAD')).toHaveLength(1);
});
