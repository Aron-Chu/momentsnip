import { describe, expect, it } from 'vitest';

type Rules = {
  networkProblems(name: string, text: string): string[];
  missingHosts(text: string, hosts: string[]): string[];
};
const rules = (await import(new URL('../../scripts/package-rules.mjs', import.meta.url).href)) as Rules;

describe('R7 network guard', () => {
  it('passes the shapes the store bundles have today', () => {
    // The bundled catalog mentions schemes without a host.
    expect(rules.networkProblems('popup/popup.js', 'e("Enter a full address that starts with http:// or https://")')).toEqual([]);
    expect(rules.networkProblems('sw.js', 'chrome.tabs.sendMessage(t,m,{frameId:0})')).toEqual([]);
    expect(rules.networkProblems('content/picker.js', 'await n(e,{signal:s})??fetch(e)')).toEqual([]);
    expect(rules.networkProblems('content/engine.js', 'r=globalThis.fetch.bind(globalThis);throw Error("see https://www.w3.org/TR/x")')).toEqual([]);
  });

  it('fails a network sink outside the media-reading bundles', () => {
    for (const [file, code] of [
      ['sw.js', 'fetch("/report",{method:"POST"})'],
      ['popup/popup.js', 'navigator.sendBeacon(u,d)'],
      ['content/boot.js', 'new XMLHttpRequest'],
      ['sw.js', 'new WebSocket(u)'],
      ['popup/popup.js', 'new EventSource(u)'],
      ['content/picker.js', 'navigator.sendBeacon(u)'],
      ['content/engine.js', 'new XMLHttpRequest'],
    ]) {
      expect(rules.networkProblems(file!, code!), `${file}: ${code}`).toHaveLength(1);
    }
  });

  it('fails a hard-coded remote origin anywhere, doc links outside the engine copies included', () => {
    expect(rules.networkProblems('content/engine.js', 'fetch("https://telemetry.example/e")')).toHaveLength(1);
    expect(rules.networkProblems('offscreen/offscreen.js', 'const u="wss://live.example.net/s"')).toHaveLength(1);
    expect(rules.networkProblems('sw.js', 'x="https://www.w3.org/TR/x"')).toHaveLength(1);
    expect(rules.networkProblems('content/engine.js', 'import("https://cdn.example/m.js")')).toHaveLength(2);
    expect(rules.networkProblems('popup/popup.html', '<a href="https://momentsnip.example/help">')).toHaveLength(1);
  });

  it("allows the website's short addresses in the popup script only", () => {
    const link = 'a.href="https://momentsnip.com/go/help"';
    expect(rules.networkProblems('popup/popup.js', link)).toEqual([]);
    expect(rules.networkProblems('popup/popup.html', '<a href="https://momentsnip.com/go/help">')).toHaveLength(1);
    expect(rules.networkProblems('sw.js', link)).toHaveLength(1);
    expect(rules.networkProblems('content/picker.js', link)).toHaveLength(1);
    // Exact host: another site that ends in the name still fails.
    expect(rules.networkProblems('popup/popup.js', 'u="https://go.momentsnip.com.example/x"')).toHaveLength(1);
    expect(rules.networkProblems('popup/popup.js', 'u="https://evil-momentsnip.com/x"')).toHaveLength(1);
  });
});

describe('blocked hosts in the store build', () => {
  it('lists the hosts missing from a bundle', () => {
    const hosts = ['youtube.com', 'youtu.be', 'googlevideo.com'];
    expect(rules.missingHosts('var B=["youtube.com","youtu.be","googlevideo.com"]', hosts)).toEqual([]);
    expect(rules.missingHosts('var B=["youtube.com"]', hosts)).toEqual(['youtu.be', 'googlevideo.com']);
    // A longer host containing the name does not count.
    expect(rules.missingHosts('var B=["m.youtube.com"]', ['youtube.com'])).toEqual(['youtube.com']);
  });
});

type Scan = { problems: string[]; notes: string[] };
const validate = (rules as unknown as { validateBundles(f: Record<string, string>, o?: object): Scan }).validateBundles;
const STORE = ['youtube.com', 'youtu.be'];
const hosts = 'var B=["youtube.com","youtu.be"];';

/** A store dist that passes, as name -> text. */
function cleanDist(): Record<string, string> {
  return {
    'sw.js': `${hosts}chrome.runtime.onMessage.addListener(f)`,
    'content/boot.js': `${hosts}addEventListener("pointerover",f,{passive:!0})`,
    'content/picker.js': `${hosts}fetch(u);e.attachShadow({mode:"closed"})`,
    'content/engine.js': 'fetch(u);throw Error("see https://www.w3.org/TR/x")',
    'offscreen/offscreen.js': 'fetch(u)',
    'popup/popup.js': 'chrome.runtime.sendMessage(m)',
    'popup/popup.html': '<script src="popup.js"></script>',
  };
}

