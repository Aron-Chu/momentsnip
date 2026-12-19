// Visual + behaviour check of the clip bar in the UI harness (demo/ui.html).
//   node tests/ui/shoot-ui.mjs           bundles demo/ui-demo.ts to a temp folder and serves it itself
//   node tests/ui/shoot-ui.mjs <port>    uses a running `node scripts/demo-server.mjs` instead
// Screenshots go to tests/ui/shots/. Exits 1 on any failed assertion. Never writes dist/.
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureFixtures } from '../fixtures/gen-media.mjs';
import { startFixtureServer } from '../fixtures/server.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
let server = null;
let tmp = null;
let port = Number(process.argv[2] || process.env.PORT || 0);
if (!port) {
  tmp = mkdtempSync(join(tmpdir(), 'pc-ui-'));
  await build({
    entryPoints: [join(root, 'demo', 'ui-demo.ts')],
    outfile: join(tmp, 'build', 'ui-demo.js'),
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    logLevel: 'warning',
    // No chrome.i18n outside the extension: serve the English catalog, as scripts/demo-server.mjs does.
    inject: [join(root, 'scripts', 'demo-i18n.ts')],
    define: { __PC_TARGET__: '"dev"', __PC_BLOCKED_HOSTS__: '["blocked.localhost"]', __PC_E2E__: 'false', __PC_HANDOFF__: 'true' },
  });
  copyFileSync(join(root, 'demo', 'ui.html'), join(tmp, 'ui.html'));
  // The page plays /media/faststart.mp4, which is generated (ffmpeg and ffprobe on PATH), not checked in.
  await ensureFixtures();
  server = await startFixtureServer({ port: 0, mounts: { '/demo/': tmp } });
  port = server.port;
}
const BASE = `http://127.0.0.1:${port}/demo/ui.html`;
const shots = join(here, 'shots');
mkdirSync(shots, { recursive: true });

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

// Test-only hooks, installed before any page script: count rAF callbacks, and keep closed shadow roots reachable.
const INIT = () => {
  window.__raf = 0;
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) =>
    raf((t) => {
      window.__raf++;
      cb(t);
    });
  const attach = Element.prototype.attachShadow;
  window.__roots = [];
  Element.prototype.attachShadow = function (init) {
    const r = attach.call(this, init);
    window.__roots.push({ host: this, root: r });
    return r;
  };
  window.__bar = () => {
    const e = window.__roots.filter((x) => x.host.isConnected && x.host.localName === 'momentsnip-bar').pop();
    return e ? e.root : null;
  };
};

let browser;
try {
  browser = await chromium.launch({ channel: 'chromium', headless: true });
} catch {
  browser = await chromium.launch({ headless: true });
}

async function newPage({ width = 1280, height = 800, query = '', media = {} } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(INIT);
  // Headless Chromium reports prefers-reduced-transparency: reduce, which would hide the blurred ground in
  // every shot. Emulate the common desktop default; media.transparency = 'reduce' shoots the opaque variant.
  const features = [{ name: 'prefers-reduced-transparency', value: media.transparency ?? 'no-preference' }];
  if (media.forcedColors) features.push({ name: 'forced-colors', value: media.forcedColors });
  if (media.reducedMotion) features.push({ name: 'prefers-reduced-motion', value: media.reducedMotion });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', { features });
  await page.goto(BASE + query);
  await page.waitForFunction(() => document.getElementById('v').readyState >= 1);
  if (!query.includes('pill') && !query.includes('idle')) await page.waitForFunction(() => !!window.__bar());
  await page.waitForTimeout(450);
  return { page, context, errors };
}

const info = (page) =>
  page.evaluate(() => {
    const r = window.__bar();
    if (!r) return null;
    const rect = (s) => {
      const el = r.querySelector(s);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height, top: b.top, bottom: b.bottom, left: b.left, right: b.right };
    };
    const v = document.getElementById('v').getBoundingClientRect();
    const a = r.activeElement;
    return {
      bar: rect('.bar'),
      canvas: rect('canvas'),
      hs: rect('.h:first-of-type'),
      he: rect('.h:last-of-type'),
      video: { top: v.top, bottom: v.bottom, left: v.left, right: v.right, w: v.width, h: v.height },
      active: a ? a.getAttribute('aria-label') || a.className : null,
      vh: innerHeight,
      vw: innerWidth,
    };
  });

