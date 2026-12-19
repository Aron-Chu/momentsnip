import { DEFAULT_SETTINGS, SETTINGS_KEY, isHttpUrl, type Settings } from './contracts';

/** settings.handoffUrl + '/editor#snip' (Tiltup), or null when unset or not http(s). */
export function handoffEditorUrl(base: string): string | null {
  if (!isHttpUrl(base)) return null;
  const u = new URL(base);
  u.pathname = u.pathname.replace(/\/+$/, '') + '/editor';
  u.username = u.password = u.search = '';
  // A constant arrival hint. Never put details of the source or file in the URL.
  u.hash = 'snip';
  return u.href;
}

/** Stored settings, checked: a handoffUrl that is not a valid http(s) URL reads as empty. */
export async function readSettings(): Promise<Settings> {
  try {
    const raw = (await chrome.storage.sync.get(SETTINGS_KEY))[SETTINGS_KEY] as Partial<Settings> | undefined;
    const value = raw?.handoffUrl ?? '';
    const handoffUrl = isHttpUrl(value) ? value : '';
    return { ...DEFAULT_SETTINGS, handoffUrl };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
