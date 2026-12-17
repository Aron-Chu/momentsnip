// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTINGS_KEY } from '../../src/shared/contracts';
import { SITE_LINKS } from '../../src/shared/site';
import { t } from '../../src/shared/i18n';

import { handoffEditorUrl } from '../../src/shared/settings';

it('builds a clean editor address from a previously synced base', () => {
  expect(handoffEditorUrl('https://user:pass@site.test/base/?q=1#old')).toBe('https://site.test/base/editor#snip');
});

const HTML = readFileSync(join(import.meta.dirname, '../../src/popup/popup.html'), 'utf8');

interface Opts {
  url?: string;
  allSites?: boolean;
  grant?: boolean;
  handoffUrl?: string;
  shortcut?: string;
  activate?: { ok: boolean; error?: string };
  /** The worker does not answer pc/status, so the popup reads storage itself. */
  noWorker?: boolean;
  /** Stored as-is, bypassing the popup's own check. */
  rawHandoff?: unknown;
}

function makeChrome(o: Opts = {}) {
  const handoffUrl = 'rawHandoff' in o ? o.rawHandoff : (o.handoffUrl ?? '');
  const state = { allSites: o.allSites ?? false, sync: { [SETTINGS_KEY]: { handoffUrl } } as Record<string, any> };
  const sendMessage = vi.fn(async (msg: { type: string }) => {
    switch (msg.type) {
      case 'pc/status':
        if (o.noWorker) return undefined;
        return { allSites: state.allSites, settings: { handoffUrl: state.sync[SETTINGS_KEY]?.handoffUrl ?? '' }, target: 'dev' };
      case 'pc/power-changed':
        return { allSites: state.allSites };
      case 'pc/activate-tab':
        return o.activate ?? { ok: true };
    }
    return undefined;
  });
  const chrome = {
    runtime: { sendMessage },
    tabs: { query: vi.fn(async () => [{ id: 7, url: o.url ?? 'https://example.com/watch' }]) },
    permissions: {
      request: vi.fn(async () => {
        if (o.grant ?? true) state.allSites = true;
        return o.grant ?? true;
      }),
      remove: vi.fn(async () => {
        state.allSites = false;
        return true;
      }),
    },
    storage: {
      sync: {
        get: vi.fn(async (k: string) => ({ [k]: state.sync[k] })),
        set: vi.fn(async (v: Record<string, unknown>) => void Object.assign(state.sync, v)),
      },
    },
    commands: {
      getAll: vi.fn(async () => [{ name: 'clip-video', shortcut: o.shortcut ?? 'Alt+Shift+C' }]),
    },
    i18n: { getUILanguage: () => 'en-GB', getMessage: (k: string) => (k === '@@bidi_dir' ? 'ltr' : '') },
  };
  return { chrome, state };
}

async function open(o: Opts = {}) {
  const env = makeChrome(o);
  (globalThis as any).chrome = env.chrome;
  const doc = new DOMParser().parseFromString(HTML, 'text/html');
  document.body.innerHTML = doc.body.innerHTML;
  vi.resetModules();
  const mod = await import('../../src/popup/popup');
  await mod.ready;
  return { ...env, mod };
}

const $ = (id: string) => document.getElementById(id)!;
const flush = () => new Promise((r) => setTimeout(r, 0));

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
  it('Help, Privacy and Report a problem open the short addresses in a new tab, after the Clip button', async () => {
    await open();
    const links = [...document.querySelectorAll<HTMLAnchorElement>('.pp-foot a')];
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
    // Keyboard focus reaches the Clip button first, whatever the build adds below it.
    const focusable = [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')].filter(
      (el) => !el.closest('[hidden]') && el.getAttribute('tabindex') !== '-1',
    );
    expect(focusable[0]).toBe($('clip'));
    expect(focusable.slice(-3)).toEqual(links);
  });

  it('are the redirects on momentsnip.com, the address Chrome shows as the homepage', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../../manifest.base.json'), 'utf8'));
    expect(manifest.homepage_url).toBe('https://momentsnip.com/');
    expect(SITE_LINKS).toEqual({
      help: 'https://momentsnip.com/go/help',
      privacy: 'https://momentsnip.com/go/privacy',
      report: 'https://momentsnip.com/go/report',
    });
  });
});

