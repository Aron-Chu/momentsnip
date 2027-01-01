// The list under the toolbar button, the settings on the back of the bar, the piece that tears off, the wheel.
import { mkdirSync, readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server.mjs';
import { message, modeChip } from '../helpers/bar';
import { activate, bar, closeButton, handles, launchWithExtension, saveButton, waitForBarKind, waitForVideo, type ExtensionSession } from '../helpers/extension';

/** The line that says the edges are free again: the copy goes on by itself. */
const FREE = JSON.parse(readFileSync(new URL('../../../static/_locales/en/messages.json', import.meta.url), 'utf8')).savingNext.message as string;

/** Set SHOT_OUT to a folder to keep pictures of each state. */
const OUT = process.env.SHOT_OUT;
if (OUT) mkdirSync(OUT, { recursive: true });
const shot = async (page: Page, name: string): Promise<void> => {
  if (OUT) await page.screenshot({ path: `${OUT}/${name}.png` });
};

let server: FixtureServer;
let session: ExtensionSession;
test.beforeAll(async () => { server = await startFixtureServer(); });
test.afterAll(async () => { await server?.close(); });
test.beforeEach(async () => { session = await launchWithExtension('e2e', { pictures: true }); });
test.afterEach(async () => { await session?.close(); });

async function open(query = '', size?: { width: number; height: number }): Promise<{ page: Page; errors: string[]; hold(): void; release(): void }> {
  const page = await session.context.newPage();
  if (size) await page.setViewportSize(size);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  let gate = Promise.resolve(), release = (): void => undefined;
  await page.route('**/media/**', async (route) => {
    if (route.request().resourceType() === 'fetch') await gate;
    await route.continue().catch(() => undefined);
  });
  await page.goto(`${server.url}/pages/mp4.html${query}`);
  await waitForVideo(page);
  expect(await activate(session, page)).toEqual({ ok: true });
  await waitForBarKind(page, 'ready');
  // Finding the file reads a little of it first; a save is set aside only once it copies.
  await expect(modeChip(page)).toContainText('Fast copy');
  await server.idle();
  await page.waitForTimeout(300);
  return {
    page, errors,
    hold: () => { gate = new Promise((r) => (release = r)); },
    release: () => release(),
  };
}

const popupOf = (page: Page): Promise<{ id: number; popup: string; badge: string }> =>
  session.worker.evaluate(async (url) => {
    const id = (await chrome.tabs.query({})).find((t) => t.url === url)!.id!;
    return { id, popup: await chrome.action.getPopup({ tabId: id }), badge: await chrome.action.getBadgeText({ tabId: id }) };
  }, page.url());

test('two saves line up under the toolbar button, one can be cancelled there, and leaving the page asks first', async () => {
  const { page, errors, hold, release } = await open();
  hold();
  await saveButton(page).click();
  await waitForBarKind(page, 'saving');
  await expect(message(page)).toHaveText(FREE);
  // Choosing another section sets the first save aside.
  await handles(page).nth(1).focus();
  await page.keyboard.press('ArrowLeft');
  await waitForBarKind(page, 'ready');
  await saveButton(page).click();
  await expect.poll(async () => (await popupOf(page)).badge).toBe('2');
  const { id, popup } = await popupOf(page);
  expect(popup).toContain('popup/queue.html');

  const list = await session.context.newPage();
  await list.setViewportSize({ width: 380, height: 420 });
  list.on('pageerror', (e) => errors.push(e.message));
  await list.goto(`chrome-extension://${session.extensionId}/popup/queue.html#${id}`);
  await expect(list.locator('#head')).toHaveText('Saving 1 of 2');
  await expect(list.locator('#rows li')).toHaveCount(2);
  await expect(list.locator('#rows li').nth(1)).toHaveAttribute('data-state', 'waiting');
  await shot(list, 'queue-two');

  await page.bringToFront();
  await page.mouse.click(5, 5);
  const asked = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();

  await list.bringToFront();
  await list.locator('#rows li').nth(1).getByRole('button', { name: /^Cancel/ }).click();
  await expect(list.locator('#rows li')).toHaveCount(1);
  const download = page.waitForEvent('download');
  release();
  await download;
  await expect(list.locator('#rows li')).toHaveAttribute('data-state', 'saved');
  await shot(list, 'queue-done');
  await expect.poll(async () => (await popupOf(page)).badge).toBe('');
  expect((await popupOf(page)).popup).toBe('');
  expect(errors).toEqual([]);
});

test('a save set aside goes on after the bar is closed', async () => {
  const { page, hold, release } = await open();
  hold();
  await saveButton(page).click();
  await waitForBarKind(page, 'saving');
  await expect(message(page)).toHaveText(FREE);
  await handles(page).nth(1).focus();
  await page.keyboard.press('ArrowLeft');
  await waitForBarKind(page, 'ready');
  await closeButton(page).click();
  await expect(bar(page)).toHaveCount(0);
  const download = page.waitForEvent('download');
  release();
  await download;
});

for (const how of ['Close', 'Esc'] as const) {
  test(`${how} while a clip copies puts the bar away and the clip still lands`, async () => {
    const { page, errors, hold, release } = await open();
    hold();
    await saveButton(page).click();
    await expect(message(page)).toHaveText(FREE);
    if (how === 'Close') await closeButton(page).click();
    else await page.keyboard.press('Escape');
    await expect(bar(page)).toHaveCount(0);
    await expect.poll(async () => (await popupOf(page)).badge).toBe('1');
    const download = page.waitForEvent('download');
    release();
    await download;
    await expect.poll(async () => (await popupOf(page)).badge).toBe('');
    expect(errors).toEqual([]);
  });
}

for (const [name, size] of [['1440', { width: 1440, height: 900 }], ['390', { width: 390, height: 800 }]] as const) {
  test(`the gear turns the bar over and Done brings it back, ${name} px`, async () => {
    const { page, errors } = await open('', size);
    await shot(page, `bar-${name}`);
    const gear = page.locator('momentsnip-bar button.settings');
    // On a narrow bar the gear is under More.
    if (size.width < 400) await page.locator('momentsnip-bar button.more').click();
    await gear.focus();
    await page.keyboard.press('Enter');
    const back = page.locator('momentsnip-bar .back');
    await expect(back).toBeVisible();
    await expect(saveButton(page)).toBeHidden();
    await expect(back.locator('input:focus')).toHaveCount(1);
    const box = (await back.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    await page.waitForTimeout(350);
    await shot(page, `settings-${name}`);
    const motion = back.getByRole('switch').first();
    const was = await motion.isChecked();
    await page.keyboard.press('Space');
    await expect(motion).toBeChecked({ checked: !was });
    await expect.poll(() => session.worker.evaluate(async () => JSON.stringify((await chrome.storage.local.get('barView')).barView))).toContain('"quiet"');
    await back.getByRole('button', { name: 'Done' }).click();
    await expect(back).toHaveCount(0);
    await expect(saveButton(page)).toBeVisible();
    await expect(page.locator('momentsnip-bar button.settings:focus')).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test(`the saved piece tears off and stays beside the line, ${name} px`, async () => {
    const { page, errors } = await open('', size);
    const download = page.waitForEvent('download');
    await saveButton(page).click();
    await download;
    await waitForBarKind(page, 'saved');
    const toast = page.locator('momentsnip-bar .toast');
    await expect(toast).toHaveClass(/torn/);
    await shot(page, `tear-${name}`);
    // It leaves from where it was cut, at its own shape: one scale both ways, never stretched.
    const flight = await toast.locator('.piece').evaluate((el) => {
      const a = el.getAnimations()[0]!;
      a.pause();
      a.currentTime = 0;
      const r = el.getBoundingClientRect(), strip = el.closest('.bar')!.querySelector('.tl')!.getBoundingClientRect();
      const start = { shape: r.width / r.height, height: r.height, top: r.top - strip.top, left: r.left - strip.left, right: r.right - strip.right };
      a.play();
      return { ...start, rest: el.clientWidth / el.clientHeight };
    });
    expect(flight.shape).toBeCloseTo(flight.rest, 1);
    expect(flight.height).toBeCloseTo(44, 0);
    expect(Math.abs(flight.top - 4)).toBeLessThanOrEqual(1);
    expect(flight.left).toBeGreaterThanOrEqual(-1);
    expect(flight.right).toBeLessThanOrEqual(1);
    await page.waitForTimeout(900);
    const piece = (await toast.locator('.piece').boundingBox())!, line = (await toast.boundingBox())!;
    expect(piece.x).toBeGreaterThanOrEqual(line.x - 1);
    expect(piece.y).toBeGreaterThanOrEqual(line.y - 1);
    expect(piece.y + piece.height).toBeLessThanOrEqual(line.y + line.height + 1);
    await shot(page, `saved-${name}`);
    expect(errors).toEqual([]);
  });
}

test('with reduced motion the piece is simply there, and the bar turns without moving', async () => {
  const page = await session.context.newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${server.url}/pages/mp4.html`);
  await waitForVideo(page);
  await activate(session, page);
  await waitForBarKind(page, 'ready');
  await expect(bar(page)).not.toHaveClass(/enter/);
  await page.locator('momentsnip-bar button.settings').click();
  // The gear reads the stored settings first, so the back comes a moment after the press. Motion is looked for the instant it is there.
  expect(await bar(page).evaluate(async (el) => {
    while (!el.querySelector('.back')) await new Promise(requestAnimationFrame);
    return el.getAnimations().length;
  })).toBe(0);
  await page.locator('momentsnip-bar .back').getByRole('button', { name: 'Done' }).click();
  const download = page.waitForEvent('download');
  await saveButton(page).click();
  await download;
  await waitForBarKind(page, 'saved');
  await expect(page.locator('momentsnip-bar .toast .piece')).toBeVisible();
  await expect(page.locator('momentsnip-bar .toast')).not.toHaveClass(/torn/);
});

test('a plain wheel over the bar scrolls the page', async () => {
  const { page } = await open('', { width: 1280, height: 500 });
  await page.evaluate(() => { document.body.style.minHeight = '3000px'; });
  const box = (await page.locator('momentsnip-bar .tl canvas').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 120);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(50);
});
