/** A press while the dock's pieces still rise into place lands on what was pressed. */
import { expect, test } from '@playwright/test';
import { startFixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, waitForVideo, type ExtensionSession } from '../helpers/extension';
import { selectedRange } from '../helpers/bar';

let server: Awaited<ReturnType<typeof startFixtureServer>>;
let session: ExtensionSession;
test.beforeAll(async () => {
  server = await startFixtureServer();
  session = await launchWithExtension('e2e');
});
test.afterAll(async () => {
  await session?.close();
  await server?.close();
});

/** Opens the bar with its entrance at a tenth of the speed, and gives the middle of `sel` once it is on show and still on its way. */
async function opening(page: import('@playwright/test').Page, sel: string): Promise<{ x: number; y: number }> {
  await page.goto(server.url + '/pages/mp4.html');
  await waitForVideo(page);
  const at = page.evaluate((sel) => new Promise<{ x: number; y: number }>((done) => {
    const look = (): void => {
      const root = document.querySelector('momentsnip-bar')?.shadowRoot, bar = root?.querySelector('.bar.enter');
      const moving = bar?.getAnimations({ subtree: true }) ?? [];
      for (const a of moving) if (a.playbackRate === 1) a.playbackRate = 0.1;
      const rise = moving.find((a) => (a as CSSAnimation).animationName === 'rise' && ((a.effect as KeyframeEffect).target as Element).matches(sel + ',:has(' + sel + ')'));
      const el = bar?.querySelector(sel), r = el?.getBoundingClientRect();
      const x = r && r.left + r.width / 2, y = r && r.top + r.height / 2;
      if (rise?.playState === 'running' && Number(rise.currentTime) > Number(rise.effect!.getTiming().delay) && el!.contains(root!.elementFromPoint(x!, y!))) done({ x: x!, y: y! });
      else requestAnimationFrame(look);
    };
    look();
  }), sel);
  void activate(session, page);
  return at;
}

test('a button pressed and let go while the bar rises under the pointer', async () => {
  const page = await session.context.newPage();
  const { x, y } = await opening(page, '.close');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  await expect(page.locator('momentsnip-bar')).toHaveCount(0);
  await page.close();
});

test('a drag on the strip starts where it was pressed', async () => {
  const page = await session.context.newPage();
  const { x, y } = await opening(page, '.tl');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 90, y, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await selectedRange(page)).start).toBeCloseTo(60, 0);
  await page.close();
});
