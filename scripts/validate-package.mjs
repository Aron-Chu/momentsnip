// Store package checks for dist/<target> (default store). Exits 1 with a readable list on any failure.
//   node scripts/validate-package.mjs [--target=store] [--dir=<path>]
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HANDOFF_MESSAGES, STORE_BLOCKED_HOSTS, handoffFor } from './build-config.mjs';
import { noticeProblems, storeTextProblems, validateBundles } from './package-rules.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const opt = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const target = opt('target') ?? 'store';
const dist = opt('dir') ?? join(root, 'dist', target);

const ALLOWED = {
  permissions: ['activeTab', 'scripting', 'storage', 'contextMenus', 'offscreen'],
  optional_permissions: ['webRequest', 'downloads'],
  optional_host_permissions: ['<all_urls>'],
};
const FORBIDDEN_KEYS = ['host_permissions', 'content_scripts', 'web_accessible_resources', 'externally_connectable', 'content_security_policy'];

const problems = [];
const notes = [];
const fail = (msg) => problems.push(msg);

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}
const rel = (p) => relative(dist, p).split(sep).join('/');

function pngSize(buf) {
  const sig = '89504e470d0a1a0a';
  if (buf.length < 24 || buf.subarray(0, 8).toString('hex') !== sig || buf.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

function sameSet(a, b) {
  return Array.isArray(a) && a.length === b.length && new Set(a).size === a.length && b.every((x) => a.includes(x));
}

function collectMsgKeys(value, out = new Set()) {
  if (typeof value === 'string') for (const m of value.matchAll(/__MSG_(\w+)__/g)) out.add(m[1]);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectMsgKeys(v, out);
  return out;
}

if (!existsSync(join(dist, 'manifest.json'))) {
  console.error(`no manifest.json in ${dist}; build it first: node scripts/build.mjs --target=${target}`);
  process.exit(1);
}
const files = await walk(dist);
const manifest = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
// Only the store build is named without its target.
const store = !/\(/.test(String(manifest.name));
let catalog = null;

// Manifest shape and permissions
if (manifest.manifest_version !== 3) fail('manifest_version must be 3');
if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version))) fail(`version "${manifest.version}" is not x.y.z`);
for (const [key, allowed] of Object.entries(ALLOWED)) {
  if (!sameSet(manifest[key], allowed)) fail(`${key} must be exactly [${allowed.join(', ')}], found ${JSON.stringify(manifest[key])}`);
}
for (const key of FORBIDDEN_KEYS) if (key in manifest) fail(`manifest must not declare "${key}"`);

// Files the manifest points at
if (!manifest.action || 'default_popup' in manifest.action) fail('toolbar action must route directly to the worker');
if (manifest.options_ui?.page !== 'popup/popup.html' || manifest.options_ui.open_in_tab !== true) {
  fail('settings must open in a separate extension tab');
}
const referenced = [manifest.background?.service_worker, manifest.options_ui?.page].filter(Boolean);
for (const f of referenced) if (!existsSync(join(dist, f))) fail(`manifest references missing file ${f}`);

// Icons: exact pixel sizes
const iconSets = [['icons', manifest.icons], ['action.default_icon', manifest.action?.default_icon]];
if (!manifest.icons) fail('manifest has no icons');
for (const [where, set] of iconSets) {
  for (const [size, path] of Object.entries(set ?? {})) {
    const full = join(dist, path);
    if (!existsSync(full)) {
      fail(`${where}.${size}: missing ${path}`);
      continue;
    }
    const dim = pngSize(await readFile(full));
    if (!dim) fail(`${where}.${size}: ${path} is not a PNG`);
    else if (dim.w !== Number(size) || dim.h !== Number(size)) fail(`${where}.${size}: ${path} is ${dim.w}x${dim.h}, expected ${size}x${size}`);
  }
}

// Locales
if (!manifest.default_locale) fail('default_locale is missing');
const locale = manifest.default_locale ?? 'en';
const catalogPath = join(dist, '_locales', locale, 'messages.json');
const used = collectMsgKeys(manifest);
if (!existsSync(catalogPath)) {
  fail(`_locales/${locale}/messages.json is missing (owned by the shared-helpers engineer); cannot check ${used.size} __MSG_ key(s)`);
} else {
  try {
    catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  } catch (e) {
    fail(`_locales/${locale}/messages.json is not valid JSON: ${e.message}`);
  }
  if (catalog) {
    // Chrome message names are case-insensitive.
    const have = new Set(Object.keys(catalog).map((k) => k.toLowerCase()));
    for (const key of used) if (!have.has(key.toLowerCase())) fail(`__MSG_${key}__ has no entry in _locales/${locale}/messages.json`);
    for (const [k, v] of Object.entries(catalog)) if (typeof v?.message !== 'string') fail(`messages.json "${k}" has no string "message"`);
  }
}

// Forbidden files
for (const f of files.map(rel)) {
  const base = f.split('/').pop() ?? '';
  if (f.endsWith('.map')) fail(`source map shipped: ${f}`);
  if (base.startsWith('.env')) fail(`env file shipped: ${f}`);
  if (/(^|\/)(node_modules|tests?|spike)\//.test(f)) fail(`dev folder shipped: ${f}`);
}

// Code scan, bundle boundaries and store blocked hosts over all our JS and HTML, the Mediabunny engine bundle included.
const bundles = {};
for (const file of files.filter((f) => /\.(m?js|html)$/.test(f))) bundles[rel(file)] = await readFile(file, 'utf8');
const scan = validateBundles(bundles, {
  e2e: /^Momentsnip \(e2e/.test(String(manifest.name)),
  storeHosts: store ? STORE_BLOCKED_HOSTS : null,
  dropped: handoffFor(target) ? [] : HANDOFF_MESSAGES,
});
problems.push(...scan.problems);
if (store) {
  const pages = Object.fromEntries(Object.entries(bundles).filter(([name]) => name.endsWith('.html')));
  problems.push(...storeTextProblems(catalog ?? {}, pages));
}
// Include the repository's own license and attribution in the standalone archive.
for (const name of ['LICENSE', 'NOTICE']) {
  const source = await readFile(join(root, name));
  const copy = join(dist, name);
  if (!existsSync(copy)) fail(name + ' is missing');
  else if (!source.equals(await readFile(copy))) fail(name + ' differs from the repository copy');
}
// The notice names the bundles that really carry the bundled library.
const noticeFile = join(dist, 'THIRD-PARTY-NOTICES.txt');
if (!existsSync(noticeFile)) fail('THIRD-PARTY-NOTICES.txt is missing');
else problems.push(...noticeProblems(await readFile(noticeFile, 'utf8'), bundles));
notes.push(...scan.notes);

console.log(`validate-package: ${dist} (${files.length} files)`);
for (const n of [...new Set(notes)]) console.log(`  note  ${n}`);
if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const p of problems) console.error(`  FAIL  ${p}`);
  process.exit(1);
}
console.log('\npackage OK');
