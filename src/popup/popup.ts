/**
 * Toolbar popup: "Clip a video on this page" and the sentence under it, the
 * "Work on all sites" switch, the shortcut, the links to the website and, only in
 * builds with the editor hand-off, Tiltup (the editor address, behind "Set up Tiltup").
 */
import { SETTINGS_KEY, type WorkerReplies } from '../shared/contracts';
import { SITE_LINKS } from '../shared/site';
import { handoffEditorUrl, readSettings } from '../shared/settings';
import { t } from '../shared/i18n';

const COMMAND = 'clip-video';
const POWER: chrome.permissions.Permissions = { origins: ['<all_urls>'], permissions: ['webRequest', 'downloads'] };
const SAVED_MS = 2500;
/** Pages Chrome never lets an extension script, whatever it is granted. */
const STORE_HOSTS = ['chromewebstore.google.com', 'microsoftedge.microsoft.com'];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** A page Momentsnip can't run on: the status says so and the switch never rewrites it. */
let restricted = false;

export function isRestrictedUrl(url: string | undefined): boolean {
  if (!url) return false; // unknown: let the worker try and report what happened
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return true;
  const host = u.hostname.toLowerCase();
  if (STORE_HOSTS.includes(host)) return true;
  return host === 'chrome.google.com' && u.pathname.startsWith('/webstore');
}

/** '' (clear) and http(s) URLs are valid; anything else is null. */
function parseHandoff(raw: string): string | null {
  const v = raw.trim();
  if (v === '') return '';
  if (v.length > 4096) return null;
  try {
    const u = new URL(v);
    if (u.username || u.password || u.search || u.hash) return null;
    return u.protocol === 'http:' || u.protocol === 'https:' ? v : null;
  } catch {
    return null;
  }
}

async function send<K extends keyof WorkerReplies>(
  msg: { type: K } & Record<string, unknown>,
): Promise<WorkerReplies[K] | undefined> {
  try {
    return (await chrome.runtime.sendMessage(msg)) as WorkerReplies[K] | undefined;
  } catch {
    return undefined;
  }
}

function setText(id: string, text: string): void {
  $(id).textContent = text;
}

function setMsg(id: string, text: string, tone: 'ok' | 'bad' | '' = ''): void {
  const el = $(id);
  el.textContent = text;
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

// --- primary ------------------------------------------------------------------

function wireClip(tabId: number | undefined): void {
  const btn = $<HTMLButtonElement>('clip');
  if (restricted || tabId === undefined) btn.setAttribute('aria-disabled', 'true');
  btn.addEventListener('click', async () => {
    if (btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('aria-busy') === 'true') return;
    btn.setAttribute('aria-busy', 'true');
    setMsg('status', t('popupFinding'));
    const r = await send<'pc/activate-tab'>({ type: 'pc/activate-tab', tabId });
    btn.removeAttribute('aria-busy');
    if (r?.ok) {
      window.close();
      return;
    }
    const status = $('status');
    status.textContent = r?.error || t('popupActivateFailed');
    status.dataset.tone = 'bad';
  });
}

// --- "Work on all sites" --------------------------------------------------------

/** The switch, its help (what it adds, or the access it holds and how to remove it) and the status under the button. */
function reflectSwitch(on: boolean): void {
  $('all').setAttribute('aria-checked', String(on));
  setText('all-hint', t(on ? 'popupAllSitesOn' : 'popupAllSitesAdds'));
  const status = $('status');
  if (!restricted && status.dataset.tone !== 'bad') status.textContent = t(on ? 'popupStatusAllSites' : 'popupStatusOnClick');
}

function wireSwitch(): void {
  const sw = $<HTMLButtonElement>('all');
  let busy = false;
  sw.addEventListener('click', () => {
    if (busy) return;
    busy = true;
    const turnOn = sw.getAttribute('aria-checked') !== 'true';
    setMsg('all-msg', '');
    // Called synchronously inside the click: Chrome only shows the prompt during a user gesture.
    const change = turnOn ? chrome.permissions.request(POWER) : chrome.permissions.remove(POWER);
    void change
      .catch(() => false)
      .then(async (done) => {
        const r = await send<'pc/power-changed'>({ type: 'pc/power-changed' });
        // The worker's answer is the truth; without it, assume only what Chrome confirmed.
        reflectSwitch(r ? r.allSites : turnOn === done);
        if (!done) setMsg('all-msg', t(turnOn ? 'popupAllSitesDenied' : 'popupAllSitesOff'), 'bad');
      })
      .finally(() => {
        busy = false;
      });
  });
}

// --- Tiltup (the editor address), only in builds with the hand-off ----------------

function wireUrl(initial: string): void {
  setText('make-title', t('popupMakeTitle'));
  setText('make-clear', t('popupMakeRemove'));
  setText('url-label', t('popupHandoffLabel'));
  setText('url-hint', t('popupHandoffHint'));
  const input = $<HTMLInputElement>('url');
  const form = $('make-form');
  const edit = $<HTMLButtonElement>('make-edit');
  const clear = $<HTMLButtonElement>('make-clear');
  // Reads as an example, not a saved value (an empty field means no hand-off button).
  input.placeholder = t('popupHandoffPlaceholder');
  input.value = initial;
  /** The address storage last confirmed. */
  let saved = initial;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Where Open Tiltup goes, and which of Set up / Edit / Done and Remove apply. */
  const show = (): void => {
    const url = handoffEditorUrl(saved);
    setText('make-dest', url ? t('popupMakeOn', url) : t('popupMakeOff'));
    clear.hidden = !url;
    edit.textContent = t(!form.hidden ? 'popupMakeDone' : url ? 'popupMakeEdit' : 'popupMakeSetUp');
    edit.setAttribute('aria-expanded', String(!form.hidden));
  };
  // Saves run one at a time, so each compares with what storage holds (change + blur on one edit
  // save once). Only the latest edit shows its result: an earlier save says nothing over it.
  let queue: Promise<void> = Promise.resolve();
  let edits = 0;
  /** A save succeeded while a later edit was queued: that edit shows the confirmation. */
  let unconfirmed = false;
  const confirmSaved = (): void => {
    unconfirmed = false;
    show();
    setMsg('url-msg', t(saved ? 'popupHandoffSaved' : 'popupMakeRemoved'), 'ok');
    timer = setTimeout(() => setMsg('url-msg', ''), SAVED_MS);
  };

  const save = async (edit: number): Promise<void> => {
    const value = parseHandoff(input.value);
    clearTimeout(timer);
    if (value === null) {
      input.setAttribute('aria-invalid', 'true');
      setMsg('url-msg', t('popupHandoffInvalidHttp'), 'bad');
      return;
    }
    input.removeAttribute('aria-invalid');
    if (value === saved) {
      if (unconfirmed && edit === edits) confirmSaved();
      else if ($('url-msg').dataset.tone === 'bad') setMsg('url-msg', '');
      return;
    }
    try {
      await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...(await readSettings()), handoffUrl: value } });
    } catch {
      if (edit === edits) setMsg('url-msg', t('popupHandoffSaveFailed'), 'bad');
      return;
    }
    saved = value;
    if (edit !== edits) unconfirmed = true;
    else confirmSaved();
  };
  const commit = (): void => {
    const edit = ++edits;
    queue = queue.then(() => save(edit)).catch(() => undefined);
  };

  input.addEventListener('change', commit);
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit();
  });
  // A field that is wrong stays open whatever the button says, so its message stays next to it.
  edit.addEventListener('click', () => {
    form.hidden = !form.hidden && input.getAttribute('aria-invalid') !== 'true';
    show();
    if (!form.hidden) input.focus();
  });
  clear.addEventListener('click', () => {
    input.value = '';
    commit();
    edit.focus(); // Remove hides itself once the address is gone
  });
  show();
}

