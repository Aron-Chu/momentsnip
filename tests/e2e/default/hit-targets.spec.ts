// PC-09, PC-10 and V1 (DESIGN §3, §4): at every size, zoom and input the bar ships at, a press at the centre of
// either time (the handles), either edge of the clip on the strip, Save and Close/Cancel lands on that very control (the shadow root's own hit test, under the
// page's). Checked at open, after keyboard focus and through layout changes (saving, saved, a resize), and with
// an RTL page, in fullscreen, on a small player, with the handles close together, with hour timecodes and with
// nothing to copy. Drags are real pointer input: the mouse, or touch through CDP on a touch screen. Targets are at
// least 24 px on a fine pointer and 44 px on touch. The keyboard route ends with Save, Escape and focus return.
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import {
  activate,
  handles,
  launchWithExtension,
  saveButton,
  waitForBarKind,
  waitForVideo,
  type ExtensionSession,
  type Screen,
} from '../helpers/extension';
import { focusedInBar, selectedRange } from '../helpers/bar';
import { startLoggingProxy, type LoggingProxy } from '../helpers/proxy';

/** `in` and `out` are the two times, which are what is dragged; the edges are the strip under each end of the clip. */
type Target = 'in' | 'out' | 'inEdge' | 'outEdge' | 'save' | 'end';
const ALL: Target[] = ['in', 'out', 'inEdge', 'outEdge', 'save', 'end'];
const HANDLES: Target[] = ['in', 'out', 'inEdge', 'outEdge'];

interface Probe {
  ok: boolean;
  /** What the page and then the shadow root put at the target's centre. */
  hit: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** The target had to be scrolled into view first. */
  scrolled: boolean;
}

/** `name` and the element the bar shows for it: the two times, the two edges, Save, and Close or Cancel in the end slot. */
function probe(page: Page, which: Target | 'focused', reveal: boolean): Promise<Probe & { name: string }> {
  return page.evaluate(
    ({ which, reveal }) => {
      const none = { ok: false, x: 0, y: 0, w: 0, h: 0, scrolled: false };
      const host = [...document.querySelectorAll('momentsnip-bar')].pop();
      const root = host?.shadowRoot;
      if (!host || !root) return { ...none, hit: 'no bar', name: '' };
      const shown = (el: HTMLElement): boolean => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
      const hs = root.querySelectorAll<HTMLElement>('.h');
      const el =
        which === 'focused'
          ? (root.activeElement as HTMLElement | null)
          : which === 'inEdge'
            ? hs[0]
            : which === 'outEdge'
              ? hs[1]
              : which === 'in' || which === 'out'
                ? root.querySelector<HTMLElement>(`.ro .${which}`)
              : which === 'save'
                ? root.querySelector<HTMLElement>('button.save')
                : [...root.querySelectorAll<HTMLElement>('button.close, button.cancel')].find(shown);
      if (!el) return { ...none, hit: 'missing', name: '' };
      const name = el.getAttribute('aria-label') || el.className || el.localName;
      const test = () => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const top = document.elementFromPoint(x, y);
        const inner = root.elementFromPoint(x, y);
        // When the edges are close their boxes overlap; a press on either box takes the edge that is
        // nearer (bar.ts), which at a box's own centre is that edge.
        const ok = top === host && !!inner && (el.contains(inner) || (el.classList.contains('h') && !!inner.closest('.h')));
        const hit = `${top?.localName ?? 'nothing'} > ${inner ? `${inner.localName}.${inner.className}` : 'nothing'}`;
        return { ok, hit, x, y, w: r.width, h: r.height };
      };
      const first = test();
      if (first.ok || !reveal) return { ...first, scrolled: false, name };
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return { ...test(), scrolled: true, name };
    },
    { which, reveal },
  );
}

