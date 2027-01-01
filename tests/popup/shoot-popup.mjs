// Visual check of the settings page. Bundles src/popup/popup.ts to a temp popup/ folder next to
// copies of popup.html/css and the live bar's files (and an icons/ folder beside it, as in the build, so the header mark
// loads), fakes the chrome.* APIs it calls, and writes tests/popup/shots/*.png.
// Run from clipper-extension: node tests/popup/shoot-popup.mjs [name-prefix]
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dropComments } from '../../scripts/build-config.mjs';

const root = resolve(import.meta.dirname, '../..');
const OUT = join(import.meta.dirname, 'shots');
const only = process.argv[2];
await mkdir(OUT, { recursive: true });

const tmp = await mkdtemp(join(tmpdir(), 'pc-popup-'));
const page = join(tmp, 'popup');
await build({
  entryPoints: [join(root, 'src/popup/popup.ts')],
  outfile: join(page, 'popup.js'),
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  logLevel: 'warning',
  define: { __PC_TARGET__: '"dev"', __PC_BLOCKED_HOSTS__: '[]', __PC_E2E__: 'false', __PC_HANDOFF__: 'true' },
});
await writeFile(join(page, 'popup.html'), dropComments(await readFile(join(root, 'src/popup/popup.html'), 'utf8')));
for (const file of ['popup.css', 'bar.css', 'bar.webp']) await copyFile(join(root, 'src/popup', file), join(page, file));
await cp(join(root, 'static/icons'), join(tmp, 'icons'), { recursive: true });
const catalog = JSON.parse(await readFile(join(root, 'static/_locales/en/messages.json'), 'utf8'));
const URL_ = pathToFileURL(join(page, 'popup.html')).href;

/** Runs in the page before popup.js. `cfg` is the scenario. */
function fakeChrome({ catalog, cfg }) {
  const s = {
    allSites: !!cfg.allSites,
    sync: { 'pc.settings': { handoffUrl: cfg.handoffUrl ?? '' } },
    local: { barView: cfg.barView },
  };
  const heard = [];
  const getMessage = (key, subs = []) => {
    if (key === '@@bidi_dir') return 'ltr';
    const e = Object.entries(catalog).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
    if (!e) return '';
    const list = Array.isArray(subs) ? subs : [subs];
    const ph = Object.fromEntries(Object.entries(e.placeholders ?? {}).map(([k, v]) => [k.toLowerCase(), v.content]));
    return e.message
      .replace(/\$([A-Za-z_][\w@]*)\$/g, (w, n) => ph[n.toLowerCase()] ?? w)
      .replace(/\$(\$|[1-9])/g, (_m, c) => (c === '$' ? '$' : list[c - 1] ?? ''));
  };
  globalThis.chrome = {
    runtime: {
      sendMessage: async (m) => {
        if (m.type === 'pc/status') return { allSites: s.allSites, settings: s.sync['pc.settings'], target: 'dev' };
        if (m.type === 'pc/power-changed') return { allSites: s.allSites };
      },
    },
    tabs: { create: async () => Promise.reject(new Error('not here')) },
    permissions: {
      contains: async () => s.allSites,
      onAdded: { addListener() {} },
      onRemoved: { addListener() {} },
      request: async () => ((s.allSites = cfg.grant !== false), cfg.grant !== false),
      remove: async () => ((s.allSites = false), true),
    },
    storage: {
      sync: { get: async (k) => ({ [k]: s.sync[k] }), set: async (v) => void Object.assign(s.sync, v) },
      local: {
        get: async () => (cfg.unreadable ? Promise.reject(new Error('unreadable')) : structuredClone(s.local)),
        set: async (v) => {
          if (cfg.unwritable) throw new Error('quota');
          Object.assign(s.local, structuredClone(v));
          for (const f of heard) f(v);
        },
        onChanged: { addListener: (f) => heard.push(f) },
      },
    },
    commands: { getAll: async () => [{ name: 'clip-video', shortcut: cfg.shortcut ?? 'Alt+Shift+S' }] },
    i18n: { getUILanguage: () => 'en', getMessage },
  };
}

let browser;
try {
  browser = await chromium.launch({ channel: 'chromium', headless: true });
} catch {
  browser = await chromium.launch({ headless: true });
}
const errors = [];

async function shot(name, cfg = {}, ctxOpts = {}, act = async () => {}) {
  if (only && !name.startsWith(only)) return;
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', ...ctxOpts });
  const p = await ctx.newPage();
  p.on('console', (m) => m.type() === 'error' && errors.push(`${name}: ${m.text()}`));
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await p.addInitScript(fakeChrome, { catalog, cfg });
  await p.goto(URL_);
  await p.waitForSelector('body[data-ready]');
  await act(p);
  await p.waitForTimeout(250);
  await p.screenshot({ path: join(OUT, `${name}.png`), fullPage: true });
  await ctx.close();
}

try {
  const wide = { viewport: { width: 1440, height: 900 } };
  const barView = { width: 0, detail: false, skip: ['example.com', 'video.example.org'] };
  await shot('default');
  await shot('default-wide', {}, wide);
  await shot('all-sites-on', { allSites: true, barView });
  await shot('all-sites-on-wide', { allSites: true, barView }, wide);
  await shot('denied', { grant: false }, {}, (p) => p.click('#all'));
  await shot('saved', { allSites: true, barView }, {}, (p) => p.click('#quiet'));
  await shot('not-saved', { allSites: true, barView, unwritable: true }, {}, (p) => p.click('#quiet'));
  await shot('unreadable', { allSites: true, unreadable: true });
  await shot('site-wrong', { allSites: true, barView }, {}, async (p) => {
    await p.fill('#except', 'example.net, not_a_site');
    await p.keyboard.press('Enter');
  });
  // Tiltup's address sits behind "Set up Tiltup" (and Edit once set).
  await shot('make-form', {}, {}, (p) => p.click('#make-edit'));
  await shot('url-invalid', {}, {}, async (p) => {
    await p.click('#make-edit');
    await p.fill('#url', 'localhost:8096');
    await p.keyboard.press('Tab');
  });
  await shot('url-saved', {}, {}, async (p) => {
    await p.click('#make-edit');
    await p.fill('#url', 'http://localhost:8096');
    await p.keyboard.press('Tab');
  });
  await shot('make-set', { handoffUrl: 'http://localhost:8096' });
  await shot('make-removed', { handoffUrl: 'http://localhost:8096' }, {}, (p) => p.click('#make-clear'));
  await shot('keyboard-focus', {}, {}, (p) => p.keyboard.press('Tab'));
  await shot('light-scheme', {}, { colorScheme: 'light' });
  await shot('light-make-set', { handoffUrl: 'http://localhost:8096', allSites: true }, { colorScheme: 'light' });
  await shot('touch', {}, { hasTouch: true, viewport: { width: 320, height: 640 } });
  await shot('forced-colors', { allSites: true }, { forcedColors: 'active' }, (p) => p.keyboard.press('Tab'));
} finally {
  await browser.close();
  await rm(tmp, { recursive: true, force: true });
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('shots in ' + OUT);
