// C + E: the real extension (dist/e2e, dist/e2e-power) in Playwright's Chromium, over the fixture server.
// Needs Node 22.18 or later: the e2e helper below is TypeScript, which plain Node runs only with type stripping.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { startFixtureServer } from '../tests/fixtures/server.mjs';
import { activate, launchWithExtension } from '../tests/e2e/helpers/extension.ts';
import { ROOT, exec, fact, metric, percentile } from './lib.mjs';

const READY = 'momentsnip-bar section.bar[data-kind="ready"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForVideo(page) {
  await page.waitForFunction(() => {
    const v = document.querySelector('video');
    return !!v && v.readyState >= 1 && v.duration > 0;
  }, null, { timeout: 30_000 });
  // Playwright's first locator installs its own script in the page (13 listeners, about 0.6 MiB of heap).
  // Do it here, before the "before bar" reading, so the memory rows count only Momentsnip.
  await page.locator('video').first().waitFor({ state: 'attached' });
}

/** JS heap after a forced GC, and Chrome's DOM counters (nodes, event listeners) for the page's renderer. */
async function memory(cdp) {
  for (let i = 0; i < 3; i++) await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  const { nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters');
  return { heap: usedSize, nodes, listeners: jsEventListeners };
}

/** Seconds from asking the worker to activate until the bar is in its ready state. */
async function timeToBar(session, page) {
  const t0 = performance.now();
  const r = await activate(session, page);
  if (!r.ok) throw new Error(`activate: ${r.error}`);
  // A locator, not page.waitForSelector: its ElementHandle is never disposed and would keep the closed
  // bar's whole shadow tree alive, which the memory rows would then report as left behind.
  await page.locator(READY).waitFor({ state: 'visible', timeout: 30_000 });
  return (performance.now() - t0) / 1000;
}

/** Clicks Close with real mouse input: locator.click() adds Playwright's own listeners and heap to the page. */
async function closeBar(page) {
  const c = await page.locator('momentsnip-bar button.close').boundingBox();
  await page.mouse.click(c.x + c.width / 2, c.y + c.height / 2);
  await page.waitForSelector('momentsnip-bar', { state: 'detached', timeout: 10_000 });
}

/** Grabs the end handle and sweeps the pointer to the bar's left edge and back to its right edge in 2 s; rAF deltas in ms. */
async function dragFrames(page) {
  const handle = page.locator('momentsnip-bar [role="slider"]').nth(1);
  const h = await handle.boundingBox();
  const c = await page.locator('momentsnip-bar canvas').boundingBox();
  await page.evaluate(() => {
    const w = window;
    w.__ft = [];
    w.__stop = false;
    let last = performance.now();
    const f = (t) => {
      w.__ft.push(t - last);
      last = t;
      if (!w.__stop) requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  });
  await sleep(100);
  await page.evaluate(() => (window.__ft = []));
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  const y = h.y + h.height / 2;
  const t0 = performance.now();
  for (;;) {
    const p = (performance.now() - t0) / 2000;
    if (p >= 1) break;
    const f = p < 0.5 ? 1 - 2 * p : 2 * p - 1; // right -> left -> right
    await page.mouse.move(c.x + f * c.width, y);
    await sleep(8);
  }
  await page.mouse.up();
  // The sweep must really move the handle: it ends at the bar's right edge.
  const [now, max] = await handle.evaluate((el) => [Number(el.getAttribute('aria-valuenow')), Number(el.getAttribute('aria-valuemax'))]);
  const reached = Math.abs(now - max) <= 0.5;
  const ft = await page.evaluate(() => {
    window.__stop = true;
    return window.__ft;
  });
  return { ft: ft.slice(1), reached };
}

export async function runBrowser({ runs, log }) {
  const server = await startFixtureServer();
  const metrics = [];
  const C = 'C. In the browser (dist/e2e, headless Chromium)';
  const add = (m, row, col) => metrics.push({ ...m, row, col });
  try {
    for (const pageName of ['mp4.html', 'hls.html']) {
      const acc = { reached: 0, cold: [], warm: [], p50: [], p95: [], dropped: [], frames: [], heap: [[], [], []], nodes: [[], [], []], listeners: [[], [], []] };
      for (let i = 0; i < runs; i++) {
        const session = await launchWithExtension('e2e');
        try {
          const page = await session.context.newPage();
          const cdp = await session.context.newCDPSession(page);
          await page.goto(`${server.url}/pages/${pageName}`);
          await waitForVideo(page);
          await sleep(500);
          const m0 = await memory(cdp);
          acc.cold.push(await timeToBar(session, page));
          await sleep(500);
          const m1 = await memory(cdp);
          const { ft, reached } = await dragFrames(page);
          acc.reached += reached ? 1 : 0;
          acc.p50.push(percentile(ft, 50));
          acc.p95.push(percentile(ft, 95));
          acc.dropped.push(ft.filter((d) => d > 16.7).length);
          acc.frames.push(ft.length);
          await closeBar(page);
          await sleep(1000);
          const m2 = await memory(cdp);
          [m0, m1, m2].forEach((m, k) => {
            acc.heap[k].push(m.heap / 2 ** 20);
            acc.nodes[k].push(m.nodes);
            acc.listeners[k].push(m.listeners);
          });
          acc.warm.push(await timeToBar(session, page));
          log(`  ${pageName} #${i + 1}: cold ${acc.cold.at(-1).toFixed(3)} s, warm ${acc.warm.at(-1).toFixed(3)} s, drag p95 ${acc.p95.at(-1).toFixed(1)} ms`);
        } finally {
          await session.close();
        }
      }
      const row = (s) => `${pageName} · ${s}`;
      add(metric(C, `${pageName} activation cold`, 's', acc.cold, 'fresh browser, first activation: picker.js injected'), row('activation to ready bar'), 'cold');
      add(metric(C, `${pageName} activation warm`, 's', acc.warm, 'same page after closing the bar'), row('activation to ready bar'), 'warm');
      add(metric(C, `${pageName} drag p50`, 'ms', acc.p50), row('drag, rAF frame time'), 'p50');
      add(metric(C, `${pageName} drag p95`, 'ms', acc.p95), row('drag, rAF frame time'), 'p95');
      add(metric(C, `${pageName} drag dropped`, 'frames', acc.dropped, 'headless Chromium has no vsync: rAF runs as fast as frames are produced, so a delta over 16.7 ms is a frame that missed 60 Hz'), row('drag, rAF frame time'), 'over 16.7 ms');
      add(fact(C, `${pageName} drag reached the end`, 'runs', acc.reached, `of ${runs}: the end handle ended at the bar's last second`), row('drag, rAF frame time'), 'handle reached the end');
      add(metric(C, `${pageName} drag frames`, 'frames', acc.frames), row('drag, rAF frame time'), 'frames in 2 s');
      for (const [k, when] of ['before bar', 'bar open', 'after close'].entries()) {
        add(metric(C, `${pageName} heap ${when}`, 'MiB', acc.heap[k]), row('JS heap after GC'), when);
        add(metric(C, `${pageName} DOM nodes ${when}`, '', acc.nodes[k]), row('DOM nodes'), when);
        add(metric(C, `${pageName} listeners ${when}`, '', acc.listeners[k]), row('JS event listeners'), when);
      }
    }
    metrics.push(...(await bootIdle(server, runs, log)));
    metrics.push(...(await recording(server, runs, log)));
  } finally {
    await server.close();
  }
  return metrics;
}

/** C: main-thread task time over 10 s on a page playing video, with the all-sites boot script and without any extension. */
async function bootIdle(server, runs, log) {
  const G = 'C2. Idle cost of the all-sites boot script (10 s, playing video)';
  const out = { with: [], without: [], injected: [] };
  for (let i = 0; i < runs; i++) {
    for (const mode of ['with', 'without']) {
      let context;
      let close;
      if (mode === 'with') {
        const s = await launchWithExtension('e2e-power');
        context = s.context;
        close = s.close;
        // syncPower registers boot.js on install.
        let registered = false;
        for (let k = 0; k < 100 && !registered; k++) {
          const ids = await s.worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).map((x) => x.id));
          registered = ids.includes('pc-boot');
          if (!registered) await sleep(100);
        }
        if (!registered) {
          await close();
          throw new Error('pc-boot was not registered within 10 s, so the "with boot.js" runs would not measure the extension');
        }
      } else {
        const dir = await mkdtemp(join(tmpdir(), 'momentsnip-bench-'));
        context = await chromium.launchPersistentContext(dir, {
          channel: 'chromium', headless: true, args: ['--autoplay-policy=no-user-gesture-required'], viewport: { width: 1280, height: 800 },
        });
        close = async () => {
          await context.close();
          await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => undefined);
        };
      }
      try {
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        const isolated = new Set();
        cdp.on('Runtime.executionContextCreated', (e) => {
          if (e.context.auxData?.type === 'isolated' && !e.context.name.startsWith('__playwright')) isolated.add(e.context.name);
        });
        await cdp.send('Runtime.enable');
        await cdp.send('Performance.enable');
        await page.goto(`${server.url}/pages/mp4.html`);
        await waitForVideo(page);
        await page.evaluate(() => {
          const v = document.querySelector('video');
          v.loop = true;
          return v.play();
        });
        await sleep(2000);
        const task = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration').value;
        const t0 = await task();
        await sleep(10_000);
        out[mode].push((await task()) - t0);
        if (mode === 'with') out.injected.push(isolated.size > 0 ? 1 : 0);
      } finally {
        await close();
      }
      log(`  idle ${mode} extension #${i + 1}: ${(out[mode].at(-1) * 1000).toFixed(0)} ms of main-thread tasks in 10 s`);
    }
  }
  const ms = (xs) => xs.map((x) => x * 1000);
  return [
    { ...metric(G, 'TaskDuration with boot.js', 'ms', ms(out.with), 'Performance.getMetrics TaskDuration delta'), row: 'main-thread task time in 10 s', col: 'with boot.js (dist/e2e-power)' },
    { ...metric(G, 'TaskDuration without extension', 'ms', ms(out.without)), row: 'main-thread task time in 10 s', col: 'no extension' },
    { ...fact(G, 'boot.js isolated world seen', 'runs', out.injected.reduce((a, b) => a + b, 0), `of ${runs}`), row: 'boot.js isolated world seen', col: 'runs' },
  ];
}