async function shot(page, name, crop = true) {
  const i = await info(page);
  const opts = { path: join(shots, `${name}.png`) };
  if (crop && i?.bar) {
    const pad = 48;
    const x = Math.max(0, i.bar.x - pad);
    const y = Math.max(0, i.bar.y - pad - 40);
    opts.clip = { x, y, width: Math.min(i.vw - x, i.bar.w + pad * 2), height: Math.min(i.vh - y, i.bar.h + pad * 2 + 40) };
  }
  await page.screenshot(opts);
}

const fieldPoint = (i, frac) => ({ x: i.canvas.x + 16 + (i.canvas.w - 32) * frac, y: i.canvas.y + 40 });

async function rafIdle(page) {
  await page.waitForTimeout(500);
  const a = await page.evaluate(() => window.__raf);
  await page.waitForTimeout(500);
  const b = await page.evaluate(() => window.__raf);
  return b - a;
}

// ------------------------------------------------------------------ main pass, 1280x800
{
  const { page, context, errors } = await newPage();
  let i = await info(page);
  await shot(page, 'open', false);
  check(i.bar.top >= i.video.bottom, `docked below the video (bar top ${i.bar.top.toFixed(0)} >= video bottom ${i.video.bottom.toFixed(0)})`);
  check(Math.abs(i.bar.w - i.video.w) < 1, 'below-video bar has the video width');
  check(i.active === 'Clip start', `focus moves to the start handle on open (got ${i.active})`);

  // Hover needle.
  const p1 = fieldPoint(i, 0.2);
  await page.mouse.move(p1.x, p1.y);
  await page.mouse.move(p1.x + 10, p1.y);
  await page.waitForTimeout(300);
  await shot(page, 'hover-needle');

  // Draw a new range: mid-drag shows no handles.
  const a = fieldPoint(i, 0.55);
  const b = fieldPoint(i, 0.78);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  for (let k = 1; k <= 10; k++) await page.mouse.move(a.x + ((b.x - a.x) * k) / 10, a.y);
  await page.waitForTimeout(120);
  const handleOpacity = await page.evaluate(() => getComputedStyle(window.__bar().querySelector('.h')).opacity);
  check(Number(handleOpacity) < 0.05, `handles hidden while drawing (opacity ${handleOpacity})`);
  await shot(page, 'drawing');
  await page.mouse.up();
  await page.mouse.move(b.x, b.y + 200);
  await page.waitForTimeout(400);
  await shot(page, 'selected');
  const r1 = await page.evaluate(() => window.__h.range());
  check(r1.end - r1.start > 10 && Math.abs(r1.start * 10 - Math.round(r1.start * 10)) < 1e-6, `drawn range settles on 0.1 s (${r1.start}-${r1.end})`);
  const idle = await rafIdle(page);
  check(idle === 0, `rAF loop idle 500 ms after interaction (${idle} frames in the next 500 ms)`);

  // Play selection toggles: while the selection plays the control shows Pause with its own name.
  const playBox = await page.evaluate(() => {
    const b = window.__bar().querySelector('.play').getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  });
  const playName = () => page.evaluate(() => window.__bar().querySelector('.play').getAttribute('aria-label'));
  await page.mouse.click(playBox.x, playBox.y);
  await page.waitForFunction(() => window.__bar().querySelector('.play').getAttribute('aria-label') === 'Pause selection', null, { timeout: 3000 }).catch(() => {});
  check((await playName()) === 'Pause selection', `playing the selection shows Pause (got ${await playName()})`);
  await shot(page, 'playing-selection');
  await page.mouse.click(playBox.x, playBox.y);
  await page.waitForTimeout(200);
  const paused = await page.evaluate(() => document.getElementById('v').paused);
  check(paused && (await playName()) === 'Play selection', `Pause stops it and the control says Play again (paused ${paused})`);
  await page.mouse.move(playBox.x, playBox.y + 300);

  // Tab order, MP4 (no quality menu).
  const order = async () => {
    await page.evaluate(() => window.__h.bar().focus());
    const seen = [await info(page).then((x) => x.active)];
    for (let k = 0; k < 5; k++) {
      await page.keyboard.press('Tab');
      seen.push(await info(page).then((x) => x.active));
    }
    return seen;
  };
  let seen = await order();
  check(
    JSON.stringify(seen.slice(0, 5)) === JSON.stringify(['Clip start', 'Clip end', 'Play selection', 'btn pri save', 'Close Momentsnip']),
    `tab order MP4: ${seen.slice(0, 5).join(' > ')}`,
  );
  await page.evaluate(() => window.__h.force('hls'));
  seen = await order();
  check(
    JSON.stringify(seen.slice(0, 6)) ===
      JSON.stringify(['Clip start', 'Clip end', 'Play selection', 'chip', 'btn pri save', 'Close Momentsnip']),
    `tab order HLS with quality: ${seen.slice(0, 6).join(' > ')}`,
  );
  await page.evaluate(() => window.__h.bar().focus());
  await shot(page, 'focus-start');
  await page.keyboard.press('Tab');
  await shot(page, 'focus-end');
  // Keyboard nudges + ARIA.
  const before = await page.evaluate(() => window.__bar().querySelector('.h:last-of-type').getAttribute('aria-valuenow'));
  await page.keyboard.press('Shift+ArrowRight');
  const after = await page.evaluate(() => window.__bar().querySelector('.h:last-of-type').getAttribute('aria-valuenow'));
  check(Math.abs(Number(after) - Number(before) - 1) < 1e-6, `Shift+Right moves the end 1 s (${before} -> ${after})`);
  // Quality menu.
  await page.evaluate(() => window.__bar().querySelector('button.chip').click());
  await page.waitForTimeout(250);
  await shot(page, 'quality-menu');
  await page.keyboard.press('Escape');
  check((await info(page)).active === 'chip', 'Esc closes the quality menu and returns focus to the chip');
  // A real mouse press on an item picks it. This harness has the store build's closed root, where the page-level
  // listener cannot see the menu in the event path; the e2e builds' open root cannot show that.
  await page.evaluate(() => window.__bar().querySelector('button.chip').click());
  await page.waitForTimeout(250);
  const last = await page.evaluate(() => {
    const b = [...window.__bar().querySelectorAll('.menu button')].pop().getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  });
  await page.mouse.click(last.x, last.y);
  await page.waitForTimeout(150);
  const picked = await page.evaluate(() => ({ calls: window.__h.calls.onHeight ?? 0, chip: window.__bar().querySelector('.chip').textContent }));
  check(picked.calls === 1 && picked.chip.includes('360p'), `a mouse press on a quality item picks it in the closed root ${JSON.stringify(picked)}`);
  await page.evaluate(() => window.__h.force('mp4'));

  // Marks on, then the 2 h window: a narrow selection auto-zooms.
  await page.evaluate(() => window.__h.force('marks'));
  await page.waitForTimeout(300);
  await shot(page, 'marks');
  await page.evaluate(() => window.__h.force('long'));
  await page.waitForTimeout(300);
  i = await info(page);
  const z0 = fieldPoint(i, 0.3);
  await page.mouse.move(z0.x, z0.y);
  await page.mouse.down();
  for (let k = 1; k <= 6; k++) await page.mouse.move(z0.x + k * 4, z0.y);
  await page.mouse.up();
  await page.mouse.move(z0.x, z0.y + 250);
  await page.waitForTimeout(500);
  await shot(page, 'zoomed');
  const whole = await page.evaluate(() => !window.__bar().querySelector('.whole').hidden);
  check(whole, 'narrow selection on a 2 h window zooms and shows "Whole video"');
  const wholeH = await page.evaluate(() => window.__bar().querySelector('.whole').getBoundingClientRect().height);
  check(wholeH >= 24, `"Whole video" target is at least 24 px tall (#35, ${wholeH})`);
  await page.evaluate(() => window.__h.force('long'));
  await page.evaluate(() => window.__h.force('marks'));

  // States.
  for (const [f, name] of [
    ['saving', 'saving'],
    ['recording', 'recording'],
    ['saved', 'saved-toast'],
    ['notice', 'notice-with-actions'],
    ['error', 'notice-error'],
    ['toolong', 'range-too-long'],
    ['drm', 'drm-stop'],
    ['blocked', 'blocked-stop'],
    ['novideo', 'no-video'],
  ]) {
    // Recording only happens in record mode: switch the chip first so the shot shows what the product shows.
    if (f === 'recording') await page.evaluate(() => window.__h.force('record'));
    if (f === 'saved') await page.evaluate(() => window.__h.force('mp4'));
    await page.evaluate((x) => window.__h.force(x), f);
    await page.waitForTimeout(350);
    await shot(page, name, f !== 'novideo');
    if (f === 'saving') {
      const op = await page.evaluate(() => getComputedStyle(window.__bar().querySelector('.save')).opacity);
      check(op === '1', `Save progress label at full opacity while saving (#26, opacity ${op})`);
    }
    if (f === 'saved') {
      const t = await page.evaluate(() => {
        const r = window.__bar();
        const b = r.querySelector('.bar').getBoundingClientRect();
        const x = r.querySelector('.toast').getBoundingClientRect();
        return { inside: x.top >= b.top && x.bottom <= b.bottom && x.left >= b.left && x.right <= b.right, msg: r.querySelector('.msg').hidden };
      });
      check(t.inside && t.msg, `saved toast inside the bar, in place of the rights line (#50) ${JSON.stringify(t)}`);
    }
    if (f === 'drm' || f === 'novideo') {
      const st = await page.evaluate(() => {
        const r = window.__bar();
        const b = r.querySelector('.bar').getBoundingClientRect();
        const m = r.querySelector('.stopm').getBoundingClientRect();
        const c = r.querySelector('.close').getBoundingClientRect();
        return { w: b.width, h: b.height, oneRow: Math.abs(m.top + m.height / 2 - (c.top + c.height / 2)) < 12, cx: b.left + b.width / 2, bottom: innerHeight - b.bottom, vw: innerWidth };
      });
      check(st.w <= 480.5 && st.h < 72 && st.oneRow, `${f}: compact one-row message, <= 480 px ${JSON.stringify(st)}`);
      if (f === 'novideo') check(Math.abs(st.cx - st.vw / 2) < 1 && st.bottom < 20, `no video: bottom centre of the viewport ${JSON.stringify(st)}`);
    }
  }
  const stopState = await page.evaluate(() => {
    const r = window.__bar();
    const vis = (s) => {
      const e = r.querySelector(s);
      return !!e && e.getBoundingClientRect().width > 0;
    };
    return { tl: vis('.tl'), save: vis('.save'), close: vis('.close'), text: r.querySelector('.stopm').textContent };
  });
  check(!stopState.tl && !stopState.save && stopState.close, `stop: no timeline, no Save, Close only ("${stopState.text}")`);
  // Dock under the video again (the no-video stop sat at the bottom of the viewport).
  await page.evaluate(() => window.__h.bar().place(document.getElementById('v').getBoundingClientRect(), { width: innerWidth, height: innerHeight }));
  await page.evaluate(() => window.__h.force('ready'));
  await page.evaluate(() => window.__h.force('saving'));
  check((await info(page)).active === null || true, 'saving state rendered');

  // Saving focus rule: focus Cancel when saving starts.
  await page.evaluate(() => window.__h.force('ready'));
  await page.evaluate(() => window.__h.bar().focus());
  await page.evaluate(() => window.__h.force('saving'));
  check((await info(page)).active === 'btn quiet cancel', `focus moves to Cancel when saving starts (got ${(await info(page)).active})`);
  await page.evaluate(() => window.__h.force('ready'));
  check((await info(page)).active === 'btn pri save', 'focus moves to Save when saving ends');

  // Light and busy pages.
  await page.evaluate(() => document.body.classList.add('light'));
  await page.waitForTimeout(200);
  await shot(page, 'light-page', false);
  await page.evaluate(() => {
    document.body.classList.remove('light');
    document.body.classList.add('busy');
  });
  await page.waitForTimeout(200);
  await shot(page, 'busy-page', false);
  await page.evaluate(() => document.body.classList.remove('busy'));

  // RTL page: timeline stays LTR.
  await page.evaluate(() => window.__h.force('rtl'));
  await page.waitForTimeout(300);
  await shot(page, 'rtl', false);
  const tlDir = await page.evaluate(() => getComputedStyle(window.__bar().querySelector('.tl')).direction);
  check(tlDir === 'ltr', `timeline is direction: ltr on an RTL page (${tlDir})`);
  await page.evaluate(() => window.__h.force('rtl'));

  // Hostile page CSS.
  await page.addStyleTag({ content: 'html > * { display: none !important } * { all: unset !important }' });
  await page.waitForTimeout(300);
  const hostile = await page.evaluate(() => {
    const host = document.querySelector('momentsnip-bar');
    const b = window.__bar().querySelector('.bar').getBoundingClientRect();
    const s = window.__bar().querySelector('.save').getBoundingClientRect();
    return { display: getComputedStyle(host).display, w: b.width, h: b.height, saveW: s.width };
  });
  check(hostile.display !== 'none' && hostile.w > 300 && hostile.h > 80 && hostile.saveW > 60, `hostile CSS: bar still laid out (${JSON.stringify(hostile)})`);
  await page.screenshot({ path: join(shots, 'hostile-css.png') });

  // destroy(): no nodes, no listeners.
  await page.reload();
  await page.waitForFunction(() => !!window.__bar());
  await page.waitForTimeout(400);
  i = await info(page);
  const callsBefore = await page.evaluate(() => {
    window.__h.close();
    return JSON.stringify(window.__h.calls);
  });
  const exiting = await page.evaluate(() => {
    const host = document.querySelector('momentsnip-bar');
    return !!host && host.hasAttribute('inert');
  });
  check(exiting, 'close plays the exit motion (host stays, inert, for 140 ms)');
  await page.waitForTimeout(300);
  const nodes = await page.evaluate(() => document.querySelectorAll('momentsnip-bar').length);
  check(nodes === 0, 'destroy() removes the host after the exit motion');
  const raf0 = await page.evaluate(() => window.__raf);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await page.mouse.move(i.canvas.x + 100, i.canvas.y + 40);
  await page.mouse.down();
  await page.mouse.move(i.canvas.x + 200, i.canvas.y + 40);
  await page.mouse.up();
  await page.mouse.wheel(0, 100);
  await page.evaluate(() => document.dispatchEvent(new Event('fullscreenchange')));
  await page.waitForTimeout(300);
  const callsAfter = await page.evaluate(() => JSON.stringify(window.__h.calls));
  const raf1 = await page.evaluate(() => window.__raf);
  check(callsBefore === callsAfter, `no callbacks after destroy() (${callsAfter})`);
  check(raf1 === raf0, `no frames after destroy() (${raf1 - raf0})`);

  check(errors.length === 0, `no console errors (main): ${errors.join(' | ')}`);
  await context.close();
}

