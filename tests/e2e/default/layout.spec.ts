// Review gap (g), DESIGN §3: the layout depends on the bar's width only. On 640 and 960 px videos
// the controls fit a single row, Save and Close/Cancel keep their exact place and the bar its height
// through ready -> saving (or recording) -> saved, for MP4, HLS and record pages, and no control wraps.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { collectDownloads, focusedInBar, modeChip } from '../helpers/bar';
import { startLoggingProxy, type LoggingProxy } from '../helpers/proxy';

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Layout {
  kind: string;
  bar: Box;
  play: Box;
  times: Box;
  mode: Box;
  save: Box;
  /** The Close/Cancel slot (DESIGN §4: as wide as Cancel in every state). */
  slot: Box;
  /** The visible button in that slot: Close (an icon at the slot's end edge) or Cancel (the whole slot). */
  end: Box;
  endIs: string;
  /** Controls whose text runs over more than one line. */
  wrapped: string[];
}

let pages: FixtureServer;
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
  proxy = null;
});

function layout(page: Page): Promise<Layout> {
  return page.evaluate(() => {
    const host = [...document.querySelectorAll('momentsnip-bar')].pop()!;
    const root = host.shadowRoot!;
    const box = (el: Element): { x: number; y: number; w: number; h: number } => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    const shown = (el: HTMLElement): boolean => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const bar = root.querySelector<HTMLElement>('section.bar')!;
    const end = [...root.querySelectorAll<HTMLElement>('button.close, button.cancel')].find(shown)!;
    // A control wraps when its text's line boxes sit on more than one line.
    const wrapped: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('button, .qw, .ro')) {
      if (!shown(el) || !el.textContent?.trim()) continue;
      const range = document.createRange();
      // Save has a separate 3 px progress fill at its bottom edge. Range
      // includes that non-text box once progress is nonzero. Only the label can wrap.
      range.selectNodeContents(el.matches('button.save') ? el.querySelector('.lbl')! : el);
      const lines: number[] = [];
      for (const r of range.getClientRects()) {
        if (r.height === 0 || r.width === 0) continue;
        const mid = r.top + r.height / 2;
        if (!lines.some((l) => Math.abs(l - mid) < r.height / 2)) lines.push(mid);
      }
      if (lines.length > 1) wrapped.push(`${el.className}: "${el.textContent.trim()}"`);
    }
    return {
      kind: bar.dataset.kind ?? '',
      bar: box(bar),
      play: box(root.querySelector('.play')!),
      times: box(root.querySelector('.ro')!),
      mode: box(root.querySelector('.chip')!),
      save: box(root.querySelector('button.save')!),
      slot: box(root.querySelector('.end')!),
      end: box(end),
      endIs: end.className,
      wrapped,
    };
  });
}

function expectSameBox(actual: Box, expected: Box, what: string): void {
  for (const k of ['x', 'y', 'w', 'h'] as const) {
    expect(Math.abs(actual[k] - expected[k]), `${what}.${k}: ${actual[k]} vs ${expected[k]}`).toBeLessThanOrEqual(0.5);
  }
}

async function open(page: Page, path: string, width: number): Promise<void> {
  // Tall enough that the bar docks below even the 960 px (540 px high) player.
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`${pages.url}${path}${path.includes('?') ? '&' : '?'}w=${width}`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  // Measure only once the open motion (fade + 4 px rise) and any transition in the bar have finished.
  // A finished animation with fill 'both' stays listed, so wait on its state, not on an empty list.
  await page.waitForFunction(() => {
    const root = [...document.querySelectorAll('momentsnip-bar')].pop()?.shadowRoot;
    return !!root && root.getAnimations().every((a) => a.playState === 'finished' || a.playState === 'idle');
  });
}

type Kind = 'mp4' | 'hls' | 'record';