/** E: records a 10 s range of blob-only.html (fMP4 640x360 via MediaSource) and compares with the source's bytes for that range. */
async function recording(server, runs, log) {
  const G = 'E. Recorded clip, 10 s of the 640x360 fixture';
  const acc = { size: [], rate: [], dur: [], srcRate: [], ratio: [] };
  let format = '';
  const session = await launchWithExtension('e2e');
  try {
    for (let i = 0; i < runs; i++) {
      const page = await session.context.newPage();
      await page.goto(`${server.url}/pages/blob-only.html`);
      await page.waitForSelector('video[data-blob-only="ready"]', { state: 'attached', timeout: 30_000 });
      await waitForVideo(page);
      await page.evaluate(() => {
        const v = document.querySelector('video');
        v.currentTime = 20;
      });
      await page.waitForFunction(() => !document.querySelector('video').seeking);
      const r = await activate(session, page);
      if (!r.ok) throw new Error(r.error);
      await page.waitForSelector(READY, { state: 'visible' });
      // Focus starts on the start handle; the end handle goes to start + 1 s, then nine 1 s steps.
      await page.waitForFunction(() => document.querySelector('momentsnip-bar')?.shadowRoot?.activeElement?.getAttribute('aria-label') === 'Clip start');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Home');
      for (let k = 0; k < 9; k++) await page.keyboard.press('Shift+ArrowRight');
      const [start, end] = await page.locator('momentsnip-bar [role="slider"]').evaluateAll((hs) => hs.map((h) => Number(h.getAttribute('aria-valuenow'))));
      await page.waitForFunction(() => !document.querySelector('video').seeking);
      const download = page.waitForEvent('download', { timeout: 60_000 });
      await page.locator('momentsnip-bar button.save').click();
      const file = await (await download).path();
      const size = (await stat(file)).size;
      const p = JSON.parse((await exec('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_name', '-of', 'json', file])).out);
      // MediaRecorder WebM can lack a header duration: decode and read the clock.
      let dur = Number(p.format?.duration);
      if (!Number.isFinite(dur)) {
        const d = await exec('ffmpeg', ['-hide_banner', '-i', file, '-f', 'null', '-']);
        const t = [...d.err.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
        dur = t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : NaN;
      }
      format = `${p.format?.format_name.split(',')[0]} ${p.streams.map((s) => s.codec_name).join('+')}`;
      const src = await sourceBytes(join(ROOT, 'tests', 'fixtures', 'media', 'faststart.mp4'), start, end);
      acc.size.push(size);
      acc.dur.push(dur);
      acc.rate.push((size * 8) / dur / 1000);
      acc.srcRate.push((src * 8) / (end - start) / 1000);
      acc.ratio.push(size / src);
      log(`  record #${i + 1}: ${start}-${end} s -> ${(size / 1e6).toFixed(2)} MB, ${dur.toFixed(2)} s, ${format}`);
      await page.close();
    }
  } finally {
    await session.close();
  }
  return [
    { ...metric(G, 'recording size', 'B', acc.size), row: 'recording', col: 'size' },
    { ...metric(G, 'recording duration', 's', acc.dur), row: 'recording', col: 'duration' },
    { ...metric(G, 'recording bitrate', 'kbit/s', acc.rate), row: 'recording', col: 'bitrate' },
    { ...fact(G, 'recording format', '', format), row: 'recording', col: 'format' },
    { ...metric(G, 'source bitrate same range', 'kbit/s', acc.srcRate, 'packet bytes in faststart.mp4 over the same range'), row: 'source, same 10 s', col: 'bitrate' },
    { ...metric(G, 'recording / source bytes', 'x', acc.ratio), row: 'recording / source', col: 'size ratio' },
  ];
}

/** Bytes of all packets (video + audio) of `file` whose timestamps fall in [start, end). */
async function sourceBytes(file, start, end) {
  const r = await exec('ffprobe', ['-v', 'error', '-read_intervals', `${Math.max(0, start - 3)}%${end + 3}`, '-show_entries', 'packet=pts_time,size', '-of', 'csv=p=0', file]);
  let n = 0;
  for (const line of r.out.split('\n')) {
    const [t, size] = line.trim().split(',').map(Number);
    if (t >= start && t < end) n += size;
  }
  return n;
}
