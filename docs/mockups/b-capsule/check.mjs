// Extra behaviour checks: handle drag, Esc cancels drag, I/O keys, Space plays the selection once, Esc closes and restores.
import { chromium } from '@playwright/test';
import { startServer } from './server.mjs';
const server = await startServer(0);
let browser; try { browser = await chromium.launch({ channel: 'chromium', headless: true }); } catch { browser = await chromium.launch({ headless: true }); }
const p = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errs = []; p.on('pageerror', (e) => errs.push(String(e))); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
await p.goto(`http://127.0.0.1:${server.address().port}/docs/mockups/b-capsule/index.html`);
await p.waitForFunction(() => window.__momentsnip.debug()?.pill && Math.abs(document.getElementById('v').currentTime - 45) < .5);
const D = () => p.evaluate(() => window.__momentsnip.debug());
await p.keyboard.press('Alt+Shift+C'); await p.waitForTimeout(400);
let d = await D(); const r = d.tb.r, cx = r.x + r.width / 2, cy = r.y + r.height / 2;
await p.mouse.move(cx, cy); await p.mouse.down(); await p.mouse.move(cx + 60, cy, { steps: 6 });
const mid = await D(); await p.keyboard.press('Escape'); await p.mouse.up(); await p.waitForTimeout(300);
d = await D(); console.log('handle drag mid b', mid.b, '-> after Esc b', d.b, 'still open', !!d);
await p.mouse.move(cx, cy); await p.mouse.down(); await p.mouse.move(cx + 60, cy, { steps: 6 }); await p.mouse.up(); await p.waitForTimeout(300);
d = await D(); console.log('handle drag committed b', d.b, 'video t', await p.evaluate(() => document.getElementById('v').currentTime));
await p.evaluate(() => { document.getElementById('v').currentTime = 50; }); await p.waitForTimeout(200);
await p.keyboard.press('i'); d = await D(); console.log('I ->', d.a, d.b);
await p.evaluate(() => { document.getElementById('v').currentTime = 53; }); await p.waitForTimeout(200);
await p.keyboard.press('o'); d = await D(); console.log('O ->', d.a, d.b, d.focus);
await p.keyboard.press(' '); await p.waitForTimeout(3800);
console.log('Space played selection, now paused at', await p.evaluate(() => [document.getElementById('v').currentTime.toFixed(2), document.getElementById('v').paused]));
await p.keyboard.press('Escape'); await p.waitForTimeout(200);
console.log('closed', await D(), await p.evaluate(() => [document.getElementById('v').currentTime, document.getElementById('v').paused]));
console.log('errors', errs);
await browser.close(); server.close();
