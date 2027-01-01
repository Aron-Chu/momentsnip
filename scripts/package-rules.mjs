// Pure checks over built bundle text, used by scripts/validate-package.mjs and unit tested.

/**
 * R7: no network call except the clip's own media. Only these bundles read media (the HLS probe in the
 * picker, the engine, and the offscreen host's credential-free fetch it hands the engine), and only with fetch.
 */
export const MEDIA_READERS = {
  'content/picker.js': ['fetch'],
  'content/engine.js': ['fetch'],
  'offscreen/offscreen.js': ['fetch'],
};

const SINKS = [
  ['fetch', /\bfetch\b/g],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/g],
  ['WebSocket', /\bWebSocket\b/g],
  ['EventSource', /\bEventSource\b/g],
  ['sendBeacon', /\bsendBeacon\b/g],
  ['remote import', /\bimport\s*\(\s*["'`](?:https?|wss?):/g],
];

/**
 * Spec links inside Mediabunny's error messages, allowed only in the engine bundle, the one bundle
 * with Mediabunny. Read and judged safe: text only, never requested. Any other hard-coded remote origin fails.
 */
export const DOC_ORIGINS = ['aomediacodec.github.io', 'www.w3.org', 'www.webmproject.org'];
const DOC_ORIGIN_BUNDLES = ['content/engine.js'];

/** The website's short addresses (SITE_LINKS in src/shared/site.ts), allowed only in the popup script, where they are links. Never requested. */
export const SITE_ORIGINS = ['momentsnip.com'];
const SITE_ORIGIN_BUNDLES = ['popup/popup.js'];

const REMOTE_ORIGIN = /\b(?:https?|wss?):\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;

/** Problems with network sinks and remote origins in one bundle (`name` relative to the package root). */
export function networkProblems(name, text) {
  const out = [];
  const allowed = MEDIA_READERS[name] ?? [];
  for (const [label, re] of SINKS) {
    if (allowed.includes(label)) continue;
    const m = re.exec(text);
    re.lastIndex = 0;
    if (m) out.push(`${name}: network sink "${label}" outside the media-reading bundles (R7) at offset ${m.index}`);
  }
  for (const m of text.matchAll(REMOTE_ORIGIN)) {
    const host = m[1].toLowerCase();
    if (DOC_ORIGIN_BUNDLES.includes(name) && DOC_ORIGINS.includes(host)) continue;
    if (SITE_ORIGIN_BUNDLES.includes(name) && SITE_ORIGINS.includes(host)) continue;
    out.push(`${name}: hard-coded remote origin ${JSON.stringify(m[0])} (R7)`);
  }
  return out;
}

/** Hosts of `hosts` that do not appear as a string literal in `text`. */
export function missingHosts(text, hosts) {
  return hosts.filter((h) => !text.includes(JSON.stringify(h)) && !text.includes(`'${h}'`));
}

/** Remote-code patterns: any hit fails unless an ALLOW entry below matches it. */
const FORBIDDEN_CODE = [
  ['eval(', /(?<![.\w$])eval\s*\(/g],
  ['new Function(', /new\s+Function\s*\(/g],
  ['Function("...")', /(?<![.\w$])Function\s*\(\s*["'`]/g],
  ['string setTimeout/setInterval', /\bset(?:Timeout|Interval)\s*\(\s*["'`]/g],
  ['importScripts(', /\bimportScripts\s*\(/g],
  ['remote import()', /\bimport\s*\(\s*["'`]https?:/g],
  ['remote <script src>', /<script[^>]*\ssrc\s*=\s*["']?(?:https?:)?\/\//gi],
  ['WebAssembly compile/instantiate', /WebAssembly\s*\.\s*(?:instantiate|compile)\w*/g],
  ['new Worker(', /new\s+Worker\s*\(/g],
];
/** Patterns read and judged safe. `near` must match within 800 chars before the hit. */
const ALLOW = [
  {
    pattern: 'new Worker(',
    near: /Symbol\.for\(\s*["']mediabunny:workerUrl["']\s*\)/,
    reason:
      'Mediabunny 1.66.4 createWorker (src/misc.ts): starts a Worker from a blob: URL built from its own bundled ' +
      'function source (workerMain.toString()) or from a URL the embedder sets. No network code is loaded.',
  },
];
/** Reported for review, never fatal. */
const NOTE_CODE = [
  ['WebAssembly', /\bWebAssembly\b/g],
  ['Worker', /\bWorker\b/g],
];

/**
 * Every check over the built JS and HTML text. `files` maps names relative to the package root
 * (e.g. "sw.js", "content/picker.js") to their text. `e2e`: the e2e builds' Playwright hooks are
 * allowed. `storeHosts`: the store BLOCKED_HOSTS every host-checking bundle must carry (null: not a
 * store build). `dropped`: message keys the build left out of its catalog, which no bundle may still
 * read. Returns failures and review notes.
 */
export function validateBundles(files, { e2e = false, storeHosts = null, dropped = [] } = {}) {
  const problems = [];
  const notes = [];
  for (const [name, text] of Object.entries(files)) {
    for (const key of dropped) if (text.includes(`"${key}"`)) problems.push(`${name}: reads message "${key}", which this build leaves out`);
    if (/[#@]\s*sourceMappingURL=/.test(text)) problems.push(`${name}: sourceMappingURL comment`);
    for (const [label, re] of FORBIDDEN_CODE) {
      for (const m of text.matchAll(re)) {
        const before = text.slice(Math.max(0, m.index - 800), m.index);
        const ok = ALLOW.find((a) => a.pattern === label && a.near.test(before));
        if (ok) notes.push(`${name}: "${label}" allowed: ${ok.reason}`);
        else problems.push(`${name}: remote-code pattern "${label}" at offset ${m.index}: ${JSON.stringify(text.slice(m.index, m.index + 60))}`);
      }
    }
    problems.push(...networkProblems(name, text));
    for (const [label, re] of NOTE_CODE) {
      const n = [...text.matchAll(re)].length;
      if (n) notes.push(`${name}: mentions ${label} ${n}x (reviewed: not fatal)`);
    }
  }

  // Bundle boundaries (docs/ARCHITECTURE.md): what must never leak into a bundle.
  const boundaries = [
    ['sw.js', /attachShadow|createElement\(|document\./, 'DOM/UI code in the service worker'],
    ['content/picker.js', /mediabunny/i, 'Mediabunny in the picker (it loads only with the engine on first Save)'],
    ['content/boot.js', /mediabunny|createClipBar|\.clip\(/i, 'heavy code in the boot script'],
    // One copy of the engine: the offscreen document loads content/engine.js.
    ['offscreen/offscreen.js', /mediabunny/i, 'a second copy of the engine'],
  ];
  if (!e2e) {
    // The e2e builds' Playwright hooks: the worker's __pc global and open shadow roots.
    boundaries.push(['sw.js', /__pc\s*=/, 'the e2e __pc hook']);
    for (const f of ['content/picker.js', 'content/boot.js']) boundaries.push([f, /attachShadow\(\{mode:(?!"closed")/, 'a non-closed shadow root (e2e hatch)']);
  }
  for (const [f, re, what] of boundaries) {
    if (!(f in files)) problems.push(`missing bundle ${f}`);
    else if (re.test(files[f])) problems.push(`${f}: contains ${what}`);
  }

  // R8: the store build carries the whole store BLOCKED_HOSTS list into every bundle that checks hosts.
  if (storeHosts) {
    for (const f of ['sw.js', 'content/boot.js', 'content/picker.js']) {
      if (!(f in files)) continue; // reported above as a missing bundle
      const missing = missingHosts(files[f], storeHosts);
      if (missing.length) problems.push(`${f}: store build lacks blocked host(s) ${missing.join(', ')}`);
    }
  }
  return { problems, notes };
}

/** Text a store user can read must not name the unreleased editor hand-off or a loopback address. */
const NOT_STORE_TEXT = /tiltup|localhost|127\.0\.0\.1/i;

/** Problems in the store build's catalog (`catalog`: the shipped messages.json) and pages (name -> text). */
export function storeTextProblems(catalog, pages) {
  const out = [];
  for (const [key, v] of Object.entries(catalog)) {
    if (NOT_STORE_TEXT.test(v?.message ?? '')) out.push(`messages.json "${key}" names the editor hand-off or a loopback address`);
  }
  for (const [name, text] of Object.entries(pages)) {
    if (NOT_STORE_TEXT.test(text)) out.push(`${name} names the editor hand-off or a loopback address`);
  }
  return out;
}

/** THIRD-PARTY-NOTICES.txt must name exactly the bundles (`*.js` in `bundles`) that contain Mediabunny. */
export function noticeProblems(notice, bundles) {
  const named = new Set(notice.match(/\b[\w-]+(?:\/[\w-]+)*\.js\b/g) ?? []);
  const carry = Object.keys(bundles).filter((n) => n.endsWith('.js') && /mediabunny/i.test(bundles[n]));
  return [
    ...[...named].filter((n) => !carry.includes(n)).map((n) => `THIRD-PARTY-NOTICES.txt names ${n}, which has no Mediabunny code`),
    ...carry.filter((n) => !named.has(n)).map((n) => `${n} has Mediabunny code that THIRD-PARTY-NOTICES.txt does not name`),
  ];
}