// --- shortcut ---------------------------------------------------------------------

async function showShortcut(): Promise<void> {
  let keys = '';
  try {
    keys = (await chrome.commands.getAll()).find((c) => c.name === COMMAND)?.shortcut ?? '';
  } catch {
    // Reported as "no shortcut".
  }
  setText('shortcut', keys ? t('popupShortcut', keys) : t('popupShortcutNone'));
}

// --- links to the website ----------------------------------------------------------

/** Help, Privacy and Report a problem. Each opens in a new tab (target in popup.html), which needs no permission. */
function showLinks(): void {
  for (const [id, key] of [['help', 'popupLinkHelp'], ['privacy', 'popupLinkPrivacy'], ['report', 'popupLinkReport']] as const) {
    const a = $<HTMLAnchorElement>(`go-${id}`);
    a.href = SITE_LINKS[id];
    a.textContent = t(key);
  }
}

// --- start ------------------------------------------------------------------------

function applyLocale(): void {
  const root = document.documentElement;
  try {
    root.lang = chrome.i18n.getUILanguage() || 'en';
    root.dir = chrome.i18n.getMessage('@@bidi_dir') === 'rtl' ? 'rtl' : 'ltr';
  } catch {
    // Keep the defaults from popup.html.
  }
}

async function start(): Promise<void> {
  applyLocale();
  setText('title', t('popupTitle'));
  setText('clip', t('popupClipButton'));
  setText('all-label', t('popupAllSites'));
  setText('rights', t('rightsLine'));
  setText('privacy', t('privacyLine'));
  showLinks();

  const [tabs, status] = await Promise.all([
    chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [] as chrome.tabs.Tab[]),
    send<'pc/status'>({ type: 'pc/status' }),
  ]);
  const tab = tabs[0];
  restricted = isRestrictedUrl(tab?.url || tab?.pendingUrl);
  if (restricted) setText('status', t('popupRestricted'));

  wireClip(tab?.id);
  reflectSwitch(status?.allSites ?? false);
  wireSwitch();
  if (__PC_HANDOFF__) wireUrl(status ? status.settings.handoffUrl : (await readSettings()).handoffUrl);
  await showShortcut();
  document.body.dataset.ready = '';
}

export const ready: Promise<void> = start();
