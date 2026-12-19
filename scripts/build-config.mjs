// What each build target bakes in, what the build emits, and the size budgets. Pure, so unit tests,
// size-budget and validate-package read the same values scripts/build.mjs uses (importing build.mjs
// would run a build).

export const TARGETS = ['dev', 'store', 'e2e', 'e2e-power'];

/** Requirement R8. Suffix match on hostname. The owner decides what ships; see docs/REQUIREMENTS.md. */
export const STORE_BLOCKED_HOSTS = ['youtube.com', 'youtube-nocookie.com', 'youtu.be', 'googlevideo.com'];

export function blockedHostsFor(target) {
  return target === 'store' ? STORE_BLOCKED_HOSTS : target.startsWith('e2e') ? ['blocked.localhost'] : [];
}

/**
 * The editor hand-off (Tiltup): the popup's address group, Open Tiltup after a save and their
 * messages. Only the dev build has it until Tiltup is open; the e2e builds test what the store ships.
 */
export function handoffFor(target) {
  return target === 'dev';
}
/** Messages only the hand-off reads: left out of the shipped catalog of a build without it. */
export const HANDOFF_MESSAGES = [
  'toastSavedHandoff', 'toastStartedHandoff', 'actionOpenHandoff',
  'popupMakeTitle', 'popupMakeOff', 'popupMakeOn', 'popupMakeSetUp', 'popupMakeEdit', 'popupMakeDone', 'popupMakeRemove', 'popupMakeRemoved',
  'popupHandoffLabel', 'popupHandoffHint', 'popupHandoffPlaceholder', 'popupHandoffSaved', 'popupHandoffInvalidHttp', 'popupHandoffSaveFailed',
];
/** popup.html or popup.css without the hand-off: drops what sits between `handoff` and `/handoff` comments. */
export function dropHandoff(text) {
  return text.replace(/[ \t]*(?:<!-- handoff -->[\s\S]*?<!-- \/handoff -->|\/\* handoff \*\/[\s\S]*?\/\* \/handoff \*\/)\r?\n?/g, '');
}

/** entry -> output file (relative to dist/<target>), format */
export const ENTRIES = [
  // Chrome loads this as a module, but no script imports it. Drop the unit-test exports.
  ['src/background/sw.ts', 'sw.js', 'iife'],
  ['src/content/boot.ts', 'content/boot.js', 'iife'],
  ['src/content/picker.ts', 'content/picker.js', 'iife'],
  ['src/engine/engine-content.ts', 'content/engine.js', 'iife'],
  ['src/offscreen/offscreen.ts', 'offscreen/offscreen.js', 'iife'],
  ['src/popup/popup.ts', 'popup/popup.js', 'iife'],
];
/** source -> destination (relative to dist/<target>), copied as is. */
export const STATIC = [
  ['static', '.'],
  ['LICENSE', 'LICENSE'],
  ['NOTICE', 'NOTICE'],
  ['src/popup/popup.html', 'popup/popup.html'],
  ['src/popup/popup.css', 'popup/popup.css'],
  ['src/offscreen/offscreen.html', 'offscreen/offscreen.html'],
];
/** Files under STATIC sources that are not shipped. icon.svg is only the source of the PNG icons (make-icons.mjs). */
export const STATIC_SKIP = ['static/icons/icon.svg'];

const KB = 1024;
/**
 * Gzip size budgets from docs/REQUIREMENTS.md section 7, checked by scripts/size-budget.mjs.
 * [label, files (gzipped separately, summed), limit in bytes]. Every emitted .js and .html needs a row.
 */
// Limits sit about 5 % above the measured store build (9 Dec 2026): sw 6.5, boot 2.6, picker 29.6,
// engine 142.7, offscreen host 0.9, popup 3.8 KB gzip -9. Lower them as the code shrinks; never raise one to pass.
export const BUDGETS = [
  ['service worker', ['sw.js'], 7 * KB],
  ['boot (all sites)', ['content/boot.js'], 3 * KB],
  ['picker + bar', ['content/picker.js'], 31.5 * KB],
  ['engine', ['content/engine.js'], 150 * KB],
  // The extension-context fast copy ("Work on all sites") loads content/engine.js; this is only its host.
  ['offscreen host', ['offscreen/offscreen.js', 'offscreen/offscreen.html'], 1 * KB],
  ['popup JS+CSS+HTML', ['popup/popup.js', 'popup/popup.css', 'popup/popup.html'], 4.5 * KB],
];

/** esbuild `define` for a target (see the declarations at the top of src/shared/contracts.ts). */
export function defineFor(target) {
  return {
    __PC_TARGET__: JSON.stringify(target),
    __PC_BLOCKED_HOSTS__: JSON.stringify(blockedHostsFor(target)),
    __PC_E2E__: JSON.stringify(target.startsWith('e2e')),
    __PC_HANDOFF__: JSON.stringify(handoffFor(target)),
  };
}