for (const width of [640, 960]) {
  for (const kind of ['mp4', 'hls', 'record'] as Kind[]) {
    test(`${width} px ${kind}: Save, Close/Cancel and the bar height stay put from ready to ${kind === 'record' ? 'recording' : 'saving'} to saved`, async () => {
      const page = await session.context.newPage();
      if (kind === 'record') {
        await open(page, '/pages/blob-only.html', width);
        await expect(modeChip(page)).toContainText('Real-time recording');
        // A 2 s range, so the recording is short.
        await expect.poll(() => focusedInBar(page)).toBe('Clip start');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Home');
        await page.keyboard.press('Shift+ArrowRight');
      } else {
        proxy = await startLoggingProxy(pages.url);
        await open(page, kind === 'mp4' ? `/pages/mp4.html?media=${proxy.url}` : `/pages/hls.html?media=${proxy.url}`, width);
        await expect(modeChip(page)).toContainText('Fast copy');
        // From here on Momentsnip's requests wait, so the bar stays in "saving" while it is measured.
        proxy.hold(true);
      }
      const video = (await page.locator('video').boundingBox())!;
      const ready = await layout(page);
      console.log(
        `[layout ${width} ${kind}] video ${video.width}x${video.height}, bar ${ready.bar.w.toFixed(0)}x${ready.bar.h.toFixed(1)} ` +
          `at y ${ready.bar.y.toFixed(0)}, save ${ready.save.w.toFixed(0)}x${ready.save.h.toFixed(0)} at (${(ready.save.x - ready.bar.x).toFixed(0)}, ${(ready.save.y - ready.bar.y).toFixed(0)}), ` +
          `close/cancel slot ${ready.slot.w.toFixed(0)} wide at (${(ready.slot.x - ready.bar.x).toFixed(0)}, ${(ready.slot.y - ready.bar.y).toFixed(0)})`,
      );
      expect(ready.endIs).toContain('close');
      // Close is the icon at the slot's end edge.
      expect(Math.abs(ready.end.x + ready.end.w - (ready.slot.x + ready.slot.w))).toBeLessThanOrEqual(0.5);
      expect(ready.wrapped).toEqual([]);
      // Play sits beside the selection times and mode stays beside Save, even on wider players.
      for (const box of [ready.play, ready.times, ready.mode]) {
        expect(Math.abs(box.y + box.h / 2 - (ready.save.y + ready.save.h / 2))).toBeLessThanOrEqual(1);
      }
      for (const [a, b] of [[ready.play, ready.times], [ready.mode, ready.save]] as const) {
        const gap = b.x - (a.x + a.w);
        expect(gap).toBeGreaterThan(0);
        expect(gap).toBeLessThanOrEqual(12);
      }
      // The bar takes the video's width (DESIGN §3, rule 1) and sits below it.
      expect(Math.abs(ready.bar.w - width)).toBeLessThanOrEqual(1);
      expect(ready.bar.y).toBeGreaterThanOrEqual(video.y + video.height);

      const downloads = collectDownloads(page);
      await saveButton(page).click();
      const busyKind = kind === 'record' ? 'recording' : 'saving';
      await waitForBarKind(page, busyKind);
      if (proxy) await expect.poll(() => proxy!.requests.some((r) => r.state === 'held')).toBe(true);
      const busy = await layout(page);
      expect(busy.kind).toBe(busyKind);
      expect(busy.endIs).toContain('cancel');
      expect(busy.wrapped).toEqual([]);
      expectSameBox(busy.bar, ready.bar, `${busyKind} bar`);
      expectSameBox(busy.save, ready.save, `${busyKind} save`);
      expectSameBox(busy.slot, ready.slot, `${busyKind} close/cancel slot`);
      // Cancel fills the slot Close sat in, so the end edge is where Close's was.
      expectSameBox(busy.end, busy.slot, `${busyKind} cancel fills the slot`);

      proxy?.hold(false);
      await expect.poll(() => downloads.length, { timeout: 60_000 }).toBe(1);
      await waitForBarKind(page, 'saved');
      const saved = await layout(page);
      console.log(`[layout ${width} ${kind}] ${busyKind} and saved match ready: bar h ${busy.bar.h.toFixed(1)} / ${saved.bar.h.toFixed(1)}`);
      expect(saved.endIs).toContain('close');
      expect(saved.wrapped).toEqual([]);
      expectSameBox(saved.bar, ready.bar, 'saved bar');
      expectSameBox(saved.save, ready.save, 'saved save');
      expectSameBox(saved.slot, ready.slot, 'saved close/cancel slot');
      expectSameBox(saved.end, ready.end, 'saved close');
    });
  }
}

// Reflow (400 % zoom of a 1280 x 800 window is 320 x 200): a bar taller than the viewport scrolls, but Save
// stays whole and on top at every scroll position. (Where the quality menu opens then: bar.test.ts.)
for (const [w, h] of [[320, 200], [640, 200]] as const) {
  test(`${w} x ${h} viewport: the bar scrolls and Save stays in view at every scroll position`, async () => {
    const page = await session.context.newPage();
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`${pages.url}/pages/mp4.html`);
    await waitForVideo(page);
    // The page's heading pushes the video below a 200 px viewport.
    await page.locator('video').evaluate((v) => v.scrollIntoView({ block: 'start' }));
    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
    await page.waitForFunction(() => {
      const root = [...document.querySelectorAll('momentsnip-bar')].pop()?.shadowRoot;
      return !!root && root.getAnimations().every((a) => a.playState === 'finished' || a.playState === 'idle');
    });
    const at = (where: 'top' | 'middle' | 'bottom') =>
      page.evaluate((where) => {
        const root = [...document.querySelectorAll('momentsnip-bar')].pop()!.shadowRoot!;
        const bar = root.querySelector<HTMLElement>('section.bar')!;
        const max = bar.scrollHeight - bar.clientHeight;
        bar.scrollTop = where === 'top' ? 0 : where === 'bottom' ? max : max / 2;
        const b = bar.getBoundingClientRect();
        const s = root.querySelector('.save')!.getBoundingClientRect();
        const hit = root.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
        return { scrolls: max > 0, inside: s.top >= b.top && s.bottom <= b.bottom, onTop: !!hit?.closest('.save') };
      }, where);
    for (const where of ['top', 'middle', 'bottom'] as const) {
      expect(await at(where), `scrolled to the ${where}`).toEqual({ scrolls: true, inside: true, onTop: true });
    }
  });
}
