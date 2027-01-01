// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_KEY } from '../../src/shared/contracts';
import { SITE_LINKS } from '../../src/shared/site';
import { t } from '../../src/shared/i18n';

import { handoffEditorUrl } from '../../src/shared/settings';

it('builds a clean editor address from a previously synced base', () => {
  expect(handoffEditorUrl('https://user:pass@site.test/base/?q=1#old')).toBe('https://site.test/base/editor#snip');
});

const template = readFileSync(join(import.meta.dirname, '../../src/popup/popup.html'), 'utf8');
const { dropComments } = (await import(pathToFileURL(join(import.meta.dirname, '../../scripts/build-config.mjs')).href)) as {
  dropComments(html: string): string;
};
const HTML = dropComments(__PC_HANDOFF__ ? template : template.replace(/<!-- handoff -->[\s\S]*?<!-- \/handoff -->/, ''));

interface Opts {
  allSites?: boolean;
  grant?: boolean;
  handoffUrl?: string;
  shortcut?: string;
  /** The worker does not answer pc/status, so the popup reads storage itself. */
  noWorker?: boolean;
  /** Stored as-is, bypassing the popup's own check. */
  rawHandoff?: unknown;
  /** What is stored for the clip bar before the page opens. */
  barView?: Record<string, unknown>;
}

function makeChrome(o: Opts = {}) {
  const handoffUrl = 'rawHandoff' in o ? o.rawHandoff : (o.handoffUrl ?? '');
  const state = {
    allSites: o.allSites ?? false,
    sync: { [SETTINGS_KEY]: { handoffUrl } } as Record<string, any>,
    local: (o.barView ? { barView: o.barView } : {}) as Record<string, any>,
  };
  /** Chrome tells every page about a change, the one that made it included. */
  const listeners = { local: [] as ((c: object) => void)[], grant: [] as (() => void)[] };
  const store = (v: Record<string, unknown>) => {
    Object.assign(state.local, structuredClone(v));
    for (const f of listeners.local) f({ barView: { newValue: v.barView } });
  };
  const setGrant = (on: boolean) => {
    state.allSites = on;
    for (const f of listeners.grant) f();
  };
  const grantEvent = { addListener: vi.fn((f: () => void) => void listeners.grant.push(f)) };
  const sendMessage = vi.fn(async (msg: { type: string }) => {
    switch (msg.type) {
      case 'pc/status':
        if (o.noWorker) return undefined;
        return {
          allSites: state.allSites,
          settings: { handoffUrl: state.sync[SETTINGS_KEY]?.handoffUrl ?? '' },
          target: 'dev',
        };
      case 'pc/power-changed':
        return { allSites: state.allSites };
    }
    return undefined;
  });
  const chrome = {
    runtime: {
      sendMessage, getManifest: () => ({ version: '1.2.3' }),
      getURL: (path: string) => 'chrome-extension://test/' + path,
    },
    tabs: {
      create: vi.fn(async (_opts: { url: string }) => ({})),
      query: vi.fn(),
    },
    scripting: { executeScript: vi.fn(async () => []) },
    permissions: {
      contains: vi.fn(async () => state.allSites),
      getAll: vi.fn(async () => ({ origins: state.allSites ? ['<all_urls>'] : [] })),
      request: vi.fn(async () => {
        if (o.grant ?? true) setGrant(true);
        return o.grant ?? true;
      }),
      remove: vi.fn(async () => {
        setGrant(false);
        return true;
      }),
      onAdded: grantEvent,
      onRemoved: grantEvent,
    },
    storage: {
      local: {
        get: vi.fn(async () => structuredClone(state.local)),
        set: vi.fn(async (v: Record<string, unknown>) => store(v)),
        onChanged: { addListener: vi.fn((f: (c: object) => void) => void listeners.local.push(f)) },
      },
      sync: {
        get: vi.fn(async (k: string) => ({ [k]: state.sync[k] })),
        set: vi.fn(async (v: Record<string, unknown>) => void Object.assign(state.sync, v)),
      },
    },
    commands: {
      getAll: vi.fn(async () => [{ name: 'clip-video', shortcut: o.shortcut ?? 'Alt+Shift+S' }]),
    },
    // Chrome's own language. The catalog in use is still the English one.
    i18n: { getUILanguage: () => 'ar', getMessage: (k: string) => (k === '@@bidi_dir' ? 'rtl' : '') },
  };
  return { chrome, state, store, setGrant };
}

async function open(o: Opts = {}, env = makeChrome(o)) {
  (globalThis as any).chrome = env.chrome;
  const doc = new DOMParser().parseFromString(HTML, 'text/html');
  document.head.innerHTML = '<title data-i="popupTitle"></title>';
  document.body.innerHTML = doc.body.innerHTML;
  vi.resetModules();
  const mod = await import('../../src/popup/popup');
  await mod.ready;
  return { ...env, mod };
}

