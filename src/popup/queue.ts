/**
 * The list under the toolbar button, there while a tab still has saves (the worker sets it as the button's
 * popup). The page keeps the saves (src/engine/queue.ts); this only shows them and passes on what is pressed.
 */
import { QUEUE_PORT, type QueueAsk, type QueueRow, type QueueView } from '../shared/contracts';
import { t } from '../shared/i18n';
import { activate, badge } from '../background/activate';

const CLOSE_MS = 4000;
/** The tab the button was pressed in. The browser tests open this page in a tab of its own and name the other one. */
let tabId = Number(location.hash.slice(1));
const $ = (id: string): HTMLElement => document.getElementById(id)!;
const secs = (s: number): string => t('queueSeconds', String(Math.max(1, Math.round(s))));

const frames = new Map<string, QueueView>();
const lines = new Map<string, HTMLLIElement>();
const allRows = () => [...frames.values()].flatMap((v) => v.rows);
let gone = false;
let port: chrome.runtime.Port | undefined;

const ask = (m: QueueAsk): void => {
  try {
    port?.postMessage(m);
  } catch {
    // The page is gone; onDisconnect says so.
  }
};

/** "clip-my-stream-19m45s-20m15s.mp4" is "19:45–20:15" and "my stream": clips of one page differ only in their times. */
function parts(name: string): string[] {
  const [, title, from, to] = /^clip-(.+)-(\w+m[\d.]+s)-(\w+m[\d.]+s)\.\w+$/.exec(name) ?? [];
  const clock = (token: string): string => token.replace(/[hm]/g, ':').replace(/(\.\d)\d*s$|s$/, '$1');
  return from ? [`${clock(from)}\u2013${clock(to!)}`, title!.replaceAll('-', ' ')] : ['', name];
}

function status(r: QueueRow, first: boolean): string {
  switch (r.state) {
    case 'saving': return r.fraction > 0 ? Math.round(r.fraction * 100) + '%' : t('savingStart');
    case 'waiting': return t(gone ? 'queueStopped' : first ? 'queueNext' : 'queueWaiting');
    case 'saved': return t(r.confirmed ? 'queueSaved' : 'queueStarted');
    default: return t(r.error === 'network' ? 'queueNetwork' : r.error === 'refused' ? 'queueRefused' : 'queueFailed');
  }
}

function line(r: QueueRow): HTMLLIElement {
  let li = lines.get(r.id);
  if (!li) {
    li = document.createElement('li');
    li.innerHTML = '<b></b><div><span></span><small></small></div><button class="retry"></button><button class="off">✕</button>';
    const [retry, off] = li.querySelectorAll('button');
    retry!.textContent = t('actionRetry');
    retry!.onclick = () => ask({ do: 'retry', id: r.id });
    off!.onclick = () => ask({ do: 'remove', id: r.id });
    lines.set(r.id, li);
    $('rows').append(li);
  }
  return li;
}

