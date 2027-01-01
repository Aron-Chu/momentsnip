import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format, getMessage } from './i18n-catalog';

// The setup file mocks the module for every other test; this file tests the real one.
const { t } = await vi.importActual<typeof import('../../src/shared/i18n')>('../../src/shared/i18n');

const catalogPath = new URL('../../static/_locales/en/messages.json', import.meta.url);
type Entry = { message: string; description?: string; placeholders?: Record<string, { content: string; example?: string }> };
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as Record<string, Entry>;

const REQUIRED = `extName extDescription actionTitle commandClip menuClip pillClip barSave barCancel barClose modeFast
rightsLine stopDrm stopBlockedHost stopNoVideo stopTooSmall stopNeedsAllSites noticeCorsNone noticeNoRange
noticeNetwork noticeUnsupported noticeNoSource noticeNoSourceSettings noticeNoSound noticeTooShort noticeTooLong noticeCancelled toastSaved toastStarted toastStartedHandoff ariaStarted
actionRetry actionContinueFull actionOpenHandoff actionDismiss ariaGroup ariaStart ariaEnd
ariaDuration labelDuration labelQuality qualityBest savingProgress savingStart
popupTitle popupStatusOnClick grantAsk popupAllSites popupAllSitesAdds popupHandoffLabel
popupHandoffHint popupShortcut`.split(/\s+/);