const $ = (id: string) => document.getElementById(id)!;
const flush = () => new Promise((r) => setTimeout(r, 0));
/** The note a control shows for its last change. */
const note = (id: string) => (id === 'except' ? $('siteMsg') : $(id).previousElementSibling!) as HTMLElement;
const tone = (id: string) => (note(id).firstElementChild as HTMLElement | null)?.dataset.tone;

beforeEach(() => {
  vi.spyOn(window, 'close').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as any).chrome;
});

describe('popup html', () => {
  it('has no inline script or style and loads its files relatively', () => {
    expect(HTML).not.toMatch(/<script>|<script(?![^>]*\bsrc=)[^>]*>|<style|\sstyle=|\son[a-z]+=/i);
    expect(HTML).toContain('href="popup.css"');
    expect(HTML).toContain('src="popup.js"');
  });

  it('names no web address itself: the links take theirs from SITE_LINKS', () => {
    expect(HTML).not.toMatch(/https?:\/\//);
  });
});

describe('links to the website', () => {
  it('Help, Privacy and Report a problem open the short addresses in a new tab, after the access controls', async () => {
    await open();
    const links = [...document.querySelectorAll<HTMLAnchorElement>('footer a')];
    expect(links.map((a) => [a.textContent, a.href])).toEqual([
      [t('popupLinkHelp'), SITE_LINKS.help],
      [t('popupLinkPrivacy'), SITE_LINKS.privacy],
      [t('popupLinkReport'), SITE_LINKS.report],
    ]);
    expect(links.map((a) => a.textContent)).toEqual(['Help', 'Privacy', 'Report a problem']);
    for (const a of links) {
      expect(a.target).toBe('_blank');
      expect(a.rel).toBe('noreferrer');
    }
    // The first clip and tools come before any grant. Hover controls need consent.
    const focusable = [
      ...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]'),
    ].filter((el) => !el.closest('[hidden]') && el.getAttribute('tabindex') !== '-1');
    // Row by row: where Clip appears, how the bar looks, photos and videos, files and shortcuts.
    expect(focusable.slice(0, 10)).toEqual([
      $('go-home'), $('go-guide'), $('go-limits'),
      $('all'), $('quiet'),
      $('width'), $('detail'), $('mascot'),
      ...([]),
      $('downloads'), $('shortcut'), ...([]),
    ]);
    for (const [id, href] of [
      ['go-guide', SITE_LINKS.guide],
      ['go-limits', SITE_LINKS.limits],
    ] as const) {
      const link = $(id) as HTMLAnchorElement;
      expect(link.href).toBe(href);
      expect(link.target).toBe('_blank');
      expect(link.rel).toBe('noreferrer');
    }
    expect($('go-home').getAttribute('href')).toBe(SITE_LINKS.home);
    expect(focusable.slice(-3)).toEqual(links);
    // Desktop has a row in every build. Its link says if the app is out; the words here only say what it does.
    const app = $('go-desktop') as HTMLAnchorElement;
    expect(focusable).toContain(app);
    expect([app.href, app.target, app.rel]).toEqual([SITE_LINKS.desktop, '_blank', 'noreferrer']);
    expect($('appAbout').textContent).toBe(t('appAbout'));
    expect(t('appAbout')).not.toMatch(/youtube|any (site|video)|free|download it/i);
  });

  it('are the redirects on momentsnip.com, the address Chrome shows as the homepage', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../../manifest.base.json'), 'utf8'));
    expect(manifest.homepage_url).toBe('https://momentsnip.com/');
    expect(SITE_LINKS).toEqual({
      home: manifest.homepage_url,
      guide: 'https://momentsnip.com/#how',
      limits: 'https://momentsnip.com/#limits',
      desktop: 'https://momentsnip.com/go/desktop',
      help: 'https://momentsnip.com/go/help',
      privacy: 'https://momentsnip.com/go/privacy',
      report: 'https://momentsnip.com/go/report',
    });
  });
});

