// Pages that move, cover, swap or slow down their player while the bar is open: the bar stays with its video,
// Save stays reachable, and a clip that was asked for is either saved or explained.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, pills, saveButton, waitForBarKind, type ExtensionSession, type Screen } from '../helpers/extension';
import { collectDownloads, focusedInBar, hitTestable, slider, stopMessage } from '../helpers/bar';
import { probeFile } from '../helpers/media';
import { startLoggingProxy, type LoggingProxy } from '../helpers/proxy';

const FAST = '/media/faststart.mp4';
let dir: string;
let server: FixtureServer;
let session: ExtensionSession;
let proxy: LoggingProxy | undefined;

test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'page-changes-'));
  const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-t', '20',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-c:a', 'aac', '-movflags', '+faststart', join(dir, 'whole.mp4'));
  ffmpeg('-i', join(dir, 'whole.mp4'), '-map', '0:v', '-c', 'copy', '-movflags', '+faststart', join(dir, 'mute.mp4'));
  ffmpeg('-i', join(dir, 'whole.mp4'), '-map', '0:a', '-c', 'copy', '-movflags', '+faststart', join(dir, 'sound.m4a'));
  ffmpeg('-i', join(dir, 'whole.mp4'), '-t', '6', '-c', 'copy', '-movflags', '+faststart', join(dir, 'loop.mp4'));
  server = await startFixtureServer({ mounts: { '/clips/': dir } });
});
test.afterAll(async () => {
  await server?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
test.afterEach(async () => {
  await proxy?.close().catch(() => undefined);
  proxy = undefined;
  await session?.close();
});

/** A blank page with `html` in it, once every video there can show a picture. */
async function show(html: string, screen: Screen = {}): Promise<Page> {
  session = await launchWithExtension('e2e', screen);
  const page = await session.context.newPage();
  await page.goto(`${server.url}/pages/blank.html`);
  await page.evaluate((content) => (document.body.innerHTML = content), html);
  if (html.includes('<video')) await loaded(page);
  return page;
}

async function loaded(page: Page): Promise<void> {
  await expect
    .poll(() => page.locator('video').evaluateAll((all) => all.length > 0 && all.every((v) => (v as HTMLVideoElement).readyState >= 2)))
    .toBe(true);
}

const player = (src = FAST, style = 'width:640px;height:360px') =>
  `<video muted playsinline preload="auto" src="${src}" style="display:block;${style}"></video>`;

async function openBar(page: Page): Promise<void> {
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
}

/** Clicks Save with a real pointer and checks the file is the whole selection. */
async function saves(page: Page, seconds = 30): Promise<string> {
  const download = page.waitForEvent('download', { timeout: 45_000 });
  await saveButton(page).click();
  const file = await (await download).path();
  await waitForBarKind(page, 'saved');
  expect(Math.abs(probeFile(file).duration - seconds)).toBeLessThanOrEqual(0.1);
  return file;
}

/** Page px between the bottom of the video and the top of the bar's own box. */
const gap = (page: Page): Promise<number> =>
  page.evaluate(() => {
    const bar = document.querySelector('momentsnip-bar')!.shadowRoot!.querySelector('.bar')!;
    return bar.getBoundingClientRect().top - document.querySelector('video')!.getBoundingClientRect().bottom;
  });

test.describe('the page changes during a save', () => {
  const changes: Record<string, () => void> = {
    'scrolls the player away': () => scrollTo(0, 2000),
    'removes the player': () => document.querySelector('video')!.remove(),
    'empties the player': () => {
      const v = document.querySelector('video')!;
      v.removeAttribute('src');
      v.load();
    },
    'puts the next video in the player': () => {
      const v = document.querySelector('video')!;
      v.src = '/media/short.mp4';
      v.load();
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    test(`it ${name}: the clip is saved, or the bar says why not`, async () => {
      proxy = await startLoggingProxy(server.url);
      const page = await show(player(proxy.url + FAST) + '<div style="height:3000px"></div>');
      const downloads = collectDownloads(page);
      await openBar(page);
      await expect.poll(() => proxy!.fetches().every((r) => r.state === 'done')).toBe(true);
      proxy.hold(true);
      await saveButton(page).click();
      await waitForBarKind(page, 'saving');
      await expect.poll(() => proxy!.requests.some((r) => r.state === 'held')).toBe(true);
      await page.evaluate(change);
      await page.waitForTimeout(500);
      proxy.hold(false);
      proxy.release();

      // Never a bar that simply went away, or one that stays on "saving".
      await expect
        .poll(() => page.locator('momentsnip-bar section.bar').getAttribute('data-kind'), { timeout: 30_000 })
        .toMatch(/^(saved|notice|stop)$/);
      const kind = await page.locator('momentsnip-bar section.bar').getAttribute('data-kind');
      if (kind === 'saved') {
        await expect.poll(() => downloads.length).toBe(1);
        // The clip that was asked for, not a piece of what the player shows now.
        expect(Math.abs(probeFile(await downloads[0]!.path()).duration - 30)).toBeLessThanOrEqual(0.1);
      } else {
        const text = page.locator(kind === 'stop' ? 'momentsnip-bar .stopm' : 'momentsnip-bar .msg');
        await expect(text).toBeVisible();
        expect((await text.innerText()).length).toBeGreaterThan(20);
        expect(downloads).toHaveLength(0);
      }
      console.log(`[page-changes] ${name}: ${kind}`);
      if (name.startsWith('scrolls')) expect(kind).toBe('saved');
    });
  }

  test('scrolled away before Save, twice: the bar stays in reach and both clips are saved', async () => {
    const page = await show(player() + '<div style="height:3000px"></div>');
    await openBar(page);
    for (const top of [2000, 900]) {
      await page.evaluate((y) => scrollTo(0, y), top);
      await expect.poll(async () => (await hitTestable(page, 'button.save')).ok).toBe(true);
      await saves(page);
    }
  });
});

test.describe('where the player sits', () => {
  test('a dialog opened with showModal(): the bar is on top of it and Save works', async () => {
    const page = await show(`<dialog>${player()}</dialog>`);
    await page.evaluate(() => document.querySelector('dialog')!.showModal());
    await openBar(page);
    // Everything outside a modal dialog is inert: only a bar inside it can be clicked and focused.
    await expect.poll(() => focusedInBarAnywhere(page)).toBe('Clip start');
    await saves(page);
  });

  test('an element in an open shadow root is full screen: the bar is on top of it and Save works', async () => {
    const page = await show('<my-player style="display:block"></my-player>');
    await page.evaluate((video) => {
      const root = document.querySelector('my-player')!.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>video{width:100%;max-height:90vh}</style><div id="w"><button>Full screen</button>${video}</div>`;
      root.querySelector('button')!.onclick = () => void root.getElementById('w')!.requestFullscreen();
    }, player(FAST, ''));
    await loaded(page);
    await page.getByRole('button', { name: 'Full screen' }).click();
    await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
    await openBar(page);
    await saves(page);
  });

  test('a page at 125 % CSS zoom: the bar sits under the video, not beside it', async () => {
    const page = await show(player());
    const plain = await openedGap(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('momentsnip-bar')).toHaveCount(0);
    await page.evaluate(() => (document.documentElement.style.zoom = '1.25'));
    const zoomed = await openedGap(page);
    expect(Math.abs(zoomed - plain)).toBeLessThanOrEqual(3);
    expect((await hitTestable(page, 'button.save')).ok).toBe(true);
    await saves(page);
  });

  test('a banner pushes the video down: the bar goes with it', async () => {
    const page = await show(player());
    const before = await openedGap(page);
    await page.evaluate(() => {
      const banner = document.createElement('div');
      banner.style.height = '210px';
      document.body.prepend(banner);
    });
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.getBoundingClientRect().top)).toBeGreaterThan(200);
    await expect.poll(async () => Math.abs((await gap(page)) - before)).toBeLessThanOrEqual(1);
    await saves(page);
  });

  test('a 320 px player with 60 px of window left below it: the opened controls stay in the window', async () => {
    const page = await show('<div style="height:180px"></div>' + player(FAST, 'width:320px;height:180px'), { viewport: { width: 320, height: 420 } });
    await openBar(page);
    await page.locator('momentsnip-bar button.more').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('momentsnip-bar #ms-precision')).toBeVisible();
    const box = (await page.locator('momentsnip-bar section.bar').boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(420);
    for (const name of ['button.save', 'button.close', 'button.settings', 'button.more']) {
      await page.locator(`momentsnip-bar ${name}`).focus();
      await expect.poll(async () => (await hitTestable(page, name)).ok, name).toBe(true);
    }
  });

  test('a see-through frame of another site lies over the player: the bar still opens on the video that shows', async () => {
    const page = await show(`<div style="position:relative;width:640px">${player()}</div>`);
    await page.evaluate(async () => {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0';
      // e2e has access to every localhost origin. An opaque sandbox models a frame it cannot read.
      f.setAttribute('sandbox', '');
      f.srcdoc = '<body></body>';
      const done = new Promise((ok) => (f.onload = ok));
      document.querySelector('div')!.append(f);
      await done;
      if (f.contentDocument || document.elementFromPoint(100, 100) !== f) throw Error('the frame must be unreadable and on top');
    });
    await openBar(page);
    await saves(page);
  });
});

test('a page that takes 160 ms over every pointer event: a click on the second pill opens the bar on that video', async () => {
  const page = await show(`<div style="display:flex;gap:16px">${player(FAST, 'width:480px;height:270px').repeat(2)}</div>`);
  await page.evaluate(() => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      addEventListener(type, () => { for (const t = performance.now(); performance.now() - t < 160; ); }, true);
    }
  });
  expect(await activate(session, page)).toEqual({ ok: true });
  await expect(pills(page)).toHaveCount(2);
  await pills(page).nth(1).locator('button').click();
  await waitForBarKind(page, 'ready');
  const at = (await page.locator('momentsnip-bar section.bar').boundingBox())!;
  const second = (await page.locator('video').nth(1).boundingBox())!;
  expect(Math.abs(at.x + at.width / 2 - (second.x + second.width / 2))).toBeLessThanOrEqual(20);
});

test('Play selection up to the end of a looping video stops there, and closing leaves the player as it was', async () => {
  const page = await show(player('/clips/loop.mp4'));
  await page.evaluate(() => (document.querySelector('video')!.loop = true));
  await openBar(page);
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.locator('momentsnip-bar button.play').click();
  const state = () => page.evaluate(() => {
    const v = document.querySelector('video')!;
    return { paused: v.paused, t: v.currentTime };
  });
  await expect.poll(async () => (await state()).paused).toBe(false);
  // Four seconds of clip; the seven after it would show a loop that runs on.
  await expect.poll(async () => (await state()).paused, { timeout: 7000 }).toBe(true);
  await page.waitForTimeout(1500);
  expect((await state()).paused).toBe(true);

  // Closed in the middle of the clip: still paused, as it was before the bar opened.
  await page.locator('momentsnip-bar button.play').click();
  await expect.poll(async () => (await state()).paused).toBe(false);
  await page.keyboard.press('Escape');
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  await page.waitForTimeout(500);
  expect((await state()).paused).toBe(true);
});

test('I marks the frame on show while the video plays, and a held Space toggles once', async () => {
  const page = await show(player());
  await openBar(page);
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    document.addEventListener('keydown', (e) => {
      if (e.key === 'i') document.body.dataset.at = String(v.currentTime);
    }, true);
    v.currentTime = 5;
    return v.play();
  });
  for (let i = 0; i < 3; i++) {
    // Between two of the player's own time updates, which come about four times a second.
    await page.waitForTimeout(330);
    await page.keyboard.press('i');
    const at = Number(await page.evaluate(() => document.body.dataset.at));
    expect(at).toBeGreaterThan(5);
    expect(Math.abs((await slider(page, 'start')).now - at)).toBeLessThanOrEqual(0.034);
  }
  const playing = () => page.evaluate(() => !document.querySelector('video')!.paused);
  await page.evaluate(() => document.querySelector('video')!.pause());
  expect(await focusedInBar(page)).toBe('Clip start');
  for (let i = 0; i < 6; i++) await page.keyboard.down(' ');
  await page.keyboard.up(' ');
  await expect.poll(playing).toBe(true);
});

test('a start typed over the written time is the start that is saved', async () => {
  const page = await show(player());
  await openBar(page);
  const field = page.locator('momentsnip-bar').getByRole('textbox', { name: 'Clip start' });
  await field.click();
  // The page sees none of it, and typing replaces the old time.
  await page.keyboard.type('0:12.5');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await slider(page, 'start')).now).toBe(12.5);
  expect(await focusedInBar(page)).toBe('Clip start');
  await expect(field).toHaveText('0:12.5');
  await saves(page, 17.5);
});

test('a video without sound whose page plays the sound from a file of its own: both are in the clip', async () => {
  const page = await show(player('/clips/mute.mp4') + '<audio src="/clips/sound.m4a" preload="auto"></audio>');
  await page.evaluate(async () => {
    const v = document.querySelector('video')!, a = document.querySelector('audio')!;
    a.volume = 0.01;
    await Promise.all([v.play(), a.play()]);
  });
  await openBar(page);
  await page.waitForTimeout(800);
  const file = await saves(page, 20);
  const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]).toString();
  expect(streams.trim().split(/\s+/).sort()).toEqual(['audio', 'video']);
});

test.describe('settings from a page where nothing can be clipped', () => {
  for (const [name, prepare] of [
    ['a protected video', () => {
      // What a page that uses EME leaves behind.
      const v = document.querySelector('video')!;
      Object.defineProperty(v, 'mediaKeys', { value: {} });
      v.dispatchEvent(new Event('encrypted'));
    }],
    ['no video', () => document.querySelector('video')!.remove()],
  ] as const) {
    test(name, async () => {
      const page = await show(player());
      if (name === 'no video') await page.evaluate(prepare);
      expect(await activate(session, page)).toEqual({ ok: true });
      if (name !== 'no video') await page.evaluate(prepare);
      await waitForBarKind(page, 'stop');
      await expect(stopMessage(page)).toBeVisible();
      const settings = page.locator('momentsnip-bar').getByRole('button', { name: 'Open settings' });
      const opened = session.context.waitForEvent('page');
      await settings.click();
      await expect((await opened).getByRole('heading', { level: 1 })).toHaveText('Momentsnip settings');
    });
  }
});

test('settings at 390 px and 200 % zoom: no heading breaks inside a word, nothing scrolls sideways', async () => {
  session = await launchWithExtension('e2e', { viewport: { width: 390, height: 844 } });
  const page = await session.context.newPage();
  await page.goto(`chrome-extension://${session.extensionId}/popup/popup.html`);
  await page.locator('body[data-ready]').waitFor({ state: 'attached' });
  await page.evaluate(() => (document.documentElement.style.zoom = '2'));
  const broken = await page.evaluate(() =>
    [...document.querySelectorAll('h1, h2')].flatMap((h) => {
      const text = h.firstChild;
      if (!(text instanceof Text)) return [];
      return [...text.data.matchAll(/\S+/g)].filter((m) => {
        const r = document.createRange();
        r.setStart(text, m.index);
        r.setEnd(text, m.index + m[0].length);
        return new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1;
      }).map((m) => m[0]);
    }),
  );
  expect(broken).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

async function openedGap(page: Page): Promise<number> {
  await openBar(page);
  const now = () => gap(page);
  await expect.poll(async () => Math.abs((await now()) - (await now()))).toBeLessThanOrEqual(0.5);
  return now();
}

/** The focused control of the bar, wherever in the page the bar was put. */
const focusedInBarAnywhere = (page: Page): Promise<string> =>
  page.evaluate(() => document.querySelector('momentsnip-bar')?.shadowRoot?.activeElement?.getAttribute('aria-label') ?? '');