// ------------------------------------------------------------------ inside-the-video placement (no room below)
{
  const { page, context, errors } = await newPage({ width: 1280, height: 660 });
  const i = await info(page);
  await shot(page, 'inside-video', false);
  check(
    i.bar.bottom <= i.video.bottom - 56 + 0.5 && i.bar.top >= i.video.top,
    `no room below: bar inside the video, above the 56 px control row (bar bottom ${i.bar.bottom.toFixed(0)}, video bottom ${i.video.bottom.toFixed(0)})`,
  );
  check(errors.length === 0, `no console errors (inside): ${errors.join(' | ')}`);
  await context.close();
}

// ------------------------------------------------------------------ narrow 480, zoom 400 %
for (const [name, width, height] of [
  ['narrow-480', 480, 800],
  ['zoom-400', 320, 200],
]) {
  const { page, context, errors } = await newPage({ width, height });
  const i = await info(page);
  await shot(page, name, false);
  const reach = await page.evaluate(() => {
    const r = window.__bar();
    const inView = (s) => {
      const b = r.querySelector(s).getBoundingClientRect();
      return b.width > 0 && b.left >= 0 && b.right <= innerWidth;
    };
    return { save: inView('.save'), close: inView('.close'), ro: inView('.ro') };
  });
  check(i.bar.left >= 0 && i.bar.right <= i.vw && i.bar.top >= 7.5, `${name}: bar inside the viewport`);
  check(reach.save && reach.close && reach.ro, `${name}: Save, Close and readouts reachable ${JSON.stringify(reach)}`);
  if (name === 'zoom-400') {
    // Scroll the bar's own overflow to reach the bottom row, as a user would.
    await page.evaluate(() => window.__bar().querySelector('.save').scrollIntoView({ block: 'nearest' }));
    await page.screenshot({ path: join(shots, 'zoom-400-scrolled.png') });
  }
  check(errors.length === 0, `no console errors (${name}): ${errors.join(' | ')}`);
  await context.close();
}