describe('settings', () => {
  it('explains toolbar activation without reading or injecting into a tab', async () => {
    const { chrome } = await open();
    expect(document.querySelector('#clip')).toBeNull();
    expect(document.title).toBe(t('popupTitle'));
    expect($('popupStatusOnClick').textContent).toBe(t('popupStatusOnClick'));
    expect($('firstClip').textContent).toBe(t('firstClip'));
    expect($('howBody').textContent).toBe(t('howBody'));
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect($('rightsLine').textContent).toBe(t('rightsLine'));
    expect($('privacyLine').textContent).toBe(t('privacyLine'));
  });

  it('keeps only the full wording of the access behind a link, still read out with the switch; each text once', async () => {
    await open({ allSites: true });
    expect([...document.querySelectorAll('details > :not(summary)')].map((e) => e.id)).toEqual(['all-hint']);
    expect(document.querySelector('summary')!.textContent).toBe(t('grantAsk'));
    expect($('all').getAttribute('aria-describedby')).toContain('all-hint');
    const texts = [...document.querySelectorAll('main p, main h2, main label')].map((e) => e.textContent).filter(Boolean);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('says it is English and left to right, whatever language Chrome runs in', async () => {
    const root = new DOMParser().parseFromString(HTML, 'text/html').documentElement;
    expect([root.lang, root.dir]).toEqual(['en', 'ltr']);
    document.documentElement.lang = 'en';
    document.documentElement.dir = 'ltr';
    await open();
    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('checks the actual grant if the worker is unavailable', async () => {
    await open({ noWorker: true, allSites: true });
    expect($('all').getAttribute('aria-checked')).toBe('true');
    expect($('all-hint').textContent).toBe(t('popupAllSitesOn'));
  });
});

describe('Work on all sites', () => {
  const POWER = { origins: ['<all_urls>'], permissions: ['downloads'] };

  it('turning on requests inside the click, then syncs the worker', async () => {
    const { chrome } = await open();
    expect($('all').getAttribute('role')).toBe('switch');
    expect($('all').getAttribute('aria-checked')).toBe('false');
    $('all').click();
    // synchronous: still inside the user gesture
    expect(chrome.permissions.request).toHaveBeenCalledWith(POWER);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);
    await flush();
    await flush();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'pc/power-changed' });
    expect($('all').getAttribute('aria-checked')).toBe('true');
    expect($('all-msg').textContent).toBe('');
  });

  it('does not target an existing tab after a grant and explains reload', async () => {
    const { chrome } = await open();
    $('all').click();
    await flush();
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect($('all-summary').textContent).toContain('Reload');
  });

  it('its label turns it too', async () => {
    const { chrome } = await open();
    const label = document.querySelector<HTMLElement>('label[for=all]')!;
    expect(label.textContent).toBe(t('popupAllSites'));
    label.click();
    expect(chrome.permissions.request).toHaveBeenCalledWith(POWER);
  });

  it('denied keeps it off and says so', async () => {
    await open({ grant: false });
    $('all').click();
    await flush();
    await flush();
    expect($('all').getAttribute('aria-checked')).toBe('false');
    expect($('all-msg').textContent).toBe(t('popupAllSitesDenied'));
    // A choice, not an error, and said where the switch announces it.
    expect($('all-msg').dataset.tone).toBe('');
    expect($('all').getAttribute('aria-describedby')).toMatch(/^all-msg /);
    // Coming back to the tab after the prompt keeps the sentence.
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect($('all-msg').textContent).toBe(t('popupAllSitesDenied'));
  });

  it('a removal Chrome refuses leaves it on and says so', async () => {
    const { chrome } = await open({ allSites: true });
    chrome.permissions.remove.mockRejectedValueOnce(new Error('required'));
    $('all').click();
    await flush();
    await flush();
    expect($('all').getAttribute('aria-checked')).toBe('true');
    expect($('all-msg').textContent).toBe(t('popupAllSitesOff'));
    expect($('all-msg').dataset.tone).toBe('bad');
  });

  it('follows a grant changed in another tab or in Chrome, and drops what it said before', async () => {
    const { setGrant } = await open({ grant: false });
    $('all').click();
    await flush();
    await flush();
    setGrant(true);
    await flush();
    expect($('all').getAttribute('aria-checked')).toBe('true');
    expect($('all-msg').textContent).toBe('');
    expect($('passive').hidden).toBe(false);
    setGrant(false);
    await flush();
    expect($('all').getAttribute('aria-checked')).toBe('false');
    expect($('passive').hidden).toBe(true);
  });

  it('turning off removes the same set', async () => {
    const { chrome } = await open({ allSites: true });
    expect($('all').getAttribute('aria-checked')).toBe('true');
    $('all').click();
    expect(chrome.permissions.remove).toHaveBeenCalledWith(POWER);
    await flush();
    await flush();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'pc/power-changed' });
    expect($('all').getAttribute('aria-checked')).toBe('false');
  });

  it('off, explains what it adds and what Chrome will ask; on, the access it holds and how to remove it', async () => {
    const { chrome } = await open();
    expect($('all-hint').textContent).toBe(t('popupAllSitesAdds'));
    // This preview has the downloads grant from install. Other editions request it here.
    expect($('all-hint').textContent).toContain('read and change all your data on all websites');
    expect($('all-hint').textContent).toContain('and to manage your downloads');
    $('all').click();
    expect(chrome.permissions.request).toHaveBeenCalledWith(POWER);
    await flush();
    await flush();
    expect($('all-hint').textContent).toBe(t('popupAllSitesOn'));
    expect($('all-hint').textContent).toContain('all your data on all websites and manage your downloads until you turn this off');
    $('all').click();
    await flush();
    await flush();
    expect($('all-hint').textContent).toBe(t('popupAllSitesAdds'));
  });

  it('ignores a second click while a permission request is pending', async () => {
    const { chrome } = await open();
    $('all').click();
    $('all').click();
    expect(chrome.permissions.request).toHaveBeenCalledTimes(1);
    expect($('all').getAttribute('aria-busy')).toBe('true');
    await flush();
    expect($('all').hasAttribute('aria-busy')).toBe(false);
  });
});

