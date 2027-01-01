// Review gap (g), DESIGN §3: the layout depends on the bar's width only. On 640 and 960 px videos
// the controls fit a single row, and the strip, Save, Close and the bar keep their exact place through
// ready -> saving -> saved, for MP4 and HLS pages, and no control wraps. Close sits beside the strip; while a
// clip is being made it gives way to Cancel, in Save's row.
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { collectDownloads, modeChip } from '../helpers/bar';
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
  strip: Box;
  more: Box;
  save: Box;
  /** Close, beside the strip, and whether it can be used. */
  end: Box;
  closes: boolean;
  /** Cancel, in Save's row, while a clip is saved. */
  cancel: Box | null;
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

async function layout(page: Page): Promise<Layout> {
  // Buttons grow a little under the pointer, so measure with the pointer away from the bar and the buttons at rest.
  await page.mouse.move(1270, 5);
  await page.waitForFunction(() => {
    const root = [...document.querySelectorAll('momentsnip-bar')].pop()!.shadowRoot!;
    return [...root.querySelectorAll<HTMLElement>('.row .btn')].every((b) => !b.offsetWidth || ['1', 'none'].includes(getComputedStyle(b).scale));
  });
  return page.evaluate(() => {
    const host = [...document.querySelectorAll('momentsnip-bar')].pop()!;
    const root = host.shadowRoot!;
    const box = (el: Element): { x: number; y: number; w: number; h: number } => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    const shown = (el: HTMLElement): boolean => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
    const bar = root.querySelector<HTMLElement>('section.bar')!;
    const end = root.querySelector<HTMLElement>('button.close')!, cancel = root.querySelector<HTMLElement>('button.cancel')!;
    // A control wraps when its text's line boxes sit on more than one line.
    const wrapped: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('button, .qw, .ro bdi')) {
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
      times: box(root.querySelector('.ro bdi')!),
      strip: box(root.querySelector('.tl')!),
      more: box(root.querySelector('.more')!),
      save: box(root.querySelector('button.save')!),
      end: box(end),
      closes: shown(end),
      cancel: shown(cancel) ? box(cancel) : null,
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

type Kind = 'mp4' | 'hls';

for (const width of [640, 960]) {
  for (const kind of ['mp4', 'hls'] as Kind[]) {
    test(`${width} px ${kind}: the strip, Save, Close and the bar height stay put from ready to saving to saved`, async () => {
      const page = await session.context.newPage();
      proxy = await startLoggingProxy(pages.url);
      await open(page, kind === 'mp4' ? `/pages/mp4.html?media=${proxy.url}` : `/pages/hls.html?media=${proxy.url}`, width);
      await expect(modeChip(page)).toContainText('Fast copy');
      // From here on Momentsnip's requests wait, so the bar stays in "saving" while it is measured.
      proxy.hold(true);
      const video = (await page.locator('video').boundingBox())!;
      const ready = await layout(page);
      console.log(
        `[layout ${width} ${kind}] video ${video.width}x${video.height}, bar ${ready.bar.w.toFixed(0)}x${ready.bar.h.toFixed(1)} ` +
          `at y ${ready.bar.y.toFixed(0)}, save ${ready.save.w.toFixed(0)}x${ready.save.h.toFixed(0)} at (${(ready.save.x - ready.bar.x).toFixed(0)}, ${(ready.save.y - ready.bar.y).toFixed(0)}), ` +
          `close at (${(ready.end.x - ready.bar.x).toFixed(0)}, ${(ready.end.y - ready.bar.y).toFixed(0)})`,
      );
      expect(ready.closes).toBe(true);
      expect(ready.cancel).toBeNull();
      expect(ready.wrapped).toEqual([]);
      // Save, More, Close and Play stand in one row. A wide dock has the strip in that row too; a narrow one gives it its own, above.
      const middle = (b: Box): number => b.y + b.h / 2;
      for (const b of [ready.play, ready.more, ready.end]) expect(Math.abs(middle(b) - middle(ready.save))).toBeLessThanOrEqual(1);
      const row = [ready.play, ready.more, ready.end, ready.save];
      if (width >= 720) {
        row.splice(1, 0, ready.strip);
        expect(Math.abs(middle(ready.strip) - middle(ready.save))).toBeLessThanOrEqual(1);
      } else expect(ready.strip.y + ready.strip.h).toBeLessThanOrEqual(ready.save.y);
      // The strip's box has 16 px of its own on each side, for a handle at the very end.
      row.forEach((b, i) => i && expect(b.x + (b === ready.strip ? 16 : 0)).toBeGreaterThan(row[i - 1]!.x + row[i - 1]!.w - (row[i - 1] === ready.strip ? 16 : 0)));
      // The times stand over the strip, and the player ends above them.
      expect(ready.times.y).toBeGreaterThanOrEqual(video.y + video.height);
      expect(ready.times.y).toBeLessThan(ready.strip.y);
      // The bar takes the video's width (DESIGN §3, rule 1) and sits below it.
      expect(Math.abs(ready.bar.w - width)).toBeLessThanOrEqual(1);
      expect(ready.bar.y).toBeGreaterThanOrEqual(video.y + video.height);

      const downloads = collectDownloads(page);
      await saveButton(page).click();
      const busyKind = 'saving';
      await waitForBarKind(page, busyKind);
      if (proxy) await expect.poll(() => proxy!.requests.some((r) => r.state === 'held')).toBe(true);
      const busy = await layout(page);
      expect(busy.kind).toBe(busyKind);
      // A copy that goes on by itself can be left alone: Close stays where it was.
      expect(busy.closes).toBe(true);
      expect(busy.wrapped).toEqual([]);
      expectSameBox(busy.bar, ready.bar, `${busyKind} bar`);
      expectSameBox(busy.save, ready.save, `${busyKind} save`);
      expectSameBox(busy.strip, ready.strip, `${busyKind} strip`);
      expectSameBox(busy.end, ready.end, `${busyKind} close`);
      // Cancel takes the place of the settings and tools buttons: in Save's row, before it, over nothing.
      const cancel = busy.cancel!;
      expect(Math.abs(cancel.y + cancel.h / 2 - (busy.save.y + busy.save.h / 2))).toBeLessThanOrEqual(1);
      for (const b of [busy.play, busy.more, busy.end, busy.save]) {
        if (b.w) expect(cancel.x + cancel.w <= b.x || b.x + b.w <= cancel.x, `Cancel ${cancel.x} beside ${b.x}`).toBe(true);
      }
      expect(cancel.x + cancel.w).toBeLessThanOrEqual(busy.save.x);

      proxy?.hold(false);
      await expect.poll(() => downloads.length, { timeout: 60_000 }).toBe(1);
      await waitForBarKind(page, 'saved');
      const saved = await layout(page);
      console.log(`[layout ${width} ${kind}] ${busyKind} and saved match ready: bar h ${busy.bar.h.toFixed(1)} / ${saved.bar.h.toFixed(1)}`);
      expect(saved.closes).toBe(true);
      expect(saved.cancel).toBeNull();
      expect(saved.wrapped).toEqual([]);
      expectSameBox(saved.bar, ready.bar, 'saved bar');
      expectSameBox(saved.save, ready.save, 'saved save');
      expectSameBox(saved.strip, ready.strip, 'saved strip');
      expectSameBox(saved.end, ready.end, 'saved close');
    });
  }
}

// Reflow (400 % zoom of a 1280 x 800 window is 320 x 200): a bar taller than the viewport scrolls, but Save
// stays whole and on top at every scroll position. (Where the quality menu opens then: bar.test.ts.)
for (const [w, h] of [[320, 200], [640, 200]] as const) {
  test(`${w} x ${h} viewport: a bar too tall for the window scrolls, and Save stays in view at every scroll position`, async () => {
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
    await expect(page.locator('momentsnip-bar .msgrow')).toBeVisible();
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
      expect(await at(where), 'one row, '+where).toMatchObject({inside:true,onTop:true});
    }
    const more = page.locator('momentsnip-bar .more');
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    for (const where of ['top', 'middle', 'bottom'] as const) {
      expect(await at(where), `scrolled to the ${where}`).toMatchObject({ inside: true, onTop: true });
    }
  });
}
