// Drives the Wave bar mockup and writes shots/*.png. Run from clipper-extension: node docs/mockups/a-wave/shoot.mjs
import { chromium } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import { startServer } from './server.mjs';

const OUT = path.resolve(import.meta.dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const server = await startServer(0);
const URL_ = `http://127.0.0.1:${server.address().port}/docs/mockups/a-wave/index.html`;
let browser;
try { browser = await chromium.launch({ channel: 'chromium', headless: true }); }
catch { browser = await chromium.launch({ headless: true }); }
const errors = [];
const only = process.argv[2];

async function page(w = 1280, h = 860, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, ...opts });
  const p = await ctx.newPage();
  p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await p.goto(URL_);
  await p.waitForFunction(() => { const v = document.querySelector('video'); return v.readyState >= 2 && Math.abs(v.currentTime - 45) < 0.5; });
  await p.waitForTimeout(300);
  return p;
}
const rect = (p, s) => p.evaluate((s) => Momentsnip.__rect(s), s);
const shot = (p, n) => p.screenshot({ path: path.join(OUT, n) });
const force = (p, f) => p.evaluate((f) => Momentsnip.force(f), f);
const want = (n) => !only || n.startsWith(only);

const p = await page();
if (want('01')) await shot(p, '01-picker.png');
const pill = await rect(p, '.pill');
await p.mouse.click(pill.x + pill.width / 2, pill.y + pill.height / 2);
await p.waitForTimeout(450);
await p.mouse.move(10, 10);
await shot(p, '02-bar-open.png');
// draw a new range from ~20 s to ~70 s
const tl = await rect(p, '.tl');
const X = (t) => tl.x + 12 + (t / 120) * (tl.width - 24);
const y = tl.y + 20;
await p.mouse.move(X(20), y);
await p.mouse.down();
for (let i = 1; i <= 12; i++) { await p.mouse.move(X(20 + (50 * i) / 12), y); await p.waitForTimeout(16); }
await p.waitForTimeout(250);
await shot(p, '03-dragging.png');
await p.mouse.up();
await p.mouse.move(X(100), tl.y - 120);
await p.waitForTimeout(400);
await shot(p, '04-selected.png');
// drag the end handle to check handle drags + read state back
const hb = await rect(p, '.hb');
await p.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
await p.mouse.down();
await p.mouse.move(hb.x + hb.width / 2 - 60, hb.y + 10, { steps: 6 });
await p.mouse.up();
await p.waitForTimeout(300);
const state = await p.evaluate(() => [document.querySelector('video').currentTime]);
console.log('after handle drag, video time =', state[0].toFixed(2));
const save = await rect(p, '.save');
await p.mouse.click(save.x + save.width / 2, save.y + save.height / 2);
await p.waitForTimeout(900);
await shot(p, '05-saving.png');
await p.waitForTimeout(2600);
await shot(p, '06-saved.png');
await force(p, 'drm'); await p.waitForTimeout(250); await shot(p, '07-drm.png');
await force(p, 'recording'); await p.waitForTimeout(1600); await shot(p, '08-recording.png');
await force(p, 'reset');

for (const [n, cls] of [['09-light-page.png', 'light'], ['10-busy-page.png', 'busy']]) {
  const q = await page();
  await q.evaluate((c) => document.body.classList.add(c), cls);
  await force(q, 'invoke'); await q.waitForTimeout(450);
  await shot(q, n);
}
{
  const q = await page(480, 900);
  await force(q, 'invoke'); await q.waitForTimeout(450);
  await shot(q, '11-narrow-480.png');
}
{
  const q = await page();
  await q.keyboard.press('Alt+Shift+C'); await q.waitForTimeout(450);
  console.log('focused after open:', await q.evaluate(() => Momentsnip.__active()));
  await q.keyboard.press('Shift+ArrowLeft'); await q.keyboard.press('Shift+ArrowLeft');
  await q.keyboard.press('Tab');
  await q.keyboard.press('PageDown');
  await q.waitForTimeout(700);
  console.log('focused after Tab:', await q.evaluate(() => Momentsnip.__active()));
  await shot(q, '12-keyboard-focus.png');
  await q.keyboard.press('Escape'); await q.waitForTimeout(200);
  console.log('host removed after Esc:', await q.evaluate(() => !document.querySelector('momentsnip-ui')), 'time', await q.evaluate(() => document.querySelector('video').currentTime));
}
{ // reduced motion + reduced transparency smoke
  const q = await page(1280, 860, { reducedMotion: 'reduce' });
  await force(q, 'invoke'); await q.waitForTimeout(80);
  await shot(q, 'x-reduced-motion.png');
}
{ // extra state shots (not in the required list)
  const q = await page();
  await force(q, 'invoke'); await q.waitForTimeout(400);
  for (const f of ['source', 'short', 'long', 'blocked', 'hls', 'neterr']) {
    await force(q, f); await q.waitForTimeout(f === 'neterr' ? 1500 : 300);
    await q.screenshot({ path: path.join(OUT, 'x-' + f + '.png'), clip: { x: 0, y: 380, width: 980, height: 240 } });
    if (f === 'hls') await force(q, 'hls');
  }
}
await browser.close();
server.close();
console.log(errors.length ? 'CONSOLE:\n' + errors.join('\n') : 'console: clean');