describe.runIf(__PC_HANDOFF__)('Tiltup', () => {
  it('without an address: says what it adds, the field waits behind Set up Tiltup', async () => {
    await open();
    expect($('make-title').textContent).toBe(t('popupMakeTitle'));
    expect($('make-dest').textContent).toBe(t('popupMakeOff'));
    expect($('make-form').hidden).toBe(true);
    expect($('make-clear').hidden).toBe(true);
    expect($('make-edit').textContent).toBe(t('popupMakeSetUp'));
    expect($('make-edit').getAttribute('aria-expanded')).toBe('false');
    expect($('make-edit').getAttribute('aria-controls')).toBe('make-form');
    $('make-edit').click();
    expect($('make-form').hidden).toBe(false);
    expect($('make-edit').getAttribute('aria-expanded')).toBe('true');
    expect($('make-edit').textContent).toBe(t('popupMakeDone'));
    expect(document.activeElement).toBe($('url'));
    $('make-edit').click();
    expect($('make-form').hidden).toBe(true);
    expect($('make-edit').textContent).toBe(t('popupMakeSetUp'));
  });

  it('with an address: shows where Open Tiltup goes, with Edit and Remove', async () => {
    await open({ handoffUrl: 'http://localhost:8096/' });
    expect($('make-dest').textContent).toBe(t('popupMakeOn', 'http://localhost:8096/editor#snip'));
    expect($('make-edit').textContent).toBe(t('popupMakeEdit'));
    expect($('make-clear').hidden).toBe(false);
    expect($('make-clear').textContent).toBe(t('popupMakeRemove'));
  });

  it('Remove clears the address, says so, and leaves focus on Set up Tiltup', async () => {
    const { state } = await open({ handoffUrl: 'http://localhost:8096' });
    $('make-clear').focus();
    $('make-clear').click();
    await flush();
    await flush();
    expect(state.sync[SETTINGS_KEY]).toEqual({ handoffUrl: '' });
    expect($('url-msg').textContent).toBe(t('popupMakeRemoved'));
    expect($('make-clear').hidden).toBe(true);
    expect($('make-dest').textContent).toBe(t('popupMakeOff'));
    expect($('make-edit').textContent).toBe(t('popupMakeSetUp'));
    expect(document.activeElement).toBe($('make-edit'));
  });

  it('a saved address updates where Open Tiltup goes; a wrong one keeps the field open', async () => {
    await open();
    $('make-edit').click();
    const input = $('url') as HTMLInputElement;
    input.value = 'not a url';
    input.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    $('make-edit').click();
    expect($('make-form').hidden).toBe(false);
    input.value = 'https://rf.example.test/base/';
    input.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect($('make-dest').textContent).toBe(t('popupMakeOn', 'https://rf.example.test/base/editor#snip'));
    $('make-edit').click();
    expect($('make-form').hidden).toBe(true);
    expect($('make-edit').textContent).toBe(t('popupMakeEdit'));
  });
});

