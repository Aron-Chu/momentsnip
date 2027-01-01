// "Work on all sites" (dist/e2e-power): a player embedded from a second site.
import { expect, test } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { decodeFile, probeFile } from '../helpers/media';
import { activate, launchWithExtension, waitForBarKind, type ExtensionSession } from '../helpers/extension';

let server: FixtureServer;
let embed: FixtureServer;
let session: ExtensionSession;

test.beforeAll(async () => {
  server = await startFixtureServer();
  embed = await startFixtureServer();
});
test.afterAll(async () => {
  await server?.close();
  await embed?.close();
});
test.beforeEach(async () => {
  session = await launchWithExtension('e2e-power');
});
test.afterEach(async () => {
  await session?.close();
});

test('activating the tab opens the bar inside the cross-site frame, and Save writes a correct 30 s MP4', async () => {
  const top = new URL(server.url);
  top.hostname = 'localhost';
  const page = await session.context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${top.origin}/pages/iframe.html?embed=${encodeURIComponent(embed.url)}`);
  const frame = page.frameLocator('#player');
  // The cross-site frame may still report about:blank right after goto: wait for its player first.
  await frame.locator('video').waitFor();
  const child = page.frames().find((f) => f.url().startsWith(embed.url));
  expect(child, 'the player frame').toBeTruthy();
  await child!.waitForFunction(() => {
    const v = document.querySelector('video');
    return !!v && v.readyState >= 1 && v.duration > 0;
  });

  expect(await activate(session, page)).toEqual({ ok: true });
  const ready = frame.locator('momentsnip-bar section.bar[data-kind="ready"]');
  await expect(ready).toBeVisible();
  await waitForBarKind(child!, 'ready');
  // The bar is in the frame with the video, not on the top page (which has no video).
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  await expect(frame.locator('momentsnip-bar .save .len bdi')).toHaveText(/30/);

  const download = page.waitForEvent('download', { timeout: 45_000 });
  await frame.locator('momentsnip-bar button.save').click();
  const file = await (await download).path();
  await expect(frame.locator('momentsnip-bar section.bar[data-kind="saved"]')).toBeAttached({ timeout: 30_000 });

  const info = probeFile(file);
  expect(info.format).toContain('mp4');
  expect(info.video).toBeTruthy();
  expect(info.audio).toBeTruthy();
  expect(info.duration).toBeGreaterThan(29);
  expect(info.duration).toBeLessThan(31.5);
  const decoded = decodeFile(file);
  expect(decoded.errors).toBe('');
  expect(decoded.seconds).toBeGreaterThan(29);
  expect(errors).toEqual([]);
});
