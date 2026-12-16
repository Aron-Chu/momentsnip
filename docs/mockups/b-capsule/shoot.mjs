// Drives the Capsule mockup and saves screenshots to ./shots. Run from clipper-extension: node docs/mockups/b-capsule/shoot.mjs
import { chromium } from '@playwright/test';
import path from 'node:path';
import { startServer } from './server.mjs';

const OUT = path.resolve(import.meta.dirname, 'shots');
const server = await startServer(0);
const URL = `http://127.0.0.1:${server.address().port}/docs/mockups/b-capsule/index.html`;
let browser;
try { browser = await chromium.launch({ channel: 'chromium', headless: true }); } catch { browser = await chromium.launch({ headless: true }); }
const errors = [];
const log = (...a) => console.log(...a);

async function page(width = 1280, height = 900, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, ...opts });
  const p = await ctx.newPage();
  p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  p.on('pageerror', (e) => errors.push(String(e)));
  await p.goto(URL);
  await p.waitForFunction(() => { const v = document.getElementById('v'); return v.readyState >= 2 && Math.abs(v.currentTime - 45) < .5 && !v.seeking; });
  await p.waitForFunction(() => window.__momentsnip.debug()?.pill);
  await p.waitForTimeout(300);
  return p;
}
const dbg = (p) => p.evaluate(() => window.__momentsnip.debug());
const shot = (p, n) => p.screenshot({ path: path.join(OUT, n) });
const S = (p, s) => p.click(`[data-s="${s}"]`);
const H = (p, h) => p.click(`[data-h="${h}"]`);

// 1-8 on a desktop viewport
let p = await page();
await p.mouse.move(640, 300); await p.waitForTimeout(250);
await shot(p, '01-picker.png');
let d = await dbg(p);
await p.mouse.click(d.pill.x + d.pill.width / 2, d.pill.y + d.pill.height / 2);
await p.mouse.move(640, 40); await p.waitForTimeout(600);
await shot(p, '02-bar-open.png');
d = await dbg(p); log('open', d.a, d.b, d.focus, d.ta.text);
const tl = d.tl, X = (t) => tl.x + 12 + (tl.width - 24) * t / 120, Y = tl.y + tl.height * 0.62;
await p.mouse.move(X(70), Y); await p.waitForTimeout(250);
await p.mouse.down();
for (let i = 1; i <= 12; i++) { await p.mouse.move(X(70 + i * 2), Y); await p.waitForTimeout(16); }
await p.waitForTimeout(200);
await shot(p, '03-dragging.png');
await p.mouse.up(); await p.waitForTimeout(450);
d = await dbg(p); log('selected', d.a, d.b, d.live);
await p.mouse.move(X(40), Y); await p.waitForTimeout(400);
await shot(p, '04-selected.png');
await p.mouse.click(d.save.x + d.save.width / 2, d.save.y + d.save.height / 2);
await p.waitForTimeout(650);
await shot(p, '05-saving.png');
await p.waitForFunction(() => window.__momentsnip.debug().st === 'ready' && window.__momentsnip.debug().note?.startsWith('Saved'), null, { timeout: 8000 });
await p.mouse.move(640, 40); await p.waitForTimeout(500);
await shot(p, '06-saved.png');
log('saved', (await dbg(p)).note);
await S(p, 'drm'); await p.waitForTimeout(500);
await shot(p, '07-drm.png');
await S(p, 'rec'); await p.waitForTimeout(2600);
await shot(p, '08-recording.png');
log('rec', (await dbg(p)).note);
for (const s of ['host', 'src', 'short', 'long', 'net']) { await S(p, s); await p.waitForTimeout(450); await p.mouse.move(640, 40); await p.waitForTimeout(250); await shot(p, `x-${s}.png`); log(s, (await dbg(p)).note); }

// 9-10 page backdrops
await p.evaluate(() => window.__momentsnip.close()); await H(p, 'light'); await H(p, 'invoke'); await p.mouse.move(640, 40); await p.waitForTimeout(500);
await shot(p, '09-light-page.png');
await H(p, 'busy'); await H(p, 'dark'); await p.waitForTimeout(400);
d = await dbg(p); await p.mouse.move(d.tl.x + d.tl.width * .3, d.tl.y + 20); await p.waitForTimeout(450);
await shot(p, '10-busy-page.png');
await p.context().close();

// 11 narrow
p = await page(480, 820);
await p.keyboard.press('Alt+Shift+C'); await p.waitForTimeout(500);
d = await dbg(p); log('narrow', JSON.stringify({ cap: d.cap, tl: d.tl.width }));
await p.mouse.move(d.tl.x + d.tl.width * .6, d.tl.y + 20); await p.waitForTimeout(450);
await shot(p, '11-narrow-480.png');
await p.context().close();

// 12 keyboard only
p = await page();
await p.click('h1'); await p.keyboard.press('Alt+Shift+C'); await p.waitForTimeout(450);
await p.keyboard.press('Tab'); // to "Clip end"
await p.keyboard.press('Shift+ArrowRight'); await p.keyboard.press('Shift+ArrowRight'); await p.keyboard.press('ArrowRight');
await p.keyboard.press('Shift+Tab'); await p.keyboard.press('PageDown');
await p.waitForTimeout(700);
d = await dbg(p); log('kbd', d.focus, d.ta.now, d.ta.text, d.ta.min, d.ta.max, '|', d.tb.now, d.tb.text, '|', d.live);
await shot(p, '12-keyboard-focus.png');
await p.keyboard.press('Escape'); await p.waitForTimeout(200);
log('after esc', await p.evaluate(() => ({ dbg: window.__momentsnip.debug(), t: document.getElementById('v').currentTime, paused: document.getElementById('v').paused, hosts: document.documentElement.children.length })));
await p.context().close();

// 2x crops for review
p = await page(1280, 900, { deviceScaleFactor: 2 });
await p.keyboard.press('Alt+Shift+C'); await p.waitForTimeout(500);
d = await dbg(p); const c = { x: d.cap.x - 20, y: d.cap.y - 60, width: d.cap.width + 40, height: d.cap.height + 90 };
await p.screenshot({ path: path.join(OUT, 'x-zoom-rest.png'), clip: c });
await p.mouse.move(d.tl.x + d.tl.width * .25, d.tl.y + 25); await p.waitForTimeout(400);
d = await dbg(p); await p.screenshot({ path: path.join(OUT, 'x-zoom-hover.png'), clip: { x: d.cap.x - 20, y: d.cap.y - 60, width: d.cap.width + 40, height: d.cap.height + 90 } });
await p.context().close();

// reduced motion + transparency smoke
p = await page(1280, 900, { reducedMotion: 'reduce' });
await p.keyboard.press('Alt+Shift+C'); await p.waitForTimeout(100);
await shot(p, 'x-reduced-motion.png');
await p.context().close();

await browser.close(); server.close();
log('console errors:', errors.length ? errors : 'none');