describe.runIf(__PC_HANDOFF__)('Tiltup address', () => {
  const type = async (v: string) => {
    const input = $('url') as HTMLInputElement;
    input.value = v;
    input.dispatchEvent(new Event('change'));
    await flush();
    await flush();
  };

  it('the empty field shows an example, not something that looks like a saved address', async () => {
    await open();
    const input = $('url') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.placeholder).toBe(t('popupHandoffPlaceholder'));
    expect(input.placeholder).toMatch(/^For example /);
  });

  it('shows the saved address', async () => {
    await open({ handoffUrl: 'http://localhost:8096' });
    expect(($('url') as HTMLInputElement).value).toBe('http://localhost:8096');
  });

  it('without the worker, reads the saved address from storage', async () => {
    await open({ noWorker: true, handoffUrl: 'http://localhost:8096' });
    expect(($('url') as HTMLInputElement).value).toBe('http://localhost:8096');
  });

  it.each(['javascript:alert(1)', 'not a url', 42])(
    'without the worker, an invalid stored address %s shows as empty',
    async (v) => {
      await open({ noWorker: true, rawHandoff: v });
      expect(($('url') as HTMLInputElement).value).toBe('');
    },
  );

  it.each([
    'https://user@example.test',
    'https://example.test/?q=1',
    'https://example.test/#demo',
    'localhost:8096',
    'ftp://x.test',
    'javascript:alert(1)',
    'not a url',
  ])('rejects %s', async (v) => {
    const { chrome } = await open();
    await type(v);
    expect($('url-msg').textContent).toBe(t('popupHandoffInvalidHttp'));
    expect($('url').getAttribute('aria-invalid')).toBe('true');
    expect(chrome.storage.sync.set).not.toHaveBeenCalled();
  });

  it('saves a valid address once and confirms', async () => {
    const { chrome, state } = await open();
    await type(' https://rf.example.test/ ');
    $('url').dispatchEvent(new Event('blur'));
    await flush();
    expect(chrome.storage.sync.set).toHaveBeenCalledTimes(1);
    expect(state.sync[SETTINGS_KEY]).toEqual({ handoffUrl: 'https://rf.example.test/' });
    expect($('url-msg').textContent).toBe(t('popupHandoffSaved'));
    expect($('url').getAttribute('aria-invalid')).toBeNull();
  });

  it('saves run one at a time: a failed save does not stop a later save of the address before it', async () => {
    const { chrome, state } = await open({ handoffUrl: 'https://a.test' });
    const input = $('url') as HTMLInputElement;
    let fail!: (e: Error) => void;
    chrome.storage.sync.set.mockImplementationOnce(() => new Promise<undefined>((_, reject) => (fail = reject)));
    input.value = 'https://x.test';
    input.dispatchEvent(new Event('change'));
    await flush();
    input.value = 'https://y.test';
    input.dispatchEvent(new Event('change'));
    await flush();
    fail(new Error('quota'));
    await flush();
    await flush();
    expect(state.sync[SETTINGS_KEY]).toEqual({ handoffUrl: 'https://y.test' });
    expect($('url-msg').textContent).toBe(t('popupHandoffSaved'));
    // Back to the first address: storage holds another, so it is written.
    await type('https://a.test');
    expect(state.sync[SETTINGS_KEY]).toEqual({ handoffUrl: 'https://a.test' });
  });

  it('change and blur on one edit save once and still confirm, when the blur comes while the save runs', async () => {
    const { chrome, state } = await open();
    const input = $('url') as HTMLInputElement;
    let done!: (v: undefined) => void;
    chrome.storage.sync.set.mockImplementationOnce(
      (items: Record<string, unknown>) =>
        new Promise<undefined>((r) => {
          done = (v) => {
            Object.assign(state.sync, items);
            r(v);
          };
        }),
    );
    input.value = 'https://x.test';
    input.dispatchEvent(new Event('change'));
    await flush();
    input.dispatchEvent(new Event('blur'));
    await flush();
    done(undefined);
    await flush();
    await flush();
    expect(chrome.storage.sync.set).toHaveBeenCalledTimes(1);
    expect(state.sync[SETTINGS_KEY]).toEqual({ handoffUrl: 'https://x.test' });
    expect($('url-msg').textContent).toBe(t('popupHandoffSaved'));
  });

  it('an invalid address entered while a save runs keeps its message', async () => {
    const { chrome } = await open();
    const input = $('url') as HTMLInputElement;
    let done!: (v: undefined) => void;
    chrome.storage.sync.set.mockImplementationOnce(() => new Promise<undefined>((r) => (done = r)));
    input.value = 'https://x.test';
    input.dispatchEvent(new Event('change'));
    await flush();
    input.value = 'not a url';
    input.dispatchEvent(new Event('change'));
    await flush();
    done(undefined);
    await flush();
    await flush();
    expect($('url-msg').textContent).toBe(t('popupHandoffInvalidHttp'));
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('an empty field clears the address', async () => {
    const { state } = await open({ handoffUrl: 'http://localhost:8096' });
    await type('');
    expect(state.sync[SETTINGS_KEY]).toEqual({ handoffUrl: '' });
  });
});

it('opens the browser downloads list on demand without inspecting tabs or requesting access', async () => {
  const { chrome } = await open();
  expect(chrome.tabs.create).not.toHaveBeenCalled();
  $('downloads').click();
  await flush();
  expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'chrome://downloads/' });
  expect(chrome.tabs.query).not.toHaveBeenCalled();
  expect(chrome.permissions.request).not.toHaveBeenCalled();
  chrome.tabs.create.mockRejectedValueOnce(new Error('Unavailable'));
  $('downloads').click();
  await flush();
  expect($('tools-msg').textContent).toContain('chrome://downloads/');
});

