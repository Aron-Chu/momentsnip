// Release check of one packaged ZIP, as built: how fast, how much CPU and memory, how many bytes, and is the file right.
//   node bench/release.mjs --zip=<Momentsnip.zip> --work=<empty folder> [--part=ready,hd,idle] [--launches=5] [--warm=4] [--out=<rows.jsonl>]
// Real toolbar action (CDP Extensions.triggerAction: Chromium 137 or later), real mouse and keys, generated media on
// 127.0.0.1 only, a new profile per launch, one browser at a time. Needs ffmpeg, ffprobe and pwsh. Nothing here ships.
//   ready  open the bar and save, MP4 and HLS: 1 cold + 4 warm page loads per launch (5 cold + 20 warm in all)
//   hd     1080p30, start between keyframes: 5 saves with memory and CPU, 5 cancels, 5 saves the server refuses
//   idle   60 s each: no extension, installed, bar open, after a save and close
// Rows are JSON lines and name fixtures only. outcome: download_requested, browser_complete, file_decoded, failed,
// interrupted or unknown. A quantile is printed only with its sample size.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from '@playwright/test';
import { startFixtureServer } from '../tests/fixtures/server.mjs';

const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const ZIP = resolve(arg('zip'));
const WORK = resolve(arg('work'));
const OUT = resolve(arg('out', join(WORK, 'rows.jsonl')));
const LAUNCHES = Number(arg('launches', 5));
const WARM = Number(arg('warm', 4));
const IDLE = Number(arg('idle', 60)) * 1000;
const EXT = join(WORK, 'ext');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const artifact = createHash('sha256').update(readFileSync(ZIP)).digest('hex');
mkdirSync(WORK, { recursive: true });
rmSync(EXT, { recursive: true, force: true });
execFileSync('python', ['-I', '-c', 'import sys,zipfile;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', ZIP, EXT]);

/** 45 s of 1080p30 with a keyframe every 2 s, so a start on an odd second has to be encoded. */
const HD = join(WORK, 'media', 'hd.mp4');
if (!existsSync(HD)) {
  mkdirSync(join(WORK, 'media'), { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30', '-f', 'lavfi', '-i', 'sine=440:r=48000', '-t', '45', '-vf', 'noise=alls=12:allf=t', '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '6M', '-maxrate', '7M', '-bufsize', '12M', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', HD]);
}

const rows = [];
let browserMajor = 0;
const put = (row) => {
  const r = { schema: 1, artifact, browser_major: browserMajor, ...row };
  rows.push(r);
  appendFileSync(OUT, JSON.stringify(r) + '\n');
};

/** Private bytes of a list of processes, from one long-lived pwsh. */
function sampler() {
  const p = spawn('pwsh', ['-NoProfile', '-Command', 'while($l=[Console]::In.ReadLine()){$s=0;foreach($i in $l.Split(",")){try{$s+=[Diagnostics.Process]::GetProcessById([int]$i).PrivateMemorySize64}catch{}};[Console]::Out.WriteLine($s)}'], { windowsHide: true });
  const waiting = [];
  createInterface({ input: p.stdout }).on('line', (l) => waiting.shift()?.(Number(l)));
  return { read: (ids) => new Promise((r) => (waiting.push(r), p.stdin.write(ids.join(',') + '\n'))), close: () => p.stdin.end() };
}
const mem = sampler();

async function launch(extension = true) {
  const profile = mkdtempSync(join(WORK, 'prof-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, acceptDownloads: true, viewport: { width: 1280, height: 800 },
    args: [...(extension ? [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] : []), '--proxy-server=http://127.0.0.1:17949', '--proxy-bypass-list=127.0.0.1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--enable-unsafe-extension-debugging', '--autoplay-policy=no-user-gesture-required'],
  });
  const b = await ctx.browser().newBrowserCDPSession();
  browserMajor = Number(ctx.browser().version().split('.')[0]);
  const worker = extension && (ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 20_000 })));
  await sleep(2000); // Chromium drops a toolbar press right after an install
  const cpu = new Map();
  /** CPU ms used so far (a process that ended keeps its last reading) and private bytes now. */
  const sample = async () => {
    const { processInfo } = await b.send('SystemInfo.getProcessInfo');
    for (const p of processInfo) cpu.set(p.id, p.cpuTime * 1000);
    return { cpu: [...cpu.values()].reduce((a, c) => a + c, 0), bytes: await mem.read(processInfo.map((p) => p.id)) };
  };
  return { ctx, b, sample, id: worker && new URL(worker.url()).host, close: async () => (await ctx.close(), rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })) };
}