describe('messages.json', () => {
  it('has every required key', () => {
    for (const k of REQUIRED) expect(catalog[k], k).toBeDefined();
  });

  it('names no key twice', () => {
    // JSON.parse keeps the last one without a word: a button once said what another was meant to say.
    const keys = [...readFileSync(catalogPath, 'utf8').matchAll(/^ {2}"(\w+)":/gm)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(100);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it('is in Chrome format with valid keys', () => {
    const lower = new Set<string>();
    for (const [key, entry] of Object.entries(catalog)) {
      expect(key, key).toMatch(/^[A-Za-z0-9_]+$/);
      expect(key.startsWith('@@'), key).toBe(false);
      expect(lower.has(key.toLowerCase()), `duplicate key ${key}`).toBe(false);
      lower.add(key.toLowerCase());
      expect(typeof entry.message, key).toBe('string');
      expect(entry.message.trim().length, key).toBeGreaterThan(0);
      expect(typeof entry.description, key).toBe('string');
    }
  });

  it('declares every placeholder it uses, and uses every one it declares', () => {
    for (const [key, entry] of Object.entries(catalog)) {
      const used = new Set([...entry.message.matchAll(/\$([A-Za-z_][A-Za-z0-9_@]*)\$/g)].map((m) => m[1]!.toLowerCase()));
      const declared = Object.keys(entry.placeholders ?? {});
      for (const name of used) expect(declared.map((d) => d.toLowerCase()), `${key} uses $${name}$`).toContain(name);
      for (const name of declared) {
        expect(name, `${key} placeholder name`).toMatch(/^[A-Za-z0-9_@]+$/);
        expect(used.has(name.toLowerCase()), `${key} declares unused ${name}`).toBe(true);
        expect(entry.placeholders![name]!.content, `${key}.${name}`).toMatch(/\S/);
      }
    }
  });

  it('follows the copy rules', () => {
    for (const [key, entry] of Object.entries(catalog)) {
      expect(entry.message, key).not.toMatch(/!/);
      expect(entry.message, key).not.toMatch(/\b(CORS|manifest|MIME|codec|HLS|DRM|EME)\b/i);
    }
    expect(catalog.extName!.message.length).toBeLessThanOrEqual(75);
    expect(catalog.extDescription!.message.length).toBeLessThanOrEqual(132);
    expect(catalog.stopDrm!.message).toBe("This video is protected and can't be clipped.");
    expect(catalog.rightsLine!.message).toBe('Only clip video you have the right to use.');
    expect(catalog.modeFast!.message).toBe('Fast copy');
    // Nothing is ever recorded: no sentence may offer it.
    for (const [key, entry] of Object.entries(catalog)) expect(entry.message, key).not.toMatch(/\brecord/i);
  });
});

describe('t() without extension APIs', () => {
  it('returns the key: no catalog is bundled', () => {
    expect(typeof (globalThis as { chrome?: unknown }).chrome).toBe('undefined');
    expect(t('barSave')).toBe('barSave');
    expect(t('')).toBe('');
  });
});

describe('the English catalog, read like chrome.i18n.getMessage', () => {
  it('substitutes named placeholders and positional subs', () => {
    expect(getMessage('toastSaved', 'clip-a-0m01s-0m31s.mp4')).toBe('Saved clip-a-0m01s-0m31s.mp4. Find it in Downloads.');
    expect(getMessage('ariaDuration', ['0:12', '0:41', '29 seconds'])).toBe('Start 0:12, end 0:41, 29 seconds.');
    expect(getMessage('noticeTooLong', '5 min')).toBe('Clips can be up to 5 min long. Make the range shorter.');
    expect(getMessage('savingProgress', '42')).toBe('Saving 42%');
  });
  it('fills missing subs with nothing, like Chrome', () => {
    expect(getMessage('toastSaved')).toBe('Saved . Find it in Downloads.');
  });
  it('is case-insensitive about keys, like Chrome', () => {
    expect(getMessage('BARSAVE')).toBe('Save clip');
  });
  it('returns an empty string for unknown keys, like Chrome', () => {
    expect(getMessage('noSuchKey')).toBe('');
  });
  it('handles $$, $1 directly and undeclared names', () => {
    expect(format({ message: 'Cost $$5 for $1' }, ['you'])).toBe('Cost $5 for you');
    expect(format({ message: '$X$ and $Y$', placeholders: { x: { content: '$2' } } }, ['a', 'b'])).toBe('b and $Y$');
    expect(format({ message: '$NAME$', placeholders: { name: { content: 'literal' } } }, [])).toBe('literal');
  });
});

describe('t() with chrome.i18n', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns chrome.i18n.getMessage with the subs as a list', () => {
    const getMessage = vi.fn(() => 'Clip speichern');
    vi.stubGlobal('chrome', { i18n: { getMessage } });
    expect(t('barSave')).toBe('Clip speichern');
    expect(getMessage).toHaveBeenCalledWith('barSave', []);
    t('toastSaved', 'a.mp4');
    expect(getMessage).toHaveBeenLastCalledWith('toastSaved', ['a.mp4']);
    t('ariaDuration', ['1', '2', '3']);
    expect(getMessage).toHaveBeenLastCalledWith('ariaDuration', ['1', '2', '3']);
  });
  it('returns the key when chrome returns an empty string (unknown key)', () => {
    vi.stubGlobal('chrome', { i18n: { getMessage: () => '' } });
    expect(t('noSuchKey')).toBe('noSuchKey');
  });
  it('returns the key and never throws when chrome throws or has no i18n', () => {
    vi.stubGlobal('chrome', {
      i18n: {
        getMessage: () => {
          throw new Error('Extension context invalidated.');
        },
      },
    });
    expect(t('barClose')).toBe('barClose');
    vi.stubGlobal('chrome', {});
    expect(t('barClose')).toBe('barClose');
  });
  it('gives the fallback instead of the key when the context is gone or the key is unknown', () => {
    vi.stubGlobal('chrome', {
      i18n: {
        getMessage: () => {
          throw new Error('Extension context invalidated.');
        },
      },
    });
    expect(t('noticeStale', undefined, 'Reload this page.')).toBe('Reload this page.');
    vi.stubGlobal('chrome', { i18n: { getMessage: () => '' } });
    expect(t('noticeStale', undefined, 'Reload this page.')).toBe('Reload this page.');
    vi.stubGlobal('chrome', { i18n: { getMessage: () => 'Neu laden.' } });
    expect(t('noticeStale', undefined, 'Reload this page.')).toBe('Neu laden.');
  });
});

it('the first-run guide names the actual context menu action', () => {
  expect(getMessage('firstClip')).toContain(getMessage('menuClip'));
});
