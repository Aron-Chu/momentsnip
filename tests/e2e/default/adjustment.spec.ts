import { expect, test } from '@playwright/test';
import { startFixtureServer } from '../../fixtures/server.mjs';
import { activate, launchWithExtension, waitForBarKind, waitForVideo } from '../helpers/extension';
import { selectedRange } from '../helpers/bar';

test('bar dimensions, fit, private settings persistence, access and Escape', async () => {
  const server = await startFixtureServer();
  const s = await launchWithExtension('e2e');
  try {
    const video = await s.context.newPage();
    await video.setViewportSize({ width: 1280, height: 980 });
    await video.goto(server.url + '/pages/mp4.html');
    await waitForVideo(video);
    await video.locator('video').evaluate((v) => {
      v.style.maxWidth = 'none';
      v.style.width = '648px';
      v.scrollIntoView({ block: 'start' });
    });
    expect(Math.round((await video.locator('video').boundingBox())!.width)).toBe(648);
    await activate(s, video);
    await waitForBarKind(video, 'ready', undefined, true);
    const bar = video.locator('momentsnip-bar .bar').last();
    const size = async () => bar.evaluate((b) => Math.round(b.getBoundingClientRect().width));
    await video.locator('video').evaluate(v => { v.style.width = '1120px'; v.style.marginLeft = '-180px'; });
    await expect.poll(size).toBe(960);
    const player = (await video.locator('video').boundingBox())!;
    const panel = (await bar.boundingBox())!;
    expect(Math.abs(panel.x + panel.width / 2 - player.x - player.width / 2)).toBeLessThan(1);
    await video.locator('video').evaluate(v => { v.style.width = '648px'; v.style.marginLeft = ''; });
    await expect.poll(size).toBe(648);
    const selection = await selectedRange(video);
    const more = bar.locator('.more');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(await size()).toBe(648);
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    const slider = bar.locator('input');
    const box = (await slider.boundingBox())!;
    await video.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await video.mouse.down();
    await video.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 });
    expect(await size()).toBe(648);
    await expect(slider).toHaveValue('960');
    await video.mouse.up();
    expect(await size()).toBe(960);
    await slider.press('Home');
    expect(await size()).toBe(320);
    await slider.press('End');
    expect(await size()).toBe(960);
    await bar.getByRole('button', { name: 'Fit video' }).click();
    expect(await size()).toBe(648);
    expect(await selectedRange(video)).toEqual(selection);
    const url = 'chrome-extension://' + s.extensionId + '/popup/popup.html';
    // The gear turns the bar over; the page with everything is one press further.
    await bar.locator('.settings').click();
    await bar.getByRole('button', { name: 'All settings' }).click();
    await expect.poll(() => s.context.pages().some((p) => p.url() === url)).toBe(true);
    const options = s.context.pages().find((p) => p.url() === url)!;
    const before = await options.locator('#all').getAttribute('aria-checked');
    await options.locator('#width').selectOption('800');
    await options.locator('#detail').check();
    await expect
      .poll(() => s.worker.evaluate(async () => (await chrome.storage.local.get('barView')).barView))
      .toEqual({ width: 800, detail: true });
    await options.reload();
    await expect(options.locator('#detail')).toBeChecked();
    await expect(options.locator('#width')).toHaveValue('800');
    await expect(options.locator('#all')).toHaveAttribute('aria-checked', before!);
    await options.locator('#howTitle').click();
    await expect(options.locator('#howBody')).toBeVisible();
    for (const [w, h] of [
      [1440, 900],
      [390, 844],
      [320, 550],
    ] as const) {
      await options.setViewportSize({ width: w, height: h });
      // Non-overlay scrollbars reduce the available layout width on Windows.
      const layout = await options.evaluate(() => ({
        outer: innerWidth,
        available: document.documentElement.clientWidth,
        content: document.documentElement.scrollWidth,
      }));
      expect(layout.outer).toBe(w);
      expect(layout.content).toBe(layout.available);
      await options.screenshot({ path: test.info().outputPath('options' + w + '.png'), fullPage: true });
    }
    await video.bringToFront();
    // The settings side is still up: Escape turns the bar back first, then closes it.
    await video.keyboard.press('Escape');
    await expect(bar.locator('.back')).toHaveCount(0);
    await expect(more).toBeVisible();
    // Then it folds More, and only then closes.
    await more.focus();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await video.keyboard.press('Escape');
    await expect(bar.locator('.more')).toHaveAttribute('aria-expanded', 'false');
    await video.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);
    expect(Math.round((await video.locator('video').boundingBox())!.width)).toBe(648);
    await activate(s, video);
    await waitForBarKind(video, 'ready');
    await expect(bar.locator('.msgrow')).toBeVisible();
    await expect.poll(size).toBe(800);
    // "Show all controls when the bar opens" shows the tools too, and More still puts them away.
    await expect(bar.locator('input')).toBeVisible();
    await more.click();
    await expect(bar.locator('input')).toBeHidden();
    await more.click();
    await expect(bar.locator('input')).toBeVisible();
    await video.setViewportSize({ width: 390, height: 844 });
    await expect.poll(size).toBe(374);
    // On a phone's width too, the first Escape puts the tools away and the next one closes.
    await video.keyboard.press('Escape');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(bar.locator('.save')).toBeVisible();
    await video.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);
  } finally {
    await s.close();
    await server.close();
  }
});

test('the first visible bar already has two correctly ordered handles on an RTL page', async () => {
  const server = await startFixtureServer();
  const session = await launchWithExtension('e2e', {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
  });
  try {
    const p = await session.context.newPage();
    await p.goto(server.url + '/pages/mp4.html');
    await waitForVideo(p);
    await p.evaluate(() => {
      document.documentElement.dir = 'rtl';
      // Record at the first measurable layout. Polling after activation could
      // miss the single frame where the two handles were stacked on the left.
      const record = () => {
        const root = document.querySelector('momentsnip-bar')?.shadowRoot;
        const handles = root?.querySelectorAll<HTMLElement>('.h');
        if (!handles || handles.length !== 2 || !handles[0]!.offsetWidth) return;
        document.body.dataset.positions = JSON.stringify(Array.from(handles, (h) => h.getBoundingClientRect().x));
        observation.disconnect();
      };
      const observation = new MutationObserver(record);
      observation.observe(document.documentElement, { childList: true, subtree: true });
    });
    expect(await activate(session, p)).toEqual({ ok: true });
    await waitForBarKind(p, 'ready');
    const positions = await p.locator('body').getAttribute('data-positions');
    expect(positions).not.toBeNull();
    const [start, end] = JSON.parse(positions!) as [number, number];
    expect(end - start).toBeGreaterThan(44);
  } finally {
    await session.close();
    await server.close();
  }
});