/** Waits up to 5 s for `which` to be on top (a layout change or the open motion may still be settling). */
async function onTop(page: Page, which: Target | 'focused', label: string, reveal = false): Promise<Probe & { name: string }> {
  const until = Date.now() + 5_000;
  for (;;) {
    const p = await probe(page, which, reveal);
    if (p.ok || Date.now() > until) {
      expect(p.ok, `${label}: ${which === 'focused' ? `focused ${p.name}` : which} is under ${p.hit}`).toBe(true);
      return p;
    }
    await page.waitForTimeout(100);
  }
}

/** Every target on top; those in `reveal` may need a scroll of the bar first (a message pushed them out of view). */
async function expectOnTop(page: Page, label: string, coarse: boolean, reveal: Target[] = []): Promise<Record<Target, Probe>> {
  const got = {} as Record<Target, Probe>;
  for (const t of ALL) {
    const p = await onTop(page, t, label, reveal.includes(t));
    // WCAG 2.5.8 on a fine pointer; 44 px (2.5.5, platform guidance) on touch.
    const min = coarse ? 44 : 24;
    expect(Math.min(p.w, p.h), `${label}: ${t} is ${p.w.toFixed(1)} x ${p.h.toFixed(1)}`).toBeGreaterThanOrEqual(min - 0.5);
    got[t] = p;
  }
  return got;
}

async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const root = [...document.querySelectorAll('momentsnip-bar')].pop()?.shadowRoot;
    return !!root && root.getAnimations().every((a) => a.playState === 'finished' || a.playState === 'idle');
  });
}

const isTight = (page: Page): Promise<boolean> => page.locator('momentsnip-bar section.bar').evaluate((b) => b.classList.contains('tight'));

let pages: FixtureServer;
let proxy: LoggingProxy | null = null;
let session: ExtensionSession | undefined;

test.beforeAll(async () => {
  pages = await startFixtureServer();
});
test.afterAll(async () => {
  await pages?.close();
});
test.afterEach(async () => {
  await session?.close();
  session = undefined;
  await proxy?.close().catch(() => undefined);
  proxy = null;
});

/** Opens `path` in a browser with `screen`, puts focus on the page's first link, shows the video and opens the bar. */
async function openOn(screen: Screen, path: string, ready: (page: Page) => Promise<void> = waitForVideo, kind: 'ready' | 'notice' = 'ready'): Promise<Page> {
  session = await launchWithExtension('e2e', screen);
  const page = await session.context.newPage();
  await page.goto(`${pages.url}${path}`);
  await ready(page);
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'the screen is a touch screen').toBe(!!screen.hasTouch);
  // The user was on the page's first link when they invoked Momentsnip (focus goes back there on close).
  await page.bringToFront();
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Home');
  // The page's heading pushes the video below a 200 px viewport.
  await page.locator('video').evaluate((v) => v.scrollIntoView({ block: 'start' }));
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, kind);
  await settled(page);
  return page;
}

const PHONE_ZOOM: Screen = { viewport: { width: 320, height: 200 }, deviceScaleFactor: 4, hasTouch: true };

interface Case {
  name: string;
  screen: Screen;
  /** The player's CSS width (mp4.html ?w=), when not the page's own. */
  player?: number;
  tight: boolean;
  /** The size the window changes to while the bar is open. */
  resizeTo: { width: number; height: number };
}

const CASES: Case[] = [
  { name: '320 x 200 at 400 % zoom, touch', screen: PHONE_ZOOM, tight: true, resizeTo: { width: 640, height: 480 } },
  {
    name: '320 x 200 at 400 % zoom, mouse',
    screen: { ...PHONE_ZOOM, hasTouch: false },
    tight: true,
    resizeTo: { width: 640, height: 480 },
  },
  { name: '320 x 680', screen: { viewport: { width: 320, height: 680 } }, tight: false, resizeTo: { width: 320, height: 200 } },
  {
    name: '390 x 844 phone, touch',
    screen: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true },
    tight: false,
    resizeTo: { width: 320, height: 200 },
  },
  { name: '480 x 800', screen: { viewport: { width: 480, height: 800 } }, tight: false, resizeTo: { width: 320, height: 200 } },
  { name: '640 x 480', screen: { viewport: { width: 640, height: 480 } }, tight: false, resizeTo: { width: 320, height: 200 } },
  { name: '960 x 800', screen: { viewport: { width: 960, height: 800 } }, player: 800, tight: false, resizeTo: { width: 390, height: 844 } },
];

