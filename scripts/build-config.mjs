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
 * messages. Only the dev build has it; the e2e builds test what the store ships.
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
/** popup.html without the comments that are for its readers here. */
export function dropComments(html) {
  return html.replace(/^[ \t]*<!--[^>]*-->\r?\n|<!--[^>]*-->/gm, '');
}
/** The same page in fewer bytes: no indentation between elements, and quotes only where a value needs them. */
export function leanPage(html) {
  return html.replace(/>\s*\r?\n\s*</g, '><')
    .replace(/<[a-z][^>]*>/g, (tag) => tag.replace(/="([\w.#/-]+)"(?=[ >])/g, '=$1'));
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
  ['src/popup/queue.ts', 'popup/queue.js', 'iife'],
];
/** source -> destination (relative to dist/<target>), copied as is. */
export const STATIC = [
  ['static', '.'],
  ['LICENSE', 'LICENSE'],
  ['NOTICE', 'NOTICE'],
  ['src/popup/popup.html', 'popup/popup.html'],
  ['src/popup/popup.css', 'popup/popup.css'],
  ['src/popup/bar.css', 'popup/bar.css'],
  ['src/popup/bar.webp', 'popup/bar.webp'],
  ['src/popup/bar-picture.txt', 'popup/bar-picture.txt'],
  ['src/popup/queue.html', 'popup/queue.html'],
  ['src/popup/queue.css', 'popup/queue.css'],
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
// Raised once by the owner, 22 Dec 2026, for the stage-1 fast-copy fixes: sw 7 -> 7.1 KB (7236 B measured),
// picker 31.5 -> 32 KB (32692 B measured).
// Raised by the owner, 24 Dec 2026, for the picture strip in every build: picker 32 -> 39 KB (38,355 B measured).
export const BUDGETS = [
  ['service worker', ['sw.js'], 7.3 * KB],
  ['boot (all sites)', ['content/boot.js'], 3 * KB],
  ['picker + bar', ['content/picker.js'], 39 * KB],
  ['engine', ['content/engine.js'], 150 * KB],
  // The extension-context fast copy ("Work on all sites") loads content/engine.js; this is only its host.
  ['offscreen host', ['offscreen/offscreen.js', 'offscreen/offscreen.html'], 1 * KB],
  ['popup JS+CSS+HTML', ['popup/popup.js', 'popup/popup.css', 'popup/popup.html'], 4.9 * KB], // 28 Dec 2026: designed lists for the dropdowns. For the owner to confirm before a store upload.
  // New in 0.1.13: opened only from the toolbar button while a tab still has saves.
  ['list of saves', ['popup/queue.js', 'popup/queue.css', 'popup/queue.html'], 4 * KB],
  // 0.1.40: the settings page draws the bar as it is set. 10 KB of it is one still, loaded there and nowhere else.
  ['live clip bar', ['popup/bar.css', 'popup/bar.webp'], 12 * KB],
];

/**
 * Names only the bar's own code reads: shortened in content/picker.js. None is a message field, a storage key, part of
 * the engine's interface or a name of the browser's; tests/unit/build-config.test.ts checks that.
 */
export const PICKER_FIELDS = [
  'minClip', 'maxFastClip', 'defaultClip', 'minVideoWidth', 'minVideoHeight', 'stepFine', 'stepCoarse', 'stepPage',
  'tenths', 'forceHours', 'downX', 'downAt', 'grabDx', 'chipBg', 'chipText', 'onAction', 'windowEnd', 'windowStart',
  'zoomTo', 'reducedMotion', 'railMap', 'setRange', 'setOver', 'setLive', 'setEngaged', 'setLocked', 'setLit', 'setPalette',
  'maxClip', 'onRangeChange', 'onSeek', 'onSave', 'onPlaySelection', 'onCancel', 'onClose', 'onFrameSeek', 'modeDetail',
  'onHeight', 'playhead', 'limits', 'zoomed', 'setHover', 'covered', 'players', 'checkingSource', 'baseUrl', 'getEngine', 'extClip', 'saveBlob', 'pageTitle', 'fetchText', 'newOk', 'behindOk', 'joinOk', 'pictureOk',
  'eligible', 'chapter', 'wash', 'kick', 'needle', 'playback', 'precise', 'finalUrl', 'scene', 'bracket',
  'onClick', 'onFrame', 'slide', 'playingSelection', 'openHandoff', 'primary', 'destroy', 'actions',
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