async function open(x, url) {
  const p = await x.ctx.newPage();
  p.dl = [];
  p.on('download', (d) => p.dl.push({ d, at: now() }));
  p.cdp = await x.ctx.newCDPSession(p);
  await p.goto(url);
  await p.waitForFunction(() => {
    const v = document.querySelector('video');
    return v && v.readyState >= 2 && v.duration > 0 && (v.dataset.tinyHls === undefined || v.dataset.tinyHlsAppended === 'true');
  }, null, { timeout: 20_000 });
  await sleep(400);
  return p;
}

async function press(x, p) {
  const { targetInfos } = await x.b.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  await x.b.send('Extensions.triggerAction', { id: x.id, targetId: targetInfos.filter((t) => t.url === p.url()).pop().targetId });
}

/** Runs `fn(root, arg)` inside the bar's closed shadow root; undefined while there is no bar. */
async function inBar(p, fn, a = null) {
  const { result } = await p.cdp.send('Runtime.evaluate', { expression: "document.querySelector('momentsnip-bar')" });
  if (!result.objectId) return undefined;
  const { node } = await p.cdp.send('DOM.describeNode', { objectId: result.objectId, depth: 1, pierce: true });
  if (!node.shadowRoots?.[0]) return undefined;
  const { object } = await p.cdp.send('DOM.resolveNode', { backendNodeId: node.shadowRoots[0].backendNodeId });
  return (await p.cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: `function(a){return (${fn})(this,a)}`, arguments: [{ value: a }], returnByValue: true })).result.value;
}
const state = (p) => inBar(p, (r) => {
  const b = r.querySelector('section.bar');
  return b && { kind: b.dataset.kind, range: [...r.querySelectorAll('[role=slider]')].map((h) => +h.getAttribute('aria-valuenow')), text: [...r.querySelectorAll('.msg,.stopm,.toast')].filter((e) => e.checkVisibility()).map((e) => e.innerText).join(' ') };
});
async function until(f, ms = 15_000, step = 4) {
  for (const t = now(); now() - t < ms; await sleep(step)) {
    const v = await f().catch(() => undefined);
    if (v) return v;
  }
  return undefined;
}
async function click(p, selector) {
  const at = await until(() => inBar(p, (r, s) => {
    const e = r.querySelector(s);
    if (!e?.checkVisibility()) return null;
    const b = e.getBoundingClientRect();
    return [b.x + b.width / 2, b.y + b.height / 2];
  }, selector), 5000);
  if (!at) throw new Error(`not visible: ${selector}`);
  await p.mouse.click(...at);
}
const openBar = async (x, p) => {
  const t = now();
  await press(x, p);
  const s = await until(async () => {
    const s = await state(p);
    return s?.kind === 'ready' && s;
  }, 10_000);
  return s && { ms: now() - t, range: s.range };
};
/** The bar opens as one line; Save and Cancel are in the taller one. */
async function expand(p) {
  await sleep(400); // the bar slides in; a press before it stops lands on the video behind it
  if (await inBar(p, (r) => r.querySelector('.expand')?.getAttribute('aria-expanded') === 'false')) await click(p, '.expand');
  await sleep(500);
}
/** Bytes sent since `from`: to a <video> (the page's player, or the hidden one that draws the timeline's pictures) and to fetch() (the copy, or a page's own HLS player). */
const bytes = (srv, from) => srv.requests.slice(from).reduce((o, r) => ((o[r.dest === 'video' ? 'element_bytes' : 'fetch_bytes'] += r.bytes), o.requests++, o), { element_bytes: 0, fetch_bytes: 0, requests: 0 });

function check(file, range) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,duration,nb_frames,avg_frame_rate', '-of', 'json', file], { encoding: 'utf8' }));
  const v = j.streams.find((s) => s.codec_type === 'video');
  return new Promise((r) => execFile('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], (e, _o, err) => {
    const [n, d] = v.avg_frame_rate.split('/').map(Number);
    const off = Math.abs(+j.format.duration - (range[1] - range[0]));
    r({ outcome: !e && !err.trim() && off < 0.1 ? 'file_decoded' : 'failed', file_seconds: +j.format.duration, off_seconds: +off.toFixed(3), output_bytes: +j.format.size, frames: +v.nb_frames, fps: +(n / d).toFixed(2), sound: j.streams.some((s) => s.codec_type === 'audio') });
  }));
}