for (const c of CASES) {
  test(`${c.name}: handles, Save and Close/Cancel are on top at open, on keyboard focus, saving, saved and after a resize`, async () => {
    const coarse = !!c.screen.hasTouch;
    proxy = await startLoggingProxy(pages.url);
    const page = await openOn(c.screen, `/pages/mp4.html?media=${proxy.url}${c.player ? `&w=${c.player}` : ''}`);
    expect(await isTight(page), 'the bar is taller than the viewport').toBe(c.tight);

    // At open: everything on top, nothing scrolled.
    const open = await expectOnTop(page, 'open', coarse);
    console.log(
      `[hit ${c.name}] open: ${ALL.map((t) => `${t} ${open[t].w.toFixed(0)}x${open[t].h.toFixed(0)}`).join(', ')}, tight ${c.tight}`,
    );
    // The quality lives under More, so the row holds only the times and the actions.
    await expect(page.locator('momentsnip-bar .row .qw')).toHaveCount(0);

    // Keyboard: every control Tab reaches is on top when it has focus (focus scrolls a tight bar).
    const visited: string[] = [];
    expect(await focusedInBar(page)).toBe('Clip start');
    for (let i = 0; i < 20; i++) {
      const name = await focusedInBar(page);
      // Each edge has two stops, its handle and its written time, under one name.
      if (!name || visited.filter((n) => n === name).length > 1) break;
      visited.push(name);
      await onTop(page, 'focused', `Tab ${i}`);
      await page.keyboard.press('Tab');
    }
    console.log(`[hit ${c.name}] Tab order: ${visited.join(' | ')}`);
    for (const edge of ['Clip start', 'Clip end']) expect(visited.filter((n) => n === edge)).toHaveLength(2);
    expect(visited.some((n) => n.includes('save'))).toBe(true);

    // Save from the keyboard. The bar changes to "saving" (progress in Save, Cancel in the end slot), then "saved".
    await saveButton(page).focus();
    await onTop(page, 'focused', 'Save focused');
    proxy.hold(true);
    const download = page.waitForEvent('download', { timeout: 45_000 });
    await page.keyboard.press('Enter');
    await waitForBarKind(page, 'saving');
    await expect.poll(() => proxy!.requests.some((r) => r.state === 'held')).toBe(true);
    await expectOnTop(page, 'saving', coarse, HANDLES);
    proxy.hold(false);
    await download;
    await waitForBarKind(page, 'saved');
    // The saved line may push the handles of a tight bar up out of view; they stay one scroll away.
    const saved = await expectOnTop(page, 'saved', coarse, HANDLES);
    console.log(`[hit ${c.name}] saved: handles needed a scroll: ${saved.in.scrolled || saved.out.scrolled}`);

    // The window changes size while the bar is open (rotation, a zoom change): the bar lays out again.
    await page.setViewportSize(c.resizeTo);
    const resized = await expectOnTop(page, `resized to ${c.resizeTo.width} x ${c.resizeTo.height}`, coarse, HANDLES);
    console.log(`[hit ${c.name}] after resize to ${c.resizeTo.width} x ${c.resizeTo.height}: tight ${await isTight(page)}, save ${resized.save.w.toFixed(0)}x${resized.save.h.toFixed(0)}`);

    // Escape closes, and focus goes back to where the user was.
    await saveButton(page).focus();
    await page.keyboard.press('Escape');
    await expect.poll(() => page.locator('momentsnip-bar').count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Home');
  });
}

test('an RTL page: the bar keeps time left to right and every target is on top (390 x 844 touch)', async () => {
  session = await launchWithExtension('e2e', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true });
  const page = await session.context.newPage();
  await page.goto(`${pages.url}/pages/mp4.html`);
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
    document.documentElement.lang = 'ar';
  });
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  await settled(page);
  const got = await expectOnTop(page, 'rtl', true);
  // The start handle is left of the end handle, and so are their times in the readout.
  expect(got.in.x).toBeLessThan(got.out.x);
  const ro = await page.evaluate(() => {
    const root = [...document.querySelectorAll('momentsnip-bar')].pop()!.shadowRoot!;
    const spans = [...root.querySelectorAll<HTMLElement>('.ro bdi')].map((b) => ({ x: b.getBoundingClientRect().x, text: b.textContent }));
    return { spans, tl: getComputedStyle(root.querySelector('.tl')!).direction };
  });
  expect(ro.tl).toBe('ltr');
  expect(ro.spans.length).toBeGreaterThanOrEqual(2);
  expect(ro.spans[0]!.x).toBeLessThan(ro.spans[1]!.x);
});