function render(): void {
  const at = document.activeElement as HTMLElement;
  const rows = allRows();
  if (gone) for (const r of rows) if (r.state === 'saving') r.state = 'waiting';
  const count = (state: QueueRow['state']): number => rows.filter((r) => r.state === state).length;
  const saved = count('saved'), failed = count('failed'), open = count('waiting') + count('saving');
  const held = rows.some((r) => r.note);
  const next = rows.find((r) => r.state === 'waiting');
  for (const [id, li] of lines) if (!rows.some((r) => r.id === id)) (li.remove(), lines.delete(id));
  for (const r of rows) {
    const li = line(r);
    li.dataset.state = r.note ? 'held' : r.state;
    li.style.setProperty('--p', String(r.state === 'saving' ? r.fraction : 0));
    li.querySelector('b')!.textContent = secs(r.seconds);
    const name = li.querySelector('span')!;
    if (name.title !== r.name) {
      name.title = r.name;
      const [when, title] = parts(r.name);
      const b = document.createElement('b');
      b.textContent = when!;
      name.replaceChildren(...(when ? [b, ' '] : []), title!);
    }
    li.querySelector('small')!.textContent = [status(r, r === next), r.note].filter(Boolean).join('. ');
    const [retry, off] = li.querySelectorAll('button');
    retry!.hidden = gone || r.state !== 'failed';
    retry!.ariaLabel = `${t('actionRetry')}: ${r.name}`;
    off!.hidden = gone || (r.state === 'saved' && !r.note);
    off!.ariaLabel = off!.title = t(r.state === 'failed' || r.note ? 'queueRemove' : 'queueCancel', r.name);
  }
  const left = Math.max(0, ...[...frames.values()].map((v) => v.left ?? 0));
  const sure = rows.every((r) => r.state !== 'saved' || r.confirmed);
  const n = String(rows.length);
  const copying = rows.length > 1 ? t('queueHead', [String(saved + failed + 1), n]) : t('queueHeadOne');
  const keep = t('queueKeep') + (left ? ' ' + t('queueLeft', secs(left)) : '');
  // A clip that failed comes first, also while others are still being copied.
  const needs = failed > 1 ? t('queueNeeds', String(failed)) : t('queueNeedsOne');
  const [head, sub] =
    gone && open ? [t('queueGone'), t('queueGoneHint')]
    : failed ? [needs, open ? `${copying}. ${keep}` : t('queueNeedsHint')]
    : open ? [copying, keep]
    : held ? [t('queueHeld'), t('queueHeldHint')]
    : saved ? [t(sure ? 'queueDone' : 'queueDoneStarted'), t(sure ? 'queueDoneHint' : 'queueDoneStartedHint')]
    : [t('queueEmpty'), t('queueEmptyHint')];
  // Said again only when it changes.
  if (document.title !== head) document.title = $('head').textContent = head;
  $('sub').textContent = sub;
  $('clear').hidden = gone || open < 2;
  // Only with "Work on all sites" may Chrome's own list be asked where the file is.
  $('show').hidden = !saved || !chrome.downloads;
  // The pressed button went away with its row or state: the keyboard goes on from the first button below.
  if (!at.isConnected || at.hidden) $('clip').focus();
  if (!open && !failed) later();
}

let timer = 0;
/** Goes by itself once nothing is left to do, but never from under a pointer or the keyboard. */
function later(): void {
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    const rows = allRows();
    if (rows.some((r) => r.state !== 'saved' || r.note)) return;
    if (document.documentElement.matches(':hover') || document.querySelector(':focus-visible')) later();
    else close();
  }, CLOSE_MS);
}

$('clip').textContent = t('queueClip');
$('clip').onclick = async () => {
  const r = await activate(tabId);
  if (r.ok) return close();
  $('sub').textContent = r.error;
};
$('clear').textContent = t('queueClear');
$('clear').onclick = () => ask({ do: 'clear' });
$('show').textContent = t('queueShow');
$('show').onclick = async () => {
  const last = allRows().findLast((r) => r.state === 'saved')!;
  // Chrome may have added a number to the name: "clip (1).mp4".
  const filenameRegex = `[/\\\\]${last.name.replace(/\.\w+$/, '').replace(/[^\w ]/gu, '.')}( .\\d+.)?[.]mp4$`;
  const [item] = await chrome.downloads.search({ filenameRegex, orderBy: ['-startTime'], limit: 1 });
  if (item) chrome.downloads.show(item.id);
  else chrome.downloads.showDefaultFolder();
};

async function start(): Promise<void> {
  tabId ||= (await chrome.tabs.query({ active: true, currentWindow: true }))[0]!.id!;
  port = chrome.tabs.connect(tabId, { name: QUEUE_PORT });
  port.onMessage.addListener((v: QueueView) => {
    frames.set(v.from, v);
    render();
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    gone = true;
    render();
    // Nothing in the tab answers: the button goes back to clipping.
    void chrome.action.setPopup({ tabId, popup: '' }).catch(() => undefined);
    void badge(tabId);
  });
}
void start();