/** Drags the end handle across the bar for a second and reads what the page itself felt. */
async function drag(p) {
  await p.evaluate(() => {
    window.__f = [];
    window.__long = [];
    window.__ev = [];
    new PerformanceObserver((l) => window.__long.push(...l.getEntries().map((e) => e.duration))).observe({ type: 'longtask' });
    new PerformanceObserver((l) => window.__ev.push(...l.getEntries().map((e) => e.duration))).observe({ type: 'event', durationThreshold: 16 });
    let last = performance.now();
    requestAnimationFrame(function f(t) {
      window.__f.push(t - last);
      last = t;
      requestAnimationFrame(f);
    });
  });
  const h = await inBar(p, (r) => {
    const b = r.querySelectorAll('[role=slider]')[1].getBoundingClientRect();
    return [b.x + b.width / 2, b.y + b.height / 2];
  });
  await sleep(100);
  await p.evaluate(() => (window.__f.length = 0));
  await p.mouse.move(...h);
  await p.mouse.down();
  for (const t = now(); now() - t < 1000; await sleep(8)) await p.mouse.move(h[0] - 160 * Math.sin(((now() - t) / 1000) * Math.PI), h[1]);
  await p.mouse.move(...h);
  await p.mouse.up();
  await sleep(150);
  return p.evaluate(() => ({ frame_p95_ms: +[...window.__f].sort((a, b) => a - b)[Math.floor(window.__f.length * 0.95)].toFixed(1), frames_seen: window.__f.length, slow_events: window.__ev.length, worst_event_ms: Math.max(0, ...window.__ev), long_tasks: window.__long.length, worst_task_ms: Math.max(0, ...window.__long) }));
}

/** Presses Save and follows the file to the end. `watch` runs on every sample while it is saving. */
async function save(x, p, srv, range, watch) {
  const from = srv.requests.length;
  const before = await x.sample();
  let peak = before.bytes;
  const t = now();
  await click(p, 'button.save');
  await until(async () => {
    const s = await x.sample();
    peak = Math.max(peak, s.bytes);
    await watch?.();
    return p.dl.length || /stop|notice/.test((await state(p))?.kind ?? '');
  }, 60_000, 50);
  if (!p.dl.length) return { outcome: 'failed', said: (await state(p))?.text, wall_ms: Math.round(now() - t), ...bytes(srv, from) };
  const got = p.dl.shift();
  const file = await got.d.path().catch(() => null);
  const wall = now() - t;
  const after = await x.sample();
  const note = (await until(async () => {
    const s = await state(p);
    return s?.kind === 'saved' && s;
  }, 3000))?.text;
  const read = bytes(srv, from); // before the check, which reads nothing from the server
  const f = file ? await check(file, range) : { outcome: 'browser_complete' };
  return { ...f, first_ms: range[0] * 1000, last_ms: range[1] * 1000, warning_seen: /hidden in this file/.test(note ?? ''), request_ms: Math.round(got.at - t), wall_ms: Math.round(wall), browser_cpu_ms: Math.round(after.cpu - before.cpu), private_before_mib: +(before.bytes / 2 ** 20).toFixed(1), peak_private_delta_mib: +((Math.max(peak, after.bytes) - before.bytes) / 2 ** 20).toFixed(1), ...read };
}

async function ready() {
  const srv = await startFixtureServer();
  try {
    for (const fixture of ['mp4', 'hls']) {
      for (let i = 0; i < LAUNCHES; i++) {
        const x = await launch();
        try {
          for (let k = 0; k <= WARM; k++) {
            const p = await open(x, `${srv.url}/pages/${fixture}.html`);
            const from = srv.requests.length;
            const s = await openBar(x, p);
            const run = { fixture, run: k ? 'warm' : 'cold' };
            if (!s) {
              put({ ...run, mode: 'open', outcome: 'unknown' });
              continue;
            }
            await sleep(1200); // the timeline's pictures
            put({ ...run, mode: 'open', outcome: 'ready', ready_ms: Math.round(s.ms), ...bytes(srv, from) });
            await expand(p);
            if (k === WARM) put({ ...run, mode: 'drag', outcome: 'ready', ...(await drag(p)) });
            put({ ...run, mode: 'save', ...(await save(x, p, srv, (await state(p)).range)) });
            await p.close();
          }
        } finally {
          await x.close();
        }
      }
    }
  } finally {
    await srv.close();
  }
}

