import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { startFixtureServer } from '../fixtures/server.mjs';
import { activate, bar, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from './helpers/extension';

import type { FixtureServer as Server } from '../fixtures/server.mjs';

let server: Server;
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

function probe(file: string): { format: string; duration: number; video: boolean } {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type', '-of', 'json', file], {
    encoding: 'utf8',
  });
  const j = JSON.parse(out) as { format: { format_name: string; duration: string }; streams: { codec_type: string }[] };
  return { format: j.format.format_name, duration: Number(j.format.duration), video: j.streams.some((s) => s.codec_type === 'video') };
}

for (const pageName of ['mp4', 'hls']) {
  test(`save the default 30 s selection on /pages/${pageName}.html`, async () => {
    const page = await session.context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${server.url}/pages/${pageName}.html`);
    await waitForVideo(page);

    expect(await activate(session, page)).toEqual({ ok: true });
    await expect(bar(page)).toBeVisible();
    await waitForBarKind(page, 'ready');
    await expect(page.locator('momentsnip-bar .save .len bdi')).toHaveText(/30/);

    const download = page.waitForEvent('download', { timeout: 45_000 });
    await saveButton(page).click();
    const file = await (await download).path();
    await waitForBarKind(page, 'saved');

    const info = probe(file);
    expect(info.format).toContain('mp4');
    expect(info.video).toBe(true);
    expect(info.duration).toBeGreaterThan(29);
    expect(info.duration).toBeLessThan(31.5);
    expect(errors).toEqual([]);
  });
}

test('the e2e-power build starts with "Work on all sites" on and boot.js registered', async () => {
  const power = await launchWithExtension('e2e-power');
  try {
    const ids = await power.worker.evaluate(async () => {
      // syncPower runs on install; give it the event loop turn it needs.
      for (let i = 0; i < 50; i++) {
        const s = await chrome.scripting.getRegisteredContentScripts();
        if (s.length) return s.map((x) => x.id);
        await new Promise((r) => setTimeout(r, 100));
      }
      return [];
    });
    expect(ids).toContain('pc-boot');
  } finally {
    await power.close();
  }
});

// Chrome drops a suggested key it uses itself, as it now does with Alt+Shift+C, and says nothing about it.
test('Chrome gives Clip the shortcut the manifest suggests', async () => {
  const [wanted, given] = await session.worker.evaluate(async () => [
    chrome.runtime.getManifest().commands?.['clip-video']?.suggested_key?.default,
    (await chrome.commands.getAll()).find((c) => c.name === 'clip-video')?.shortcut,
  ]);
  expect(wanted).toBeTruthy();
  expect(given).toBe(wanted);
});