test('fullscreen at 320 x 200 (400 % zoom, touch): the docked bar keeps every target on top', async () => {
  const page = await openOn(PHONE_ZOOM, '/pages/mp4.html');
  await page.evaluate(() => document.querySelector('video')!.requestFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.localName ?? null)).toBe('video');
  await expectOnTop(page, 'fullscreen', true);
  await page.evaluate(() => document.exitFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expectOnTop(page, 'after fullscreen', true);
});

for (const [name, screen] of [
  ['1280 x 800, mouse', {} as Screen],
  ['320 x 200 at 400 % zoom, touch', PHONE_ZOOM],
] as const) {
  // 200 x 113: the smallest player Momentsnip clips (LIMITS.minVideoWidth/Height; a smaller one gets a stop).
  test(`the smallest player, 200 x 113 (${name}): every target on top`, async () => {
    session = await launchWithExtension('e2e', screen);
    const page = await session.context.newPage();
    await page.goto(`${pages.url}/pages/mp4.html?w=200`);
    await waitForVideo(page);
    await page.locator('video').evaluate((v) => v.scrollIntoView({ block: 'start' }));
    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
    await settled(page);
    await expectOnTop(page, 'small player', !!screen.hasTouch);
  });
}

/** A one-finger drag through CDP touch events (pointerType "touch"), in steps like a real finger. */
async function touchDrag(cdp: CDPSession, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y }] });
  for (let i = 1; i <= 10; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / 10, y: from.y + ((to.y - from.y) * i) / 10 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [p] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function mouseDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
}

for (const [name, screen] of [
  ['1280 x 800, mouse', {} as Screen],
  ['320 x 200 at 400 % zoom, touch', PHONE_ZOOM],
] as const) {
  test(`handles 1 s apart (${name}): each time grabs its own end in a real drag`, async () => {
    const touch = !!screen.hasTouch;
    session = await launchWithExtension('e2e', screen);
    const page = await session.context.newPage();
    await page.goto(`${pages.url}/pages/mp4.html`);
    await waitForVideo(page);
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 60));
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.seeking)).toBe(false);
    await page.locator('video').evaluate((v) => v.scrollIntoView({ block: 'start' }));
    expect(await activate(session, page)).toEqual({ ok: true });
    await waitForBarKind(page, 'ready');
    await settled(page);

    // The shortest clip: the end handle's Home key puts it 1 s after the start.
    await handles(page).nth(1).focus();
    await page.keyboard.press('Home');
    await expect.poll(async () => {
      const r = await selectedRange(page);
      return Math.round((r.end - r.start) * 1000) / 1000;
    }).toBe(1);
    const before = await selectedRange(page);
    // Home updates the accessible values synchronously but the timeline positions both
    // times on its next frame. Sample only after that paint, so we cannot mix two ranges.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const got = await expectOnTop(page, 'close endpoints', touch);
    console.log(`[hit close ${name}] range ${before.start}-${before.end}, times at ${got.in.x.toFixed(1)} and ${got.out.x.toFixed(1)}`);
    // The times stand side by side, never one over the other.
    expect(got.out.x - got.in.x).toBeGreaterThanOrEqual((got.in.w + got.out.w) / 2);

    const cdp = touch ? await session.context.newCDPSession(page) : null;
    const drag = (from: Probe, dx: number) =>
      cdp ? touchDrag(cdp, { x: from.x, y: from.y }, { x: from.x + dx, y: from.y }) : mouseDrag(page, from, { x: from.x + dx, y: from.y });

    // The start time, dragged left, moves the start only.
    await drag(got.in, -40);
    await expect.poll(async () => (await selectedRange(page)).start).toBeLessThan(before.start - 1);
    const afterIn = await selectedRange(page);
    expect(afterIn.end).toBeCloseTo(before.end, 3);

    // The end time, dragged right, moves the end only. The short range made the field zoom in after the
    // drag (an animated view change, bar.ts autoZoomTarget): find the time again once it has stopped moving.
    let out = await onTop(page, 'out', 'the end after the first drag');
    for (let still = 0; still < 3; ) {
      await page.waitForTimeout(100);
      const next = await onTop(page, 'out', 'the end after the first drag');
      still = Math.abs(next.x - out.x) < 0.25 ? still + 1 : 0;
      out = next;
    }
    await drag(out, 40);
    await expect.poll(async () => (await selectedRange(page)).end).toBeGreaterThan(before.end + 0.5);
    const afterOut = await selectedRange(page);
    expect(afterOut.start).toBeCloseTo(afterIn.start, 3);
    console.log(`[hit close ${name}] after the drags: ${afterIn.start}-${afterIn.end}, then ${afterOut.start}-${afterOut.end}`);
  });
}

