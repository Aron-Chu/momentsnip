// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueRow, QueueView } from '../../src/shared/contracts';
import { t } from '../../src/shared/i18n';

const html = readFileSync('src/popup/queue.html', 'utf8').replace(/^[\s\S]*<body>|<\/body>[\s\S]*$/g, '');
let hear!: (v: QueueView) => void;
let leave!: () => void;
let post: ReturnType<typeof vi.fn>;
let chrome: any;
const $ = (id: string) => document.getElementById(id)!;
const row = (over: Partial<QueueRow> = {}): QueueRow => ({ id: 'x1', name: 'one.mp4', seconds: 8, state: 'saving', fraction: .4, ...over });
const show = (rows: QueueRow[], left?: number, from = 'x') => hear({ from, rows, ...(left && { left }) });
const text = () => [...document.querySelectorAll('li')].map((li) => li.querySelector('small')!.textContent);

async function open(over: object = {}) {
  vi.resetModules();
  document.body.innerHTML = html;
  post = vi.fn();
  chrome = {
    runtime: { lastError: undefined },
    tabs: {
      query: vi.fn(async () => [{ id: 7 }]),
      connect: vi.fn(() => ({ postMessage: post, onMessage: { addListener: (f: typeof hear) => (hear = f) }, onDisconnect: { addListener: (f: typeof leave) => (leave = f) } })),
      sendMessage: vi.fn(async () => ({ videos: 1, tooSmall: 0, handled: true })),
      get: vi.fn(async () => ({ id: 7, url: 'https://site.test/' })),
    },
    scripting: { executeScript: vi.fn(async () => [{ frameId: 0 }]) },
    action: { setPopup: vi.fn(async () => {}), setBadgeText: vi.fn(async () => {}), setTitle: vi.fn(async () => {}), getBadgeText: vi.fn(async () => '2') },
    ...over,
  };
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('close', vi.fn());
  await import('../../src/popup/queue');
  await vi.advanceTimersByTimeAsync(0);
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the list under the toolbar button', () => {

  it('says how far it is, what to leave alone and how long it takes', async () => {
    await open();
    expect(chrome.tabs.connect).toHaveBeenCalledWith(7, { name: 'pc-queue' });
    show([row({ state: 'saved', fraction: 1 }), row({ id: 'x2', name: 'two.mp4' }), row({ id: 'x3', state: 'waiting', fraction: 0 }), row({ id: 'x4', state: 'waiting', fraction: 0 })], 12.4);
    expect($('head').textContent).toBe(t('queueHead', ['2', '4']));
    expect($('sub').textContent).toBe(`${t('queueKeep')} ${t('queueLeft', t('queueSeconds', '12'))}`);
    expect(text()).toEqual([t('queueStarted'), '40%', t('queueNext'), t('queueWaiting')]);
    expect($('clear').hidden).toBe(false);
    expect($('show').hidden).toBe(true);
  });

  it('clips of one page are told apart by their times; the whole name stays at hand', async () => {
    await open();
    show([
      row({ name: 'clip-my-stream-19m45s-20m15s.mp4' }),
      row({ id: 'x2', name: 'clip-a-b-1h02m03.500s-1h02m33s.mp4' }),
      row({ id: 'x3', name: 'photo.mp4' }),
    ]);
    const names = [...document.querySelectorAll<HTMLElement>('li span')];
    expect(names.map((n) => n.textContent)).toEqual(['19:45\u201320:15 my stream', '1:02:03.5\u20131:02:33 a b', 'photo.mp4']);
    expect(names[0]!.title).toBe('clip-my-stream-19m45s-20m15s.mp4');
  });

  it('a clip that failed comes first, also while others are still being copied', async () => {
    await open();
    show([row({ state: 'failed', error: 'network', name: 'one.mp4' }), row({ id: 'x2' }), row({ id: 'x3', state: 'waiting' })]);
    expect($('head').textContent).toBe(t('queueNeedsOne'));
    expect($('sub').textContent).toBe(`${t('queueHead', ['2', '3'])}. ${t('queueKeep')}`);
    expect(document.querySelector('.retry')!.getAttribute('aria-label')).toBe(`${t('actionRetry')}: one.mp4`);
  });

  it('a note about a saved file stays until it is removed, and the list with it', async () => {
    await open();
    show([row({ state: 'saved', fraction: 1, note: '1 s stays hidden' }), row({ id: 'x2', state: 'saved' })]);
    expect($('head').textContent).toBe(t('queueHeld'));
    expect($('sub').textContent).toBe(t('queueHeldHint'));
    expect(text()).toEqual([`${t('queueStarted')}. 1 s stays hidden`, t('queueStarted')]);
    const [off, other] = document.querySelectorAll<HTMLElement>('.off');
    expect([off!.hidden, other!.hidden]).toEqual([false, true]);
    expect(off!.getAttribute('aria-label')).toBe(t('queueRemove', 'one.mp4'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(close).not.toHaveBeenCalled();
    off!.click();
    expect(post).toHaveBeenCalledWith({ do: 'remove', id: 'x1' });
  });

  it('the keyboard keeps its place when a row or its button goes, and the title says what the heading says', async () => {
    await open();
    show([row({ state: 'failed', error: 'network' }), row({ id: 'x2', state: 'failed', error: 'network' })]);
    expect(document.title).toBe($('head').textContent);
    const [first, second] = document.querySelectorAll<HTMLElement>('.retry');
    first!.focus();
    show([row({ state: 'waiting' }), row({ id: 'x2', state: 'failed', error: 'network' })]);
    expect(document.activeElement).toBe($('clip'));
    second!.focus();
    show([row({ state: 'waiting' })]);
    expect(document.activeElement).toBe($('clip'));
    expect(document.title).toBe($('head').textContent);
  });

  it('passes on what is pressed', async () => {
    await open();
    show([row(), row({ id: 'x2', state: 'failed', error: 'network' })]);
    const [run, bad] = document.querySelectorAll('li');
    expect(run!.querySelector<HTMLElement>('.retry')!.hidden).toBe(true);
    run!.querySelector<HTMLElement>('.off')!.click();
    bad!.querySelector<HTMLElement>('.retry')!.click();
    bad!.querySelector<HTMLElement>('.off')!.click();
    $('clear').click();
    expect(post.mock.calls.map(([m]) => m)).toEqual([{ do: 'remove', id: 'x1' }, { do: 'retry', id: 'x2' }, { do: 'remove', id: 'x2' }, { do: 'clear' }]);
    expect(run!.querySelector('.off')!.getAttribute('aria-label')).toBe(t('queueCancel', 'one.mp4'));
  });

  it('a name from the page is text, never markup', async () => {
    await open();
    show([row({ name: '<img src=x onerror=1>.mp4' })]);
    expect(document.querySelector('li img')).toBeNull();
    expect(document.querySelector('li span')!.textContent).toContain('<img');
  });

  it('goes by itself when everything is saved, not while a failure waits', async () => {
    await open();
    show([row({ state: 'saved', confirmed: true })]);
    expect($('head').textContent).toBe(t('queueDone'));
    await vi.advanceTimersByTimeAsync(3900);
    expect(close).not.toHaveBeenCalled();
    show([row({ state: 'saved', confirmed: true }), row({ id: 'x2', state: 'failed' })]);
    await vi.advanceTimersByTimeAsync(9000);
    expect(close).not.toHaveBeenCalled();
    expect($('head').textContent).toBe(t('queueNeedsOne'));
    show([row({ state: 'saved', confirmed: true })]);
    await vi.advanceTimersByTimeAsync(4100);
    expect(close).toHaveBeenCalled();
  });

  it('says what stopped when the page goes, and gives the button back', async () => {
    await open();
    show([row(), row({ id: 'x2', state: 'waiting' })]);
    leave();
    expect($('head').textContent).toBe(t('queueGone'));
    expect(text()).toEqual([t('queueStopped'), t('queueStopped')]);
    expect([...document.querySelectorAll<HTMLElement>('li button')].every((b) => b.hidden)).toBe(true);
    expect(chrome.action.setPopup).toHaveBeenCalledWith({ tabId: 7, popup: '' });
    expect(chrome.action.setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: '' });
  });

  it('puts the frames of a page together', async () => {
    await open();
    show([row()], 5, 'a');
    show([row({ id: 'y1' })], 9, 'b');
    expect(document.querySelectorAll('li')).toHaveLength(2);
    show([], undefined, 'a');
    expect(document.querySelectorAll('li')).toHaveLength(1);
  });

  it('"Clip another video" starts the picker in the same tab and leaves the count', async () => {
    await open();
    show([row()]);
    $('clip').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 7, allFrames: true } }));
    expect(chrome.action.setBadgeText).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it('finds the last file only when Chrome lets it look', async () => {
    const downloads = { search: vi.fn(async () => [{ id: 31 }]), show: vi.fn(), showDefaultFolder: vi.fn() };
    await open({ downloads });
    show([row({ state: 'saved', name: 'a (b).mp4' })]);
    expect($('show').hidden).toBe(false);
    $('show').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(downloads.search).toHaveBeenCalledWith({ filenameRegex: expect.any(String), orderBy: ['-startTime'], limit: 1 });
    // Only this file, or the same name with Chrome's number, never one that has the name inside its own.
    const pattern = new RegExp((downloads.search.mock.calls as any)[0][0].filenameRegex);
    expect(['C:\\Downloads\\a (b).mp4', '/home/x/a (b) (2).mp4'].every((f) => pattern.test(f))).toBe(true);
    expect(['/home/x/my a (b).mp4', '/home/x/a (b) old.mp4', '/home/a (b).mp4/other.mp4'].some((f) => pattern.test(f))).toBe(false);
    // A page can start a download with the same name as the clip: never point at its program.
    expect(['C:\\Downloads\\a (b).exe', '/home/x/a (b) (2).html', '/home/x/a (b).mp4.exe'].some((f) => pattern.test(f))).toBe(false);
    expect(downloads.show).toHaveBeenCalledWith(31);
  });
});