describe('shortcut', () => {
  it('rereads the command on returning from Chrome shortcuts without a focus event', async () => {
    const { chrome } = await open({ shortcut: '' });
    expect($('shortcut').querySelector('kbd')?.textContent).toBe(t('popupShortcutNone'));
    chrome.commands.getAll.mockResolvedValue([{ name: 'clip-video', shortcut: 'Alt+Shift+S' }]);
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect($('shortcut').querySelector('kbd')?.textContent).toBe('Alt+Shift+S');
  });

  it('shows the real binding', async () => {
    await open({ shortcut: 'Ctrl+Shift+Y' });
    expect($('shortcut').textContent).toBe(t('popupShortcut', 'Ctrl+Shift+Y'));
    expect($('shortcut').querySelector('kbd')?.textContent).toBe('Ctrl+Shift+Y');
  });

  it('says when there is none', async () => {
    const { chrome } = await open({ shortcut: '' });
    chrome.tabs.create.mockRejectedValueOnce(new Error('Unavailable'));
    $('shortcut').click();
    await flush();
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });
    expect($('tools-msg').textContent).toContain('chrome://extensions/shortcuts');
    expect($('shortcut').textContent).toBe(t('popupShortcut', t('popupShortcutNone')));
  });

  it('keeps its name when Chrome cannot list the shortcuts', async () => {
    const env = makeChrome();
    env.chrome.commands.getAll.mockRejectedValue(new Error('Unavailable'));
    await open({}, env);
    expect($('shortcut').textContent).toBe(t('popupShortcut', ''));
  });
});

describe('Local clip controls', () => {
  it('keeps the walking mascot turned off through every other change', async () => {
    const { state } = await open({ barView: { width: 640, follow: false } });
    $('detail').click();
    await flush();
    expect(state.local.barView).toEqual({ width: 640, detail: true, follow: false });
  });

  it('Quiet mode can be turned off without access to all sites: the bar can turn it on there', async () => {
    const { state } = await open({ barView: { quiet: true, mascot: true } });
    expect($('quiet').closest('[hidden]')).toBeNull();
    $('quiet').click();
    await flush();
    expect(state.local.barView).toEqual({ width: 0, detail: false, mascot: true });
    expect(($('mascot') as HTMLInputElement).disabled).toBe(false);
  });

  it('reveals hover only after consent, preserves the preference and explains dependent controls', async () => {
    await open();
    expect($('passive').hidden).toBe(true);
    // Leaving a site out does nothing until Clip is on every site, so it waits there too.
    for (const id of ['hover', 'side', 'except', 'siteAdd']) expect($(id).closest('[hidden]'), id).toBe($('passive'));
    $('all').click();
    await flush();
    await flush();
    expect($('passive').hidden).toBe(false);
    expect($('hoverHint').textContent).toBe(t('hoverActive'));
    $('hover').click();
    await flush();
    expect($('side').hasAttribute('disabled')).toBe(true);
    for (const id of ['hover', 'side']) expect($(id).getAttribute('aria-describedby')).toBe('hoverHint');
    expect($('hoverHint').textContent).toBe(t('hoverHint'));
    $('quiet').click();
    await flush();
    expect($('hover').hasAttribute('disabled')).toBe(true);
    expect($('hoverHint').textContent).toBe(t('quietOn'));
    $('quiet').click();
    await flush();
    expect(($('hover') as HTMLInputElement).checked).toBe(false);
    $('all').click();
    await flush();
    await flush();
    expect($('passive').hidden).toBe(true);
  });

  it('every on/off control is a switch with a label, and every setting has a status beside it', async () => {
    await open({ allSites: true });
    for (const id of ['all', 'hover', 'quiet', 'detail']) expect($(id).getAttribute('role')).toBe('switch');
    for (const id of ['hover', 'side', 'quiet', 'width', 'detail', 'except']) {
      expect(document.querySelector(`label[for=${id}]`)?.textContent).not.toBe('');
      expect(note(id).getAttribute('role')).toBe('status');
    }
  });

  it('shows what is stored, and Fit video for a width that is not offered', async () => {
    await open({ allSites: true, barView: { width: 800, detail: true, hover: false, right: true, skip: ['a.com'] } });
    const value = (id: string) => ($(id) as HTMLInputElement).value;
    const on = (id: string) => ($(id) as HTMLInputElement).checked;
    expect([value('width'), on('detail'), on('hover'), value('side'), on('quiet')]).toEqual(['800', true, false, 'right', false]);
    await open({ barView: { width: 777 } });
    expect(value('width')).toBe('0');
  });

  it('quiet and layout changes never request a site grant and never sync browsing preferences', async () => {
    const { chrome } = await open();
    $('quiet').click();
    await flush();
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ barView: { width: 0, detail: false, quiet: true } });
    expect(chrome.storage.sync.set).not.toHaveBeenCalled();
    expect(chrome.permissions.request).not.toHaveBeenCalled();
    expect(chrome.permissions.remove).not.toHaveBeenCalled();
    expect($('all').getAttribute('aria-checked')).toBe('false');
    $('quiet').click();
    $('all').click();
    await flush();
    await flush();
    expect(($('hover') as HTMLInputElement).disabled).toBe(false);
    expect(($('hover') as HTMLInputElement).checked).toBe(true);
  });

  it('confirms next to the control that changed, and the note goes away again', async () => {
    await open({ allSites: true });
    vi.useFakeTimers();
    try {
      $('quiet').click();
      await vi.advanceTimersByTimeAsync(0);
      expect(note('quiet').textContent).toBe(t('viewSaved'));
      expect(tone('quiet')).toBe('ok');
      for (const id of ['hover', 'side', 'width', 'detail', 'except']) expect(note(id).textContent).toBe('');
      // A second change keeps its own note for the full time.
      await vi.advanceTimersByTimeAsync(2000);
      $('quiet').click();
      await vi.advanceTimersByTimeAsync(2000);
      expect(note('quiet').textContent).toBe(t('viewSaved'));
      await vi.advanceTimersByTimeAsync(600);
      expect(note('quiet').textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts an unwritable choice back, with the error next to it and no confirmation', async () => {
    const { chrome } = await open({ allSites: true });
    chrome.storage.local.set.mockRejectedValueOnce(new Error('quota'));
    $('quiet').click();
    await flush();
    expect(($('quiet') as HTMLInputElement).checked).toBe(false);
    expect(($('hover') as HTMLInputElement).checked).toBe(true);
    expect(tone('quiet')).toBe('bad');
    expect(note('quiet').textContent).toBe(t('viewError'));
    $('hover').click();
    await flush();
    expect(tone('hover')).toBe('ok');
    expect(chrome.storage.local.set).toHaveBeenLastCalledWith({ barView: { width: 0, detail: false, hover: false } });
    $('quiet').click();
    await flush();
    expect(note('quiet').textContent).toBe(t('viewSaved'));
  });

  it('shows the last of several quick changes, not the ones on the way', async () => {
    const { chrome, state, store } = await open();
    const done: (() => void)[] = [];
    chrome.storage.local.set.mockImplementation((v) => new Promise<void>((r) => done.push(() => (store(v), r()))));
    const width = $('width') as HTMLSelectElement;
    for (const v of ['480', '960']) {
      width.value = v;
      width.dispatchEvent(new Event('change'));
    }
    done[0]!();
    await flush();
    expect(width.value).toBe('960');
    done[1]!();
    await flush();
    expect(width.value).toBe('960');
    expect(state.local.barView).toEqual({ width: 960, detail: false });
  });

  it('follows a change made in another tab without touching an address being typed', async () => {
    const { store } = await open({ allSites: true });
    const input = $('except') as HTMLInputElement;
    input.value = 'half-typ';
    store({ barView: { width: 640, detail: true, skip: ['a.com'] } });
    await flush();
    expect(($('width') as HTMLSelectElement).value).toBe('640');
    expect(($('detail') as HTMLInputElement).checked).toBe(true);
    expect($('sites').textContent).toContain('a.com');
    expect(input.value).toBe('half-typ');
    expect(note('width').textContent).toBe('');
  });

  it('when the settings cannot be read, says how to go on instead of showing values that may be wrong', async () => {
    const env = makeChrome({ allSites: true });
    env.chrome.storage.local.get.mockRejectedValue(new Error('corrupt'));
    await open({}, env);
    await flush();
    expect($('viewMsg').textContent).toBe(t('viewLoad'));
    expect($('viewMsg').dataset.tone).toBe('bad');
    const view = [...document.querySelectorAll<HTMLElement>('.view')];
    expect(view.length).toBeGreaterThan(1);
    expect(view.map((el) => el.hidden)).toEqual(view.map(() => true));
    expect($('all').closest('.view')).toBeNull();
    env.chrome.storage.local.get.mockResolvedValue({ barView: { width: 480 } });
    env.store({ barView: { width: 480 } });
    await flush();
    expect($('viewMsg').textContent).toBe('');
    expect(view.map((el) => el.hidden)).toEqual(view.map(() => false));
    expect(($('width') as HTMLSelectElement).value).toBe('480');
  });
});