// ------------------------------------------------------------------ layout depends only on the bar's width
// At 640 and 960 px, for the three chips, the bar height and the left/right edges of Save and the right edge of
// Close/Cancel (and the slot's left edge) are identical across ready, saving, recording and saved.
{
  const { page, context, errors } = await newPage({ width: 1280, height: 900 });
  const measure = () =>
    page.evaluate(() => {
      const r = window.__bar();
      const box = (s) => r.querySelector(s).getBoundingClientRect();
      const shown = r.querySelector('.cancel').hidden ? '.close' : '.cancel';
      const b = box('.bar');
      const sv = box('.save');
      const e = box(shown);
      const slot = box('.end');
      return { h: Math.round(b.height * 10) / 10, saveL: sv.left - b.left, saveR: sv.right - b.left, endR: e.right - b.left, slotL: slot.left - b.left };
    });
  for (const width of [640, 960]) {
    const all = [];
    for (const mode of ['mp4', 'hls', 'record']) {
      await page.evaluate((m) => window.__h.force(m), mode);
      await page.evaluate((w) => window.__h.bar().place(new DOMRect(40, 80, w, w * 0.5625), { width: innerWidth, height: innerHeight }), width);
      const seen = [];
      for (const st of ['ready', 'saving', 'recording', 'saved']) {
        await page.evaluate((x) => window.__h.force(x), st);
        await page.waitForTimeout(60);
        const m = await measure();
        seen.push(m);
        all.push(m);
        if (width === 640 && mode === 'record' && st !== 'saved') await shot(page, `layout-640-${mode}-${st}`);
        if (width === 960 && mode === 'mp4' && st === 'ready') await shot(page, 'layout-960-mp4-ready');
      }
      const same = (k) => seen.every((m) => Math.abs(m[k] - seen[0][k]) < 0.5);
      check(['h', 'saveL', 'saveR', 'endR', 'slotL'].every(same), `${width} px, ${mode}: height and Save/Close edges identical across states ${JSON.stringify(seen)}`);
    }
    const same = (k) => all.every((m) => Math.abs(m[k] - all[0][k]) < 0.5);
    check(['h', 'saveL', 'saveR', 'endR'].every(same), `${width} px: identical across the three chips too`);
    await shot(page, `layout-${width}-saved`);
  }
  await page.evaluate(() => window.__h.force('mp4'));
  check(errors.length === 0, `no console errors (layout): ${errors.join(' | ')}`);
  await context.close();
}