const blobReady = (page: Page) =>
  expect(page.locator('video')).toHaveAttribute('data-blob-only', 'ready', { timeout: 30_000 }).then(() => waitForVideo(page));

test('a twelve-hour stream opens around hour ten with separately draggable handles and an overview', async () => {
  const page = await openOn({ viewport: { width: 1440, height: 900 } }, '/pages/blob-only.html?long=43200&offset=36000', blobReady, 'notice');
  const initial = await selectedRange(page);
  expect(initial.start).toBeCloseTo(36005, 2);
  expect(initial.end).toBeCloseTo(36035, 2);
  const a = await probe(page, 'in', true);
  const b = await probe(page, 'out', true);
  expect(b.x - a.x).toBeGreaterThan(96);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(a.x + 24, a.y, { steps: 5 });
  await page.mouse.up();
  const dragged = await selectedRange(page);
  expect(dragged.start).toBeGreaterThan(initial.start);
  expect(dragged.start - initial.start).toBeLessThan(6);
  expect(dragged.end).toBeCloseTo(initial.end, 2);
  await page.locator('momentsnip-bar .whole').click();
  await expect(page.locator('momentsnip-bar .whole')).toBeHidden();
  expect(await selectedRange(page)).toEqual(dragged);
});

for (const [name, screen] of [
  ['640 x 480, mouse', { viewport: { width: 640, height: 480 } } as Screen],
  ['320 x 200 at 400 % zoom, touch', PHONE_ZOOM],
] as const) {
  test(`hour timecodes (a 1 h 2 min video, ${name}): every target on top`, async () => {
    const page = await openOn(screen, '/pages/blob-only.html?long=3725', blobReady, 'notice');
    const inText = await page.locator('momentsnip-bar .ro bdi').first().textContent();
    expect(inText, 'the readout shows hours').toMatch(/^\d+:\d\d:\d\d/);
    // The reason why nothing can be copied may push the handles out of a 200 px high view.
    await expectOnTop(page, 'hour timecodes', !!screen.hasTouch, HANDLES);
  });
}

test('nothing to copy at 320 x 200 (400 % zoom, touch): the reason and every target are on top', async () => {
  const page = await openOn(PHONE_ZOOM, '/pages/blob-only.html', blobReady, 'notice');
  await expect(page.locator('momentsnip-bar #pc-msg')).toContainText("can't find a file to copy");
  await expectOnTop(page, 'nothing to copy', true, HANDLES);
  await saveButton(page).tap();
  await waitForBarKind(page, 'notice');
});