describe('status', () => {
  it('leads with the button, then says when Momentsnip looks at the tab; sets lang/dir', async () => {
    await open();
    expect($('clip').compareDocumentPosition($('status')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect($('clip').getAttribute('aria-describedby')).toBe('status');
    expect($('status').textContent).toBe(t('popupStatusOnClick'));
    expect($('clip').textContent).toBe(t('popupClipButton'));
    expect($('clip').getAttribute('aria-disabled')).toBeNull();
    expect(document.documentElement.lang).toBe('en-GB');
    expect(document.documentElement.dir).toBe('ltr');
    expect($('rights').textContent).toBe(t('rightsLine'));
    expect($('privacy').textContent).toBe(t('privacyLine'));
  });

  it.each(['chrome://settings', 'https://chromewebstore.google.com/detail/x', 'https://chrome.google.com/webstore/x', 'about:blank'])(
    'restricted page %s disables the primary',
    async (url) => {
      const { chrome } = await open({ url });
      expect($('status').textContent).toBe(t('popupRestricted'));
      expect($('clip').getAttribute('aria-disabled')).toBe('true');
      $('clip').click();
      await flush();
      expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pc/activate-tab' }));
    },
  );

  it('with Work on all sites on, says Momentsnip runs everywhere; a restricted page still says it cannot run', async () => {
    await open({ allSites: true });
    expect($('status').textContent).toBe(t('popupStatusAllSites'));
    await open({ allSites: true, url: 'chrome://settings' });
    expect($('status').textContent).toBe(t('popupRestricted'));
  });

  it('a tab with no readable URL is not called restricted', async () => {
    const { mod } = await open();
    expect(mod.isRestrictedUrl(undefined)).toBe(false);
    expect(mod.isRestrictedUrl('file:///C:/v.mp4')).toBe(false);
  });
});

describe('activate', () => {
  it('closes the popup on ok', async () => {
    const { chrome } = await open();
    $('clip').click();
    await flush();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'pc/activate-tab', tabId: 7 });
    expect(window.close).toHaveBeenCalled();
  });

  it('shows the failure sentence inline', async () => {
    await open({ activate: { ok: false, error: 'Nope.' } });
    $('clip').click();
    await flush();
    expect(window.close).not.toHaveBeenCalled();
    expect($('status').textContent).toBe('Nope.');
    expect($('status').dataset.tone).toBe('bad');
  });

  it('falls back to the generic failure when the worker gives no reason', async () => {
    await open({ activate: { ok: false } });
    $('clip').click();
    await flush();
    expect($('status').textContent).toBe(t('popupActivateFailed'));
  });
});

describe('Work on all sites', () => {
  const POWER = { origins: ['<all_urls>'], permissions: ['webRequest', 'downloads'] };

  it('turning on requests inside the click, then syncs the worker', async () => {
    const { chrome } = await open();
    expect($('all').getAttribute('role')).toBe('switch');
    expect($('all').getAttribute('aria-checked')).toBe('false');
    $('all').click();
    // synchronous: still inside the user gesture
    expect(chrome.permissions.request).toHaveBeenCalledWith(POWER);
    await flush();
    await flush();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'pc/power-changed' });
    expect($('all').getAttribute('aria-checked')).toBe('true');
    expect($('all-msg').textContent).toBe('');
  });

  it('its label turns it too', async () => {
    const { chrome } = await open();
    expect($('all-label').getAttribute('for')).toBe('all');
    $('all-label').click();
    expect(chrome.permissions.request).toHaveBeenCalledWith(POWER);
  });

  it('denied keeps it off and says so', async () => {
    await open({ grant: false });
    $('all').click();
    await flush();
    await flush();
    expect($('all').getAttribute('aria-checked')).toBe('false');
    expect($('all-msg').textContent).toBe(t('popupAllSitesDenied'));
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
    // One prompt asks for all sites and downloads together, so the hint names both of Chrome's lines.
    expect($('all-hint').textContent).toMatch(/read and change all your data on all websites and to manage your downloads/);
    $('all').click();
    expect(chrome.permissions.request).toHaveBeenCalledWith(
      expect.objectContaining({ origins: ['<all_urls>'], permissions: expect.arrayContaining(['downloads']) }),
    );
    await flush();
    await flush();
    expect($('all-hint').textContent).toBe(t('popupAllSitesOn'));
    expect($('all-hint').textContent).toMatch(/all your data on all websites and manage your downloads until you turn this off/);
    expect($('status').textContent).toBe(t('popupStatusAllSites'));
    // The access is said once, under the switch, not again under the button.
    expect($('status').textContent).not.toMatch(/data|site|download/i);
    $('all').click();
    await flush();
    await flush();
    expect($('all-hint').textContent).toBe(t('popupAllSitesAdds'));
    expect($('status').textContent).toBe(t('popupStatusOnClick'));
  });

  it('a failure to open on the page is not overwritten by the switch', async () => {
    await open({ activate: { ok: false, error: 'Nope.' } });
    $('clip').click();
    await flush();
    await flush();
    $('all').click();
    await flush();
    await flush();
    expect($('status').textContent).toBe('Nope.');
  });
});

describe('Tiltup', () => {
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

describe('Tiltup address', () => {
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

  it.each(['javascript:alert(1)', 'not a url', 42])('without the worker, an invalid stored address %s shows as empty', async (v) => {
    await open({ noWorker: true, rawHandoff: v });
    expect(($('url') as HTMLInputElement).value).toBe('');
  });

  it.each(['https://user@example.test', 'https://example.test/?q=1', 'https://example.test/#demo', 'localhost:8096', 'ftp://x.test', 'javascript:alert(1)', 'not a url'])('rejects %s', async (v) => {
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

describe('shortcut', () => {
  it('shows the real binding', async () => {
    await open({ shortcut: 'Ctrl+Shift+Y' });
    expect($('shortcut').textContent).toBe(t('popupShortcut', 'Ctrl+Shift+Y'));
    expect($('shortcut').textContent).toContain('Ctrl+Shift+Y');
  });

  it('says when there is none', async () => {
    await open({ shortcut: '' });
    expect($('shortcut').textContent).toBe(t('popupShortcutNone'));
  });
});