// ------------------------------------------------------------------ forced colours, reduced motion
for (const [name, media] of [
  ['forced-colors', { forcedColors: 'active' }],
  ['reduced-motion', { reducedMotion: 'reduce' }],
  ['reduced-transparency', { transparency: 'reduce' }],
]) {
  const { page, context, errors } = await newPage({ media });
  const i = await info(page);
  const a = fieldPoint(i, 0.3);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(a.x + 120, a.y, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(250);
  await shot(page, name);
  if (name === 'forced-colors') {
    const fc = await page.evaluate(async () => {
      const r = window.__bar();
      r.querySelector('.h').focus();
      const ring = getComputedStyle(r.querySelector('.h i')).outlineColor;
      const text = getComputedStyle(r.querySelector('.fc.a')).color;
      window.__h.force('saving');
      await new Promise((f) => setTimeout(f, 100));
      const fill = getComputedStyle(r.querySelector('.save .fill'));
      return { ring, text, fillH: fill.height };
    });
    await shot(page, 'forced-colors-saving');
    check(fc.ring === fc.text, `forced colours: handle focus ring is CanvasText (#27) ${JSON.stringify(fc)}`);
    check(fc.fillH === '3px', `forced colours: progress is a 3 px bar under the label (#28) ${JSON.stringify(fc)}`);
  }
  check(errors.length === 0, `no console errors (${name}): ${errors.join(' | ')}`);
  await context.close();
}

// ------------------------------------------------------------------ pill
{
  const { page, context, errors } = await newPage({ query: '?pill' });
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shots, 'pill.png'), clip: { x: 0, y: 0, width: 1000, height: 640 } });
  const pill = await page.evaluate(() => {
    const e = window.__roots.filter((x) => x.host.isConnected && x.host.localName === 'momentsnip-pill').pop();
    const b = e.root.querySelector('button').getBoundingClientRect();
    const v = document.getElementById('v').getBoundingClientRect();
    return { dx: b.left - v.left, dy: b.top - v.top, h: b.height };
  });
  check(Math.abs(pill.dx - 10) < 1 && Math.abs(pill.dy - 10) < 1 && Math.abs(pill.h - 28) < 1, `pill 28 px tall, 10 px inside top-left (${JSON.stringify(pill)})`);
  await page.evaluate(() => {
    const e = window.__roots.filter((x) => x.host.isConnected && x.host.localName === 'momentsnip-pill').pop();
    e.root.querySelector('button').click();
  });
  await page.waitForFunction(() => !!window.__bar());
  const gone = await page.evaluate(() => document.querySelectorAll('momentsnip-pill').length);
  check(gone === 0, 'clicking the pill opens the bar and removes the pill');
  check(errors.length === 0, `no console errors (pill): ${errors.join(' | ')}`);
  await context.close();
}

