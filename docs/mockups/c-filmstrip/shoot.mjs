// Drives the mockup and writes shots/*.png. Run from clipper-extension: node docs/mockups/c-filmstrip/shoot.mjs
// The static server runs inside this process on a free port and closes with it.
import { chromium } from '@playwright/test';
import path from 'node:path';
import { startServer } from './server.mjs';

const server = await startServer(0);
const BASE = `http://127.0.0.1:${server.address().port}/docs/mockups/c-filmstrip/index.html?test`;
const SHOTS = path.resolve(import.meta.dirname, 'shots');
const errors = [];
let browser;
try { browser = await chromium.launch({ channel: 'chromium', headless: true }); } catch { browser = await chromium.launch({ headless: true }); }

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function setup(viewport, extra = {}) {
  const page = await browser.newPage({ viewport, ...extra });
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(BASE);
  await page.waitForFunction(() => [...document.querySelectorAll('video')].every((v) => v.readyState >= 2));
  return page;
}
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name) });
const rect = (page, sel, i = 0) => page.evaluate(([s, i]) => { const r = window.__pc.root().querySelectorAll(s)[i].getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, [sel, i]);
const st = (page) => page.evaluate(() => { const s = window.__pc.st(); return s && { a: s.a, b: s.b, dur: s.dur, W: s.W, thumbs: s.thumbs.filter((t) => t != null).length, n: s.n }; });
async function tx(page, t) { const c = await rect(page, 'canvas'); const s = await st(page); return { x: c.x + 7 + (t / s.dur) * (c.w - 14), y: c.y + 18 + 21 }; }
async function sweep(page, from, to, steps, ms = 40) { for (let i = 1; i <= steps; i++) { const p = await tx(page, from + ((to - from) * i) / steps); await page.mouse.move(p.x, p.y); await wait(ms); } }

const page = await setup({ width: 1280, height: 800 });
await page.evaluate(() => { document.getElementById('main-video').currentTime = 48; });
await wait(400);
await page.keyboard.press('Alt+Shift+C');
await wait(400);
await shot(page, '01-picker.png');

const pill = await rect(page, '.pill', 0);
await page.mouse.click(pill.x + pill.w / 2, pill.y + pill.h / 2);
await wait(120);
await shot(page, 'x-bar-entering.png');
await wait(500);
await shot(page, '02-bar-open.png');

// draw a new range from 0:20 towards 1:12 and back to 1:04, slowly, so the preview seeks leave frames behind
let p = await tx(page, 20);
await page.mouse.move(p.x, p.y); await page.mouse.down();
await sweep(page, 20, 72, 26, 60);
await sweep(page, 72, 64, 6, 60);
await wait(200);
await shot(page, '03-dragging.png');
await page.mouse.up();
await wait(400);
// explore with the end handle: out to 1:56 and back, tracing more frames
const s1 = await st(page);
p = await tx(page, s1.b); await page.mouse.move(p.x, p.y); await page.mouse.down();
await sweep(page, s1.b, 116, 26, 60); await sweep(page, 116, 66, 26, 50);
await page.mouse.up(); await wait(300);
await page.mouse.move(10, 10); await wait(300);
await shot(page, '04-selected.png');
console.log('after explore', await st(page));

const sv = await rect(page, '.sv');
await page.mouse.click(sv.x + sv.w / 2, sv.y + sv.h / 2);
await wait(800);
await shot(page, '05-saving.png');
await wait(1600);
await shot(page, '06-saved.png');

await page.evaluate(() => Momentsnip.sim('drm')); await wait(300);
await shot(page, '07-drm.png');
await page.evaluate(() => Momentsnip.sim('recording')); await wait(2300);
await shot(page, '08-recording.png');
await page.keyboard.press('Escape'); await wait(200); // cancels the recording
await page.evaluate(() => { document.body.dataset.host = 'light'; Momentsnip.sim('none'); }); await wait(300);
await shot(page, '09-light-page.png');
{ const r = await rect(page, '.tl'); await page.screenshot({ path: path.join(SHOTS, 'x-timeline-zoom.png'), clip: { x: r.x - 4, y: r.y - 4, width: r.w / 2, height: r.h + 8 } }); }
await page.evaluate(() => { document.body.dataset.host = 'busy'; }); await wait(200);
await shot(page, '10-busy-page.png');

// the other forced states, for review only
await page.evaluate(() => { document.body.dataset.host = 'dark'; });
for (const k of ['blocked', 'source', 'short', 'long', 'neterr']) {
  await page.evaluate((k) => Momentsnip.sim(k), k); await wait(k === 'neterr' ? 1200 : 300);
  await shot(page, `x-${k}.png`);
}
await page.evaluate(() => Momentsnip.sim('none'));
await page.evaluate(() => Momentsnip.close()); await wait(300);
console.log('after close: host nodes =', await page.evaluate(() => document.querySelectorAll('momentsnip-ui').length), 'time', await page.evaluate(() => document.getElementById('main-video').currentTime));

// keyboard only: open, pick, nudge both handles
await page.keyboard.press('Alt+Shift+C'); await wait(300);
await page.keyboard.press('Enter'); await wait(500); // the first pill has focus
await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('Shift+ArrowLeft');
await page.keyboard.press('Tab'); await page.keyboard.press('PageDown');
await wait(400);
console.log('aria', await page.evaluate(() => [...window.__pc.root().querySelectorAll('[role=slider]')].map((e) => ['aria-label', 'aria-valuenow', 'aria-valuemin', 'aria-valuemax', 'aria-valuetext'].map((a) => e.getAttribute(a)).join(' | '))));
await shot(page, '12-keyboard-focus.png');
await page.close();

const narrow = await setup({ width: 480, height: 860 });
await narrow.evaluate(() => { document.getElementById('main-video').currentTime = 30; });
await wait(300);
await narrow.keyboard.press('Alt+Shift+C'); await wait(300);
if (await narrow.evaluate(() => !window.__pc.st())) { const pl = await rect(narrow, '.pill', 0); await narrow.mouse.click(pl.x + pl.w / 2, pl.y + pl.h / 2); }
await wait(500);
await shot(narrow, '11-narrow-480.png');
{ const r = await rect(narrow, '.tl'); await narrow.screenshot({ path: path.join(SHOTS, 'x-narrow-zoom.png'), clip: { x: r.x - 4, y: r.y - 4, width: 200, height: r.h + 8 } }); }
await narrow.close();

const rm = await setup({ width: 1280, height: 800 }, { reducedMotion: 'reduce' });
await rm.evaluate(() => Momentsnip.sim('none')); await wait(60);
await rm.screenshot({ path: path.join(SHOTS, 'x-reduced-motion-60ms.png') });
await rm.close();

await browser.close();
server.close();
console.log(errors.length ? 'CONSOLE:\n' + errors.join('\n') : 'console clean');
