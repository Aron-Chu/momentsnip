/** Plays a saved clip in Chromium's own <video>, served over HTTP from a private temp folder. */
import type { BrowserContext } from '@playwright/test';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { startFixtureServer } from '../../fixtures/server.mjs';

export interface Playback {
  /** Error code of the element, 0 when none. */
  error: number;
  duration: number;
  width: number;
  height: number;
  /** currentTime after seeking to the middle, once a frame is decoded there. */
  seekedTo: number;
  readyStateAfterSeek: number;
}

export async function playInChromium(context: BrowserContext, file: string, ext = '.mp4'): Promise<Playback> {
  const dir = await mkdtemp(join(tmpdir(), 'momentsnip-play-'));
  const name = basename(file).replace(/[^\w.-]/g, '_') + ext;
  await copyFile(file, join(dir, name));
  const server = await startFixtureServer({ mounts: { '/saved/': dir } });
  const page = await context.newPage();
  try {
    await page.goto(`${server.url}/pages/blank.html`);
    return await page.evaluate(async (src) => {
      const v = document.createElement('video');
      v.muted = true;
      v.preload = 'auto';
      document.body.append(v);
      const once = (type: string, ms = 15_000) =>
        new Promise<void>((ok, fail) => {
          const t = setTimeout(() => fail(new Error(`no ${type} (error ${v.error?.code ?? 0})`)), ms);
          v.addEventListener(type, () => (clearTimeout(t), ok()), { once: true });
          v.addEventListener('error', () => (clearTimeout(t), fail(new Error(`media error ${v.error?.code}: ${v.error?.message}`))), {
            once: true,
          });
        });
      const meta = once('loadedmetadata');
      v.src = src;
      await meta;
      let duration = v.duration;
      if (duration === Infinity) {
        // A recorder's WebM has no duration until played or sought to the end.
        const changed = once('durationchange');
        v.currentTime = 1e9;
        await changed;
        duration = v.duration;
      }
      const seeked = once('seeked');
      v.currentTime = duration / 2;
      await seeked;
      if (v.readyState < 2) await once('canplay');
      return {
        error: v.error?.code ?? 0,
        duration,
        width: v.videoWidth,
        height: v.videoHeight,
        seekedTo: v.currentTime,
        readyStateAfterSeek: v.readyState,
      };
    }, `${server.url}/saved/${name}`);
  } finally {
    await page.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