describe('Site exceptions', () => {
  const input = () => $('except') as HTMLInputElement;
  const enter = async (text: string) => {
    input().value = text;
    input().dispatchEvent(new Event('change'));
    await flush();
  };
  const shown = () => [...$('sites').children].map((li) => li.firstChild!.textContent);

  it.each([
    ['https://www.example.com/path', ['example.com']],
    ['HTTPS://Video.Example.ORG:8443/watch?v=1,2#t=3', ['video.example.org']],
    ['http://example.com https://example.org/a,b.html', ['example.com', 'example.org']],
    ['a.com, b.com  c.com,', ['a.com', 'b.com', 'c.com']],
    ['www.x.com, X.com, x.com/', ['x.com']],
    ['m\u00fcnchen.de', ['xn--mnchen-3ya.de']],
    ['localhost:3000', ['localhost']],
    ['www.com', ['www.com']],
    ['10.0.0.7', ['10.0.0.7']],
    // One word only as part of a whole address, or this computer.
    ['http://intranet/video?x=1', ['intranet']],
    ['a'.repeat(63) + '.org', ['a'.repeat(63) + '.org']],
  ])('keeps the domain of %j', async (text, sites) => {
    const { state } = await open({ allSites: true });
    await enter(text);
    expect(state.local.barView.skip).toEqual(sites);
    expect(shown()).toEqual(sites);
    expect(input().value).toBe('');
    expect(input().getAttribute('aria-invalid')).toBe('false');
    expect(tone('except')).toBe('ok');
  });

  it.each([
    ['*.com', '*.com'],
    ['user@example.org', 'user@example.org'],
    ['example..org', 'example..org'],
    ['-demo.com', '-demo.com'],
    ['invalid-.org', 'invalid-.org'],
    ['a'.repeat(64) + '.org', 'a'.repeat(64) + '.org'],
    ['chrome://settings', 'chrome:'],
    ['https://', 'https:'],
    ['javascript:alert(1)', 'javascript:alert(1)'],
    ['a.com, not_a_site, b.com', 'not_a_site'],
    ['not a site', 'not'],
    ['example.com intranet', 'intranet'],
    ['12', '12'],
    ['example.org.', 'example.org.'],
  ])('refuses %s: names the entry, keeps what was typed and leaves storage alone', async (text, wrong) => {
    const { chrome } = await open({ allSites: true, barView: { skip: ['kept.com'] } });
    await enter(text);
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    expect(chrome.storage.sync.set).not.toHaveBeenCalled();
    expect(input().value).toBe(text);
    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(input().getAttribute('aria-describedby')).toMatch(/^siteMsg /);
    expect(note('except').textContent).toBe(t('siteError', wrong));
    expect(tone('except')).toBe('bad');
    expect(shown()).toEqual(['kept.com']);
    // Emptying the field takes the message back.
    await enter('  ');
    expect(note('except').textContent).toBe('');
    expect(input().getAttribute('aria-invalid')).toBe('false');
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  it('adds to the list across other changes and never grants access', async () => {
    const { chrome } = await open({ allSites: true });
    await enter('  x.COM, X.com, video.example.org  ');
    $('quiet').click();
    await flush();
    await enter('later.com');
    expect(chrome.storage.local.set).toHaveBeenLastCalledWith({
      barView: { width: 0, detail: false, quiet: true, skip: ['x.com', 'video.example.org', 'later.com'] },
    });
    expect(chrome.storage.sync.set).not.toHaveBeenCalled();
    expect(chrome.permissions.request).not.toHaveBeenCalled();
    expect(chrome.tabs.query).not.toHaveBeenCalled();
  });

  it('Add takes what is in the field and leaves the focus there', async () => {
    const { state } = await open({ allSites: true });
    input().value = 'a.com';
    $('siteAdd').click();
    await flush();
    expect(state.local.barView.skip).toEqual(['a.com']);
    expect(document.activeElement).toBe(input());
  });

  it('removes one item by its own named button, and the last one leaves no empty list behind', async () => {
    const { state } = await open({ allSites: true, barView: { width: 0, detail: false, skip: ['a.com', 'b.com'] } });
    const buttons = () => [...$('sites').querySelectorAll('button')];
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([t('siteRemove', 'a.com'), t('siteRemove', 'b.com')]);
    buttons()[0]!.click();
    await flush();
    expect(shown()).toEqual(['b.com']);
    expect(document.activeElement).toBe(input());
    buttons()[0]!.click();
    await flush();
    expect(state.local.barView).toEqual({ width: 0, detail: false });
  });

  it('a failed save puts the item or the typed text back', async () => {
    const { chrome } = await open({ allSites: true, barView: { skip: ['a.com'] } });
    chrome.storage.local.set.mockRejectedValueOnce(new Error('quota'));
    await enter('b.com');
    expect(shown()).toEqual(['a.com']);
    expect(input().value).toBe('b.com');
    expect(note('except').textContent).toBe(t('viewError'));
    chrome.storage.local.set.mockRejectedValueOnce(new Error('quota'));
    $('sites').querySelector('button')!.click();
    await flush();
    expect(shown()).toEqual(['a.com']);
    expect(note('except').textContent).toBe(t('viewError'));
  });

  it('keeps 512 characters of domains and refuses more instead of cutting one short', async () => {
    const { chrome, state } = await open({ allSites: true });
    const twelve = Array.from({ length: 43 }, (_, i) => `s${String(i).padStart(2, '0')}.test.xy`); // 11 each, 12 with a comma
    await enter(twelve.slice(0, 42).join(','));
    expect(state.local.barView.skip).toHaveLength(42); // 503 characters
    chrome.storage.local.set.mockClear();
    await enter(twelve[42]!);
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    expect(note('except').textContent).toBe(t('siteFull'));
    expect(input().value).toBe(twelve[42]);
    expect(input().getAttribute('aria-invalid')).toBe('true');
    await enter('abcde.co'); // 503 + 1 + 8 = 512
    expect(state.local.barView.skip).toHaveLength(43);
    expect(state.local.barView.skip.join(',')).toHaveLength(512);
  });
});
