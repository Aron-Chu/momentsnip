/** Options is a normal extension tab. It never reads or targets a video tab. */
import { POWER, SETTINGS_KEY, type WorkerReplies } from '../shared/contracts';
import { SITE_LINKS } from '../shared/site';
import { handoffEditorUrl, readSettings } from '../shared/settings';
import { t } from '../shared/i18n';

const SAVED_MS = 2500;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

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
  setText(id, text);
  $(id).dataset.tone = tone;
}

function make(tag: string, text: string): HTMLElement {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

// --- "Work on all sites" --------------------------------------------------------

/** The switch, what it gives, the access behind it, and the controls that only matter with it. */
function reflectSwitch(on: boolean): void {
  const sw = $('all');
  // What the last click said no longer holds once the grant itself has changed.
  if (sw.ariaChecked !== String(on)) {
    setMsg('all-msg', '');
    // In plain view until it is agreed to; one press away after that (R5).
    $<HTMLDetailsElement>('details').open = !on;
  }
  sw.ariaChecked = String(on);
  $('passive').hidden = !on;
  setText('all-summary', t(on ? 'popupGrantOn' : 'popupGrantOff'));
  setText('all-hint', t(on ? 'popupAllSitesOn' : 'popupAllSitesAdds'));
}

/** This tab stays open while the grant or the shortcut changes elsewhere in Chrome. */
async function refresh(): Promise<void> {
  try {
    const on = await chrome.permissions.contains(POWER);
    if (!$('all').ariaBusy) reflectSwitch(on);
    const all = await chrome.commands.getAll();
    const show = (id: string, text: string, command: string): void =>
      $(id).replaceChildren(text, make('kbd', all.find((c) => c.name === command)?.shortcut || t('popupShortcutNone')));
    show('shortcut', t('popupShortcut', ''), 'clip-video');
  } catch {
    // Keep what is shown.
  }
}

async function toggleSwitch(): Promise<void> {
  const sw = $('all');
  if (sw.ariaBusy) return;
  sw.ariaBusy = 'true';
  setMsg('all-msg', '');
  const turnOn = sw.ariaChecked !== 'true';
  let done = false;
  try {
    // Called synchronously inside the click: Chrome only shows the prompt during a user gesture.
    done = await (turnOn ? chrome.permissions.request(POWER) : chrome.permissions.remove(POWER));
  } catch {
    // Chrome refused outright.
  }
  // The worker has caught up once it answers.
  await send({ type: 'pc/power-changed' });
  sw.ariaBusy = null;
  await refresh();
  // Refusing the prompt is a choice, not an error.
  if (!done) setMsg('all-msg', t(turnOn ? 'popupAllSitesDenied' : 'popupAllSitesOff'), turnOn ? '' : 'bad');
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

// --- Chrome's own pages ------------------------------------------------------------

/** A button that opens one of Chrome's pages, or names its address when Chrome will not. */
function opens(id: string, url: string, help: string): void {
  $(id).onclick = async () => {
    try {
      await chrome.tabs.create({ url });
    } catch {
      setMsg('tools-msg', t(help));
    }
  };
}

// --- how clipping looks and where it shows up (barView) ------------------------------

type View = { skip?: string[]; width?: number; detail?: boolean; hover?: boolean; quiet?: boolean; right?: boolean; mascot?: boolean; follow?: boolean };
/** The longest list kept, counted with one separator between entries. */
const MAX_SITES = 512;
/** Names of 1 to 63 letters, digits and inner dashes, with single dots between them. */
const HOST = /^((?!-)[a-z0-9-]{1,63}(?<!-)(\.(?=.)|$))+$/;

/** Says how a change went, next to its control. "Saved" goes away again. */
function say(control: HTMLElement, key: string, site = ''): void {
  const note = make('span', t(key, site));
  (control.id === 'except' ? $('siteMsg') : control.previousElementSibling!).replaceChildren(note);
  note.dataset.tone = key === 'viewSaved' ? 'ok' : 'bad';
  if (key === 'viewSaved') setTimeout(() => note.remove(), SAVED_MS);
}

function wireView(): void {
  const width = $<HTMLSelectElement>('width');
  const side = $<HTMLSelectElement>('side');
  const detail = $<HTMLInputElement>('detail');
  const hover = $<HTMLInputElement>('hover');
  const quiet = $<HTMLInputElement>('quiet');
  const mascot = $<HTMLInputElement>('mascot');
  const except = $<HTMLInputElement>('except');
  /** What the controls show, and what storage last reported. They differ only while a save runs. */
  let shown: View = {};
  let stored: View | undefined;
  let saving = 0;

  function show(view: View): void {
    const skip = Array.isArray(view.skip) ? view.skip : [];
    // Only a new list is drawn, so the focus stays on a button that is still there.
    if (String(skip) !== String(shown.skip)) {
      $('sites').replaceChildren(
        ...skip.map((site) => {
          const item = make('li', site);
          const remove = make('button', '\u00d7');
          remove.ariaLabel = t('siteRemove', site);
          remove.onclick = () => {
            void save(except, shown.skip!.filter((s) => s !== site));
            except.focus();
          };
          item.append(remove);
          return item;
        }),
      );
    }
    shown = { ...view, skip };
    width.value = `${view.width}`;
    width.value ||= '0'; // a width that is not offered
    detail.checked = !!view.detail;
    quiet.checked = !!view.quiet;
    mascot.checked = !!view.mascot;
    side.value = view.right ? 'right' : 'left';
    // Quiet mode remembers the hover choice, so turning it off cannot bring back a hidden button.
    // It has no mascot either, and remembers that choice too.
    hover.disabled = mascot.disabled = quiet.checked;
    hover.checked = !quiet.checked && view.hover !== false;
    side.disabled = !hover.checked;
    setText('hoverHint', t(quiet.checked ? 'quietOn' : hover.checked ? 'hoverActive' : 'hoverHint'));
  }

  /** Storage has the last word, for a change made here or in another tab. */
  async function load(): Promise<void> {
    try {
      stored = ((await chrome.storage.local.get('barView')).barView ?? {}) as View;
    } catch {
      // Keep what was read before.
    }
    for (const part of document.querySelectorAll<HTMLElement>('.view')) part.hidden = !stored;
    setMsg('viewMsg', stored ? '' : t('viewLoad'), 'bad');
    if (stored && !saving) show(stored);
  }

  // A preference change never requests more site access.
  async function save(control: HTMLElement, skip = shown.skip!): Promise<boolean> {
    const view: View = { width: +width.value, detail: detail.checked };
    if (control === hover ? !hover.checked : shown.hover === false) view.hover = false;
    if (skip.length) view.skip = skip;
    if (quiet.checked) view.quiet = true;
    if (side.value === 'right') view.right = true;
    if (mascot.checked) view.mascot = true;
    if (shown.follow === false) view.follow = false;
    show(view);
    saving++;
    let ok = true;
    await chrome.storage.local.set({ barView: view }).catch(() => (ok = false));
    saving--;
    await load();
    say(control, ok ? 'viewSaved' : 'viewError');
    return ok;
  }

  for (const control of [width, side, detail, hover, quiet, mascot]) control.onchange = () => void save(control);

  /** Adds what the field holds: domains, or addresses pasted whole. What is not added stays, to be corrected. */
  async function add(): Promise<void> {
    const text = except.value.trim();
    const sites = new Set(shown.skip);
    let wrong = text;
    // Paths go before the split: one can hold a comma.
    for (const raw of text.replace(/https?:\/\/(?=\S)/gi, ' ').replace(/[/?#]\S*/g, ' ').match(/[^,\s]+/g) ?? []) {
      let host = '';
      try {
        // Lower case, no port, and an international name the way location.hostname has it.
        if (!/@|:$/.test(raw)) host = new URL('https://' + raw).hostname.replace(/^www\.(?=.+\.)/, '');
      } catch {
        // Not an address.
      }
      // One word is a mistyped name, unless it came as a whole address (http://intranet/page).
      wrong = host.length < 254 && HOST.test(host) && (/\.|^localhost/i.test(raw) || text.includes('//' + raw)) ? '' : raw;
      if (wrong) break;
      sites.add(host);
    }
    const error = wrong ? 'siteError' : String([...sites]).length > MAX_SITES && 'siteFull';
    except.ariaInvalid = String(!!error);
    if (error) say(except, error, wrong);
    else if (text) {
      except.value = '';
      if (!(await save(except, [...sites]))) except.value = text;
    } else setText('siteMsg', '');
  }
  except.onchange = add;
  // Moving here from the field has already added what it held.
  $('siteAdd').onclick = () => {
    if (except.value) void add();
    except.focus();
  };

  chrome.storage.local.onChanged.addListener(load);
  void load();
}

// --- start ------------------------------------------------------------------------

async function start(): Promise<void> {
  // popup.html says lang="en" dir="ltr", which is what these strings are. Set both from the
  // catalog in use once a second one ships, not from Chrome's own language.
  for (const el of document.querySelectorAll<HTMLElement>('[data-i]')) el.textContent = t(el.dataset.i || el.id);
  // Chrome owns the list. Never read download history or retain a second copy.
  opens('downloads', 'chrome://downloads/', 'popupDownloadsHelp');
  opens('shortcut', 'chrome://extensions/shortcuts', 'popupShortcutHelp');
  // These only open a website in response to a click.
  for (const [id, url] of Object.entries(SITE_LINKS)) $<HTMLAnchorElement>('go-' + id).href = url;
  wireView();
  $('all').onclick = toggleSwitch;

  const status = await send<'pc/status'>({ type: 'pc/status' });
  await refresh();
  window.addEventListener('focus', refresh);
  // Closing Chrome's shortcut tab can reveal this one without a window focus event.
  document.addEventListener('visibilitychange', refresh);
  chrome.permissions.onAdded.addListener(refresh);
  chrome.permissions.onRemoved.addListener(refresh);
  if (__PC_HANDOFF__) wireUrl(status ? status.settings.handoffUrl : (await readSettings()).handoffUrl);
  document.body.dataset.ready = '';
}

export const ready: Promise<void> = start();