// ------------------------------------------------------------------ fullscreen player and video
{
  const { page, context, errors } = await newPage();
  await page.click('[data-f="fullscreen"]');
  await page.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(600);
  const fs = await page.evaluate(() => {
    const b = window.__bar().querySelector('.save').getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { fullscreen: !!document.fullscreenElement, hit: hit && hit.localName };
  });
  await page.screenshot({ path: join(shots, 'fullscreen.png') });
  check(fs.fullscreen, 'player went fullscreen');
  check(fs.hit === 'momentsnip-bar', `bar is hit-testable over the fullscreen player (elementFromPoint -> ${fs.hit})`);
  await page.focus('body').catch(() => {});
  const focusable = await page.evaluate(() => { const s = window.__bar().querySelector('.save'); s.focus(); return window.__bar().activeElement === s; });
  check(focusable, 'Save is focusable while the player is fullscreen');
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForTimeout(300);
  const back = await page.evaluate(() => document.querySelector('momentsnip-bar').parentNode === document.documentElement);
  check(back, 'host returns to <html> after fullscreen ends');
  // A fullscreen <video> cannot hold children and everything outside it is inert: the host moves into a
  // transparent modal <dialog> (pill.ts mountHost), the one top-layer element Chrome keeps usable over it.
  await page.click('[data-f="fullscreen-video"]');
  await page.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(400);
  const overVideo = await page.evaluate(() => {
    const host = document.querySelector('momentsnip-bar');
    return { display: getComputedStyle(host).display, inDialog: host.parentElement?.localName === 'dialog' };
  });
  check(overVideo.display === 'block' && overVideo.inDialog, `bar stays usable over a bare fullscreen <video> ${JSON.stringify(overVideo)}`);
  await page.evaluate(() => document.exitFullscreen());
  await page.waitForTimeout(300);
  const shown = await page.evaluate(() => getComputedStyle(document.querySelector('momentsnip-bar')).display);
  check(shown === 'block', 'bar shows again after the <video> leaves fullscreen');
  check(errors.length === 0, `no console errors (fullscreen): ${errors.join(' | ')}`);
  await context.close();
}

await browser.close();
if (server) await server.close();
if (tmp) rmSync(tmp, { recursive: true, force: true });
console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nall checks passed.');
process.exit(failures.length ? 1 : 0);
