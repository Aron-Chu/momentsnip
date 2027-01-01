// Players that lie over each other, in one page and across frames: which one the chooser offers, and that Save
// never quietly takes one the user cannot see. Each saved file is decoded and compared with its own source.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Download, type Frame, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, pills, waitForBarKind, type ExtensionSession } from '../helpers/extension';
import { collectDownloads, momentsnipNodes, selectedRange } from '../helpers/bar';

let session: ExtensionSession;
test.beforeEach(async () => {
  session = await launchWithExtension('e2e');
});
test.afterEach(async () => {
  await session?.close();
});

const BEHIND = 'Another video is in front of this one now.';

/** Accessible name of the focused pill button, or '' when focus is not on a pill. */
function focusedPill(page: Page | Frame): Promise<string> {
  return page.evaluate(() => {
    const host = document.activeElement;
    if (host?.localName !== 'momentsnip-pill') return '';
    return host.shadowRoot?.activeElement?.getAttribute('aria-label') ?? '';
  });
}

/** Momentsnip's pills and bars in every frame of the page. */
async function count(page: Page): Promise<number> {
  const each = await Promise.all(page.frames().map((f) => f.locator('momentsnip-pill, momentsnip-bar').count()));
  return each.reduce((a, b) => a + b, 0);
}

test.describe('overlapping players', () => {
  type Source = 'A' | 'B';
  const hz = { A: 880, B: 1320 };
  const reference = new Map<Source, string[]>();
  let dir: string;
  let local: FixtureServer;
  const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { maxBuffer: 4_000_000 });
  const frames = (file: string) => ffmpeg('-i', file, '-map', '0:v', '-fps_mode', 'passthrough', '-f', 'framemd5', '-')
    .toString().trim().split(/\r?\n/).filter(line => !line.startsWith('#')).map(line => line.split(',').at(-1)!.trim());

  test.beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'overlap-'));
    for (const id of ['A', 'B'] as const) {
      const file = join(dir, id + '.mp4');
      ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', `sine=frequency=${hz[id]}:sample_rate=48000`,
        '-vf', `drawbox=0:0:48:48:${id === 'A' ? 'red' : 'cyan'}:fill`, '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-g', '30', '-c:a', 'aac', '-movflags', '+faststart', file);
      reference.set(id, frames(file).slice(90, 450));
    }
    local = await startFixtureServer({ mounts: { '/clips/': dir } });
  });
  test.afterAll(async () => {
    await local?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const video = (id: string, style = '', src = id) =>
    `<video muted preload="auto" id="${id}" src="/clips/${src}.mp4" style="${style}"></video>`;
  const top = 'z-index:2';
  const side = 'left:540px';
  const small = 'width:228px;height:130px;z-index:3;';
  const blank = '/pages/blank.html';
  async function show(html: string, placement?: 'shadow' | 'frame') {
    const page = await session.context.newPage();
    const downloads = collectDownloads(page);
    await page.goto(local.url + blank);
    const css = '<style>video,iframe,.layer{position:absolute;left:16px;top:16px;width:480px;height:270px;border:0}</style>';
    if (placement === 'frame') {
      await page.evaluate(url => { document.body.innerHTML = `<iframe width="640" height="360" src="${url}"></iframe>`; }, blank);
      await expect.poll(() => page.frames().at(1)?.url()).toBe(local.url + blank);
    }
    const target = placement === 'frame' ? page.frames()[1]! : page.mainFrame();
    await target.evaluate(({ content, shadow }) => {
      const root = shadow ? document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' }) : document.body;
      root.innerHTML = content;
    }, { content: css + html, shadow: placement === 'shadow' });
    const videos = target.locator('video');
    await expect.poll(() => videos.evaluateAll(nodes => nodes.length > 0 && nodes.every(v => (v as HTMLVideoElement).readyState >= 2))).toBe(true);
    return { page, target, downloads };
  }

  async function checkFile(download: Download, id: Source, picture = true) {
    try {
      const file = await download.path();
      if (picture) expect(frames(file)).toEqual(reference.get(id));
      // Count positive crossings in the middle half of each second, away from AAC padding.
      const pcm = ffmpeg('-i', file, '-map', '0:a', '-ac', '1', '-ar', '48000', '-f', 's16le', '-');
      for (let second = 0; second < 12; second++) {
        let count = 0;
        const start = (second * 48000 + 12000) * 2;
        for (let i = start; i < start + 48000; i += 2) {
          if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) count++;
        }
        expect(Math.abs(count * 2 - hz[id])).toBeLessThanOrEqual(4);
      }
    } finally {
      await download.delete();
    }
  }

  type View = Awaited<ReturnType<typeof show>>;
  async function save({ page, target, downloads }: View, id: Source, keys = false) {
    const bar = target.locator('momentsnip-bar');
    await expect(bar.locator('section.bar[data-kind="ready"]')).toBeVisible();
    await expect(pills(page)).toHaveCount(0);
    await bar.getByRole('slider').first().focus();
    for (const key of ['Home', 'Shift+ArrowRight', 'Shift+ArrowRight', 'Shift+ArrowRight', 'Tab', 'Home', 'PageUp', 'Shift+ArrowRight']) {
      await page.keyboard.press(key);
    }
    if (target === page.mainFrame()) expect(await selectedRange(page)).toEqual({ start: 3, end: 15 });
    const file = page.waitForEvent('download');
    if (keys) {
      await bar.locator('button.save').focus();
      await page.keyboard.press('Enter');
    } else await bar.locator('button.save').click();
    await checkFile(await file, id);
    expect(downloads).toHaveLength(1);
  }

  /** Save asks first, because another player shows where this one was, and saves nothing on its own. */
  async function asks({ target, downloads }: View, id?: Source) {
    const bar = target.locator('momentsnip-bar');
    await bar.locator('button.save').click();
    await expect(bar.locator('#pc-msg')).toContainText(BEHIND);
    await target.page().waitForTimeout(500);
    expect(downloads).toHaveLength(0);
    if (!id) return;
    // Told to go on, it saves the one that was chosen.
    const file = target.page().waitForEvent('download');
    await bar.getByRole('button', { name: 'Save this one anyway' }).click();
    await checkFile(await file, id, false);
  }

  for (const id of ['A', 'B'] as const) {
    const other = id === 'A' ? 'B' : 'A';
    for (const menu of [false, true]) {
      test(`${id} above a later player, ${menu ? 'video menu' : 'page activation'}`, async () => {
        const view = await show(video(id, top) + video(other));
        await activate(session, view.page, menu ? { frameId: 0, srcUrl: `${local.url}/clips/${id}.mp4` } : {});
        await save(view, id);
      });
    }
    for (const corner of [false, true]) {
      test(`${corner ? 'uncovered corner' : 'side by side'} chooses ${id}`, async () => {
        const view = await show(video('A') + video('B', corner ? small + 'left:260px;top:150px' : side));
        await activate(session, view.page);
        await expect(pills(view.page)).toHaveCount(2);
        await view.page.locator('momentsnip-pill .p').nth(id === 'A' ? 0 : 1).click();
        await save(view, id);
      });
    }
  }

  for (const mode of ['swap', 'keyboard', 'fade earlier', 'fade later']) {
    test(`choosing a player that another one replaced meanwhile (${mode}): Save asks first`, async () => {
      const fade = mode.startsWith('fade');
      const pair = mode === 'keyboard' ? video('A') + video('B', side + ';z-index:3')
        : mode === 'fade earlier' ? video('B', 'opacity:0') + video('A', top)
        : video('A', top) + video('B', fade ? 'opacity:0' : '');
      // A separate player keeps the chooser open even if A is the only visible one in the stack.
      const view = await show(pair + (mode === 'swap' || fade ? video('third', side, 'B') : ''));
      const { page } = view;
      await activate(session, page);
      await expect(pills(page)).toHaveCount(2);
      await expect.poll(() => focusedPill(page)).toBe('Clip video 1 of 2');
      await page.waitForTimeout(150);
      const point = await page.locator('momentsnip-pill .p').first().boundingBox();
      await page.evaluate(async mode => {
        const a = document.querySelector<HTMLElement>('#A')!, b = document.querySelector<HTMLElement>('#B')!;
        if (mode === 'swap') b.style.zIndex = '3';
        else if (mode.startsWith('fade')) {
          a.style.transition = b.style.transition = 'opacity 150ms';
          a.style.opacity = '0';
          b.style.opacity = '1';
          await Promise.all(document.getAnimations().map(anim => anim.finished));
        } else b.style.left = '16px';
      }, mode);
      if (mode === 'keyboard') await page.keyboard.press('Enter');
      else await page.mouse.click(point!.x + 14, point!.y + 14);
      await waitForBarKind(page, 'ready');
      await asks(view, 'A');
    });
  }

  test('a player that moved over the other brings its pill along: a click there saves the player in front', async () => {
    const view = await show(video('A') + video('B', side + ';z-index:3'));
    const { page } = view;
    await activate(session, page);
    await expect(pills(page)).toHaveCount(2);
    const first = await page.locator('momentsnip-pill .p').first().boundingBox();
    await page.locator('#B').evaluate(el => { el.style.left = '16px'; });
    // Until B's pill lands, the same click still means A, which Save asks about (the keyboard case above).
    await expect.poll(async () => (await page.locator('momentsnip-pill .p').nth(1).boundingBox())?.x).toBe(first!.x);
    await page.mouse.click(first!.x + 14, first!.y + 14);
    await save(view, 'B');
  });

  for (const change of ['z-index', 'fade'] as const) {
    test(`another player takes its place after the bar opens (${change}): Save asks first`, async () => {
      const view = await show(video('A', top) + video('B', change === 'fade' ? 'opacity:0' : ''));
      await activate(session, view.page);
      await waitForBarKind(view.page, 'ready');
      await view.page.evaluate(change => {
        const a = document.querySelector<HTMLElement>('#A')!, b = document.querySelector<HTMLElement>('#B')!;
        if (change === 'fade') [a.style.opacity, b.style.opacity] = ['0', '1'];
        else b.style.zIndex = '3';
      }, change);
      await asks(view);
    });
  }

  test('a player that only fades out, with no other in its place, is still saved without a question', async () => {
    const view = await show(video('A') + video('B', side));
    await activate(session, view.page);
    await view.page.locator('momentsnip-pill .p').first().click();
    await waitForBarKind(view.page, 'ready');
    await view.page.locator('#A').evaluate(el => { el.style.opacity = '0'; });
    await save(view, 'A');
  });

  for (const id of ['A', 'B'] as const) {
    test(`a player that lets the pointer through, over another: both are offered, and ${id} saves ${id}`, async () => {
      const view = await show(video('A', top + ';pointer-events:none') + video('B'));
      await activate(session, view.page);
      await expect(pills(view.page)).toHaveCount(2);
      const boxes = await pills(view.page).locator('.p').evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON() as DOMRect));
      expect(boxes[0]!.right <= boxes[1]!.left || boxes[1]!.right <= boxes[0]!.left || boxes[0]!.bottom <= boxes[1]!.top || boxes[1]!.bottom <= boxes[0]!.top,
        'neither pill lies over the other').toBe(true);
      await view.page.locator('momentsnip-pill .p').nth(id === 'A' ? 0 : 1).click();
      await save(view, id);
    });
  }

  test('a menu URL that two overlapping players share offers both', async () => {
    const view = await show(video('A', top) + video('B', side, 'A'));
    await activate(session, view.page, { frameId: 0, srcUrl: local.url + '/clips/A.mp4' });
    await expect(pills(view.page)).toHaveCount(2);
  });

  for (const pass of [false, true]) {
    test(`transparent controls, pass-through video ${pass}`, async () => {
      const view = await show(video('A', pass ? 'pointer-events:none' : '') + '<div class="layer"></div>');
      await activate(session, view.page);
      await save(view, 'A');
    });
  }

  for (const id of ['A', 'B'] as const) {
    test(`a small player in the corner of a large one: both are offered, and ${id} saves ${id}`, async () => {
      const view = await show(video('A') + video('B', small));
      await activate(session, view.page);
      await expect(pills(view.page)).toHaveCount(2);
      await view.page.locator('momentsnip-pill .p').nth(id === 'A' ? 0 : 1).click();
      await save(view, id);
    });
  }

  for (const placement of ['shadow', 'frame'] as const) {
    test(`player in ${placement}`, async () => {
      const view = await show(video('A'), placement);
      await activate(session, view.page);
      await save(view, 'A');
    });
  }

  // A page player over a same-origin frame hid the frame's player from the page, but not
  // from the frame's own check, so Tab reached an invisible pill and Enter, Enter saved the hidden player.
  test.describe('a player in a frame under the page', () => {
    const whole = 'left:0;top:0;width:640px;height:360px';
    const cover = video('B', whole + ';z-index:2');
    const controls = (html: string) => html.replace(/<video /g, '<video controls ');

    /** Player A (or `inFrame`) in a same-origin frame at the page origin, one frame deeper when `nest`; `above` in the page. */
    async function framed(above: string, { nest = false, inFrame = video('A') } = {}) {
      const page = await session.context.newPage();
      const downloads = collectDownloads(page);
      await page.goto(local.url + blank);
      const css = '<style>video,iframe,.layer{position:absolute;left:16px;top:16px;width:480px;height:270px;border:0}</style>';
      // Chrome refuses a frame whose URL two of its ancestors already have, so the inner one adds a query.
      const srcs = nest ? [blank, blank + '?inner'] : [blank];
      const frame = (src: string) => `<iframe src="${src}" style="${whole}"></iframe>`;
      await page.evaluate(html => { document.body.innerHTML = html; }, css + frame(srcs[0]!) + above);
      let target = page.mainFrame();
      for (const [i, src] of srcs.entries()) {
        // The first <iframe> of each document is the one holding the player (a cover may be another frame).
        const child = await target.locator('iframe').first().elementHandle();
        await expect.poll(async () => (await child!.contentFrame())?.url()).toBe(local.url + src);
        target = (await child!.contentFrame())!;
        const next = srcs[i + 1];
        if (next) await target.evaluate(html => { document.body.innerHTML = html; }, css + frame(next));
      }
      await target.evaluate(html => { document.body.innerHTML = html; }, css + inFrame);
      for (const f of page.frames()) {
        await expect.poll(() => f.locator('video').evaluateAll(nodes => nodes.every(v => (v as HTMLVideoElement).readyState >= 2))).toBe(true);
      }
      expect(await target.locator('video').count()).toBeGreaterThan(0);
      return { page, target, downloads };
    }

    /** Presses Tab until `reached`, at most 30 times. */
    async function tabUntil(page: Page, reached: () => Promise<boolean>): Promise<boolean> {
      for (let i = 0; i < 30; i++) {
        await page.keyboard.press('Tab');
        if (await reached()) return true;
      }
      return false;
    }
    const focusInFrame = (page: Page) => page.evaluate(() => document.activeElement?.localName === 'iframe');

    for (const third of [false, true]) {
      test(`keyboard: Tab into the covered frame, Enter, Enter saves nothing from it (${third ? 'chooser' : 'one visible player'})`, async () => {
        // Tab walks B's native controls first. The frame gets a plain button to reach, not native
        // controls: their overflow menu has Chrome's own Download, which Enter, Enter would pick (not Momentsnip's).
        const button = '<button type="button" style="position:absolute;left:520px;top:16px">Frame control</button>';
        const view = await framed(controls(cover + (third ? video('third', 'left:660px', 'B') : '')), { inFrame: video('A') + button });
        const { page, target, downloads } = view;
        await activate(session, page);
        await expect.poll(async () => await count(page)).toBeGreaterThan(0);
        // The 0.1.6 path: Tab until focus reaches Momentsnip inside the frame, then Enter, Enter. With nothing
        // of Momentsnip's there, the walk ends on the frame's own controls and presses Enter, Enter there.
        const ours = () => target.evaluate(() => !!document.activeElement?.localName.startsWith('momentsnip-'));
        const reachedOurs = await tabUntil(page, async () => await focusInFrame(page) && await ours());
        if (!reachedOurs) expect(await tabUntil(page, () => focusInFrame(page))).toBe(true);
        await page.keyboard.press('Enter');
        await page.keyboard.press('Enter');
        await page.waitForTimeout(1500);
        expect(downloads).toHaveLength(0);
        expect(reachedOurs).toBe(false);
        // The frame offers nothing (no pill, bar or hint); the page offers B, numbered without the hidden player.
        expect(await momentsnipNodes(target)).toBe(0);
        if (third) {
          await expect(pills(page)).toHaveCount(2);
          expect(await page.locator('momentsnip-pill .p').evaluateAll(els => els.map(e => e.getAttribute('aria-label'))))
            .toEqual(['Clip video 1 of 2', 'Clip video 2 of 2']);
        } else await expect(page.locator('momentsnip-bar section.bar[data-kind="ready"]')).toBeVisible();
      });
    }

    for (const menu of [false, true]) {
      test(`pointer on the covered frame's layout saves the page player, never the framed one (${menu ? 'video menu' : 'page activation'})`, async () => {
        const view = await framed(cover);
        await activate(session, view.page, menu ? { frameId: 0, srcUrl: `${local.url}/clips/B.mp4` } : {});
        expect(await momentsnipNodes(view.target)).toBe(0);
        await save({ ...view, target: view.page.mainFrame() }, 'B');
      });
    }

    test('pointer on the visible pill of a chooser over the covered frame saves the page player', async () => {
      const view = await framed(cover + video('third', 'left:660px', 'B'));
      await activate(session, view.page);
      await expect(pills(view.page)).toHaveCount(2);
      expect(await momentsnipNodes(view.target)).toBe(0);
      await view.page.locator('momentsnip-pill .p').first().click();
      await save({ ...view, target: view.page.mainFrame() }, 'B');
    });

    for (const keys of [false, true]) {
      test(`a visible framed player beside a page player is still chosen and saved (${keys ? 'keyboard' : 'pointer'})`, async () => {
        const view = await framed(video('B', 'left:660px'));
        const { page, target } = view;
        await activate(session, page);
        await expect(pills(page)).toHaveCount(1);
        await expect(target.locator('momentsnip-pill')).toHaveCount(1);
        if (keys) {
          await expect.poll(() => focusedPill(page)).toBe('Clip video 1 of 2');
          const reached = await tabUntil(page, async () => await focusInFrame(page) && await focusedPill(target) === 'Clip video 2 of 2');
          expect(reached).toBe(true);
          await page.keyboard.press('Enter');
        } else await target.locator('momentsnip-pill .p').click();
        await save(view, 'A', keys);
      });
    }

    for (const id of ['A', 'B'] as const) {
      test(`a frame partly covered away from its sample point chooses ${id}, as in one page`, async () => {
        // B covers the top right of A, not the point 24 px inside A's top left corner, nor the frame's bar below A.
        const view = await framed(video('B', small + 'left:400px;top:16px'));
        const { page, target } = view;
        await activate(session, page);
        await expect(pills(page)).toHaveCount(1);
        await expect(target.locator('momentsnip-pill')).toHaveCount(1);
        await (id === 'A' ? target : page.mainFrame()).locator('momentsnip-pill .p').click();
        await save(id === 'A' ? view : { ...view, target: page.mainFrame() }, id);
      });
    }

    test('a small page player where the framed one would show its pill wins: the frame cannot show it on top', async () => {
      const view = await framed(video('B', small + 'left:0;top:0'));
      await activate(session, view.page);
      expect(await momentsnipNodes(view.target)).toBe(0);
      await save({ ...view, target: view.page.mainFrame() }, 'B');
    });

    test('a player two frames deep under a page player is not offered', async () => {
      const view = await framed(cover, { nest: true });
      await activate(session, view.page);
      expect(await momentsnipNodes(view.target)).toBe(0);
      await save({ ...view, target: view.page.mainFrame() }, 'B');
    });

    test('a page player moved over the frame after its bar opens: Save asks first', async () => {
      const view = await framed('');
      await activate(session, view.page);
      await waitForBarKind(view.target, 'ready');
      await view.page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), cover);
      // A player that has not loaded shows nothing, so it covers nothing yet.
      await expect.poll(() => view.page.locator('#B').evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
      await view.target.locator('momentsnip-bar button.save').focus();
      await view.page.keyboard.press('Enter');
      await expect(view.target.locator('momentsnip-bar #pc-msg')).toContainText(BEHIND);
      await view.page.waitForTimeout(500);
      expect(view.downloads).toHaveLength(0);
    });

    test('a page player moved over the frame while choosing: Save asks first', async () => {
      const view = await framed(video('B', 'left:660px;z-index:2'));
      const { page, target, downloads } = view;
      await activate(session, page);
      await expect(target.locator('momentsnip-pill')).toHaveCount(1);
      await page.locator('#B').evaluate((el, style) => { el.setAttribute('style', style); }, whole + ';z-index:2');
      await target.locator('momentsnip-pill .p').focus();
      await page.keyboard.press('Enter');
      await waitForBarKind(target, 'ready');
      await target.locator('momentsnip-bar button.save').focus();
      await page.keyboard.press('Enter');
      await expect(target.locator('momentsnip-bar #pc-msg')).toContainText(BEHIND);
      await page.waitForTimeout(500);
      expect(downloads).toHaveLength(0);
    });
  });
});