describe('validateBundles (the whole bundle scan, #65)', () => {
  it('passes a clean store dist', () => {
    expect(validate(cleanDist(), { storeHosts: STORE }).problems).toEqual([]);
  });

  it('fails a sendBeacon in sw.js and every other scan', () => {
    const scan = (patch: Record<string, string>, opts: object = { storeHosts: STORE }) =>
      validate({ ...cleanDist(), ...patch }, opts).problems;
    expect(scan({ 'sw.js': `${hosts}navigator.sendBeacon(u,d)` })).toEqual([expect.stringContaining('sw.js: network sink "sendBeacon"')]);
    expect(scan({ 'popup/popup.js': 'eval(x)' })).toEqual([expect.stringContaining('popup/popup.js: remote-code pattern "eval("')]);
    expect(scan({ 'sw.js': `${hosts}document.title` })).toEqual(['sw.js: contains DOM/UI code in the service worker']);
    expect(scan({ 'sw.js': `${hosts}globalThis.__pc={}` })).toEqual(['sw.js: contains the e2e __pc hook']);
    expect(scan({ 'sw.js': `${hosts}globalThis.__pc={}` }, { e2e: true })).toEqual([]);
    expect(scan({ 'sw.js': 'var B=["youtube.com"]' })).toEqual(['sw.js: store build lacks blocked host(s) youtu.be']);
    expect(scan({ 'sw.js': 'var B=["youtube.com"]' }, {})).toEqual([]);
    expect(scan({ 'offscreen/offscreen.js': 'fetch(u);Symbol.for("mediabunny:workerUrl")' })).toEqual([
      'offscreen/offscreen.js: contains a second copy of the engine',
    ]);
    const { 'content/boot.js': _gone, ...rest } = cleanDist();
    expect(new Set(validate(rest, { storeHosts: STORE }).problems)).toEqual(new Set(['missing bundle content/boot.js']));
  });

  it('allows the spec-link origins only in the engine bundle', () => {
    const doc = 'throw Error("see https://www.w3.org/TR/x")';
    expect(rules.networkProblems('content/engine.js', doc)).toEqual([]);
    expect(rules.networkProblems('offscreen/offscreen.js', doc)).toHaveLength(1);
    expect(rules.networkProblems('content/picker.js', doc)).toHaveLength(1);
    expect(rules.networkProblems('content/picker.js', 'fetch("https://www.w3.org/x")')).toHaveLength(1);
  });

  it('fails a bundle that still reads a message the build left out', () => {
    const dropped = ['toastSavedHandoff'];
    expect(validate(cleanDist(), { storeHosts: STORE, dropped }).problems).toEqual([]);
    const picker = `${hosts}fetch(u);e.attachShadow({mode:"closed"});t("toastSavedHandoff")`;
    expect(validate({ ...cleanDist(), 'content/picker.js': picker }, { storeHosts: STORE, dropped }).problems).toEqual([
      'content/picker.js: reads message "toastSavedHandoff", which this build leaves out',
    ]);
  });

  it('is what validate-package runs on a dist folder', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { spawnSync } = await import('node:child_process');
    const dir = mkdtempSync(join(tmpdir(), 'pc-dist-'));
    try {
      mkdirSync(join(dir, 'content'));
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name: 'Momentsnip', manifest_version: 3 }));
      writeFileSync(join(dir, 'sw.js'), 'navigator.sendBeacon(u,d)');
      const script = new URL('../../scripts/validate-package.mjs', import.meta.url);
      const r = spawnSync(process.execPath, [fileURLToPath(script),`--dir=${dir}`], { encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('sw.js: network sink "sendBeacon"');
      expect(r.stderr).toContain('sw.js: store build lacks blocked host(s)');
      expect(r.stderr).toContain('missing bundle content/picker.js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('text in the store build', () => {
  const textProblems = (rules as unknown as { storeTextProblems(c: object, p: Record<string, string>): string[] }).storeTextProblems;

  it('fails a message or a page that names the editor hand-off or a loopback address', () => {
    expect(textProblems({ a: { message: 'Save clip' } }, { 'popup/popup.html': '<p id="rights"></p>' })).toEqual([]);
    const catalog = {
      a: { message: 'Open Tiltup' },
      b: { message: 'For example http://127.0.0.1:8096' },
      c: { message: 'For example http://localhost:8096' },
    };
    expect(textProblems(catalog, { 'popup/popup.html': '<h2>Tiltup</h2>' })).toEqual([
      'messages.json "a" names the editor hand-off or a loopback address',
      'messages.json "b" names the editor hand-off or a loopback address',
      'messages.json "c" names the editor hand-off or a loopback address',
      'popup/popup.html names the editor hand-off or a loopback address',
    ]);
  });
});

describe('third-party notices', () => {
  const notice = (rules as unknown as { noticeProblems(n: string, b: Record<string, string>): string[] }).noticeProblems;
  const bundles = { 'content/engine.js': 'var x="mediabunny:workerUrl"', 'offscreen/offscreen.js': 'f()', 'offscreen/offscreen.html': '<script src="../content/engine.js">' };

  it('passes when the notice names exactly the bundles with Mediabunny', () => {
    expect(notice('bundled into content/engine.js only; offscreen/offscreen.html loads it', bundles)).toEqual([]);
  });

  it('fails a named bundle without it, and a bundle with it that is not named', () => {
    expect(notice('bundled into content/engine.js and offscreen/offscreen.js', bundles)).toEqual([
      'THIRD-PARTY-NOTICES.txt names offscreen/offscreen.js, which has no Mediabunny code',
    ]);
    expect(notice('bundled into offscreen/offscreen.js', bundles)).toEqual([
      'THIRD-PARTY-NOTICES.txt names offscreen/offscreen.js, which has no Mediabunny code',
      'content/engine.js has Mediabunny code that THIRD-PARTY-NOTICES.txt does not name',
    ]);
  });

  it('matches the shipped notice against a store-like dist', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(new URL('../../static/THIRD-PARTY-NOTICES.txt', import.meta.url), 'utf8');
    expect(notice(text, bundles)).toEqual([]);
  });
});