async function hd() {
  const srv = await startFixtureServer({ mounts: { '/hd/': join(WORK, 'media') } });
  let refuse = false;
  const mark = async (x) => {
    const p = await open(x, `${srv.url}/pages/mp4.html`);
    await p.evaluate(async () => {
      const v = document.querySelector('video');
      v.src = '/hd/hd.mp4';
      await new Promise((r) => v.addEventListener('loadeddata', r, { once: true }));
    });
    if (refuse) await p.route('**/hd/hd.mp4', (r) => (r.request().resourceType() === 'media' ? r.continue() : r.fulfill({ status: 503, body: '' })));
    const s = await openBar(x, p);
    if (!s) throw new Error('hd: no bar');
    await expand(p);
    for (const i of [0, 1]) {
      await inBar(p, (r, n) => r.querySelectorAll('[role=slider]')[n].focus(), i);
      await p.keyboard.press('Shift+ArrowRight');
    }
    await sleep(1500);
    const { range } = await state(p);
    if (range[0] % 2 !== 1) throw new Error(`hd: the start is ${range[0]} s, on a keyframe, so this would time a plain copy`);
    return { p, range };
  };
  try {
    for (let i = 0; i < LAUNCHES; i++) {
      const x = await launch();
      const run = { fixture: 'hd30-between', run: 'cold' };
      try {
        const base = await x.sample();
        let { p, range } = await mark(x);
        const row = await save(x, p, srv, range);
        put({ ...run, mode: 'save', private_blank_mib: +(base.bytes / 2 ** 20).toFixed(1), ...row });
        await p.close();

        ({ p, range } = await mark(x));
        const t = now();
        await click(p, 'button.save');
        await sleep(1500);
        const from = srv.requests.length;
        const pressed = now();
        const cancelled = await click(p, 'button.cancel').then(() => true, () => false);
        const back = await until(async () => {
          const s = await state(p);
          return s && s.kind !== 'saving' && s;
        }, 5000);
        const back_ms = Math.round(now() - pressed);
        const c0 = await x.sample();
        await sleep(3000);
        const c1 = await x.sample();
        put({ ...run, mode: 'cancel', outcome: p.dl.length ? 'browser_complete' : cancelled ? 'interrupted' : 'unknown', said: back?.text, back_ms, after_ms: Math.round(pressed - t), cpu_3s_after_ms: Math.round(c1.cpu - c0.cpu), private_after_mib: +(c1.bytes / 2 ** 20).toFixed(1), ...bytes(srv, from), files: p.dl.length });
        await p.close();

        refuse = true;
        ({ p, range } = await mark(x));
        refuse = false;
        const f = await save(x, p, srv, range);
        put({ ...run, mode: 'refused', ...f, files: p.dl.length });
        await p.close();
      } finally {
        await x.close();
      }
    }
  } finally {
    await srv.close();
  }
}

async function idle() {
  const srv = await startFixtureServer();
  const over = async (x, mode) => {
    await sleep(2000);
    const from = srv.requests.length;
    const a = await x.sample();
    await sleep(IDLE);
    const b = await x.sample();
    put({ fixture: 'mp4', mode, run: 'cold', outcome: 'measured', seconds: IDLE / 1000, browser_cpu_ms: Math.round(b.cpu - a.cpu), private_mib: +(b.bytes / 2 ** 20).toFixed(1), private_growth_mib: +((b.bytes - a.bytes) / 2 ** 20).toFixed(1), requests: srv.requests.length - from });
  };
  try {
    for (const ext of [false, true]) {
      const x = await launch(ext);
      try {
        const p = await open(x, `${srv.url}/pages/mp4.html`);
        await over(x, ext ? 'idle-installed' : 'idle-no-extension');
        if (!ext) continue;
        const s = await openBar(x, p);
        await over(x, 'idle-bar-open');
        await expand(p);
        await save(x, p, srv, s.range);
        await p.keyboard.press('Escape');
        await over(x, 'idle-after-save');
      } finally {
        await x.close();
      }
    }
  } finally {
    await srv.close();
  }
}

const q = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * p) - 1)];
function summary() {
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.fixture} ${r.mode} ${r.run}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const [k, rs] of groups) {
    const outcomes = Object.entries(Object.groupBy(rs, (r) => r.outcome)).map(([o, l]) => `${o} ${l.length}`).join(', ');
    const nums = Object.keys(rs[0]).filter((f) => typeof rs[0][f] === 'number' && !['schema', 'browser_major', 'seconds', 'first_ms', 'last_ms'].includes(f));
    console.log(`${k}: n=${rs.length} (${outcomes})`);
    for (const f of nums) {
      const xs = rs.map((r) => r[f]).filter((v) => typeof v === 'number');
      console.log(`  ${f}: median ${q(xs, 0.5)}, ${xs.length >= 20 ? `p95 ${q(xs, 0.95)}, ` : ''}max ${Math.max(...xs)} (n=${xs.length})`);
    }
  }
}

try {
  console.log(`${artifact}  ${cpus().length} logical cores, ${Math.round(totalmem() / 2 ** 30)} GB`);
  for (const part of arg('part', 'ready,hd,idle').split(',')) await { ready, hd, idle }[part]();
  summary();
} finally {
  mem.close();
}
