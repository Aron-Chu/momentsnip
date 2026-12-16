import { DEFAULT_SETTINGS, SETTINGS_KEY, isHttpUrl, type Settings } from './contracts';

/** settings.handoffUrl + '/editor' (Make), or null when unset or not http(s). */
export function handoffEditorUrl(base: string): string | null {
  if (!isHttpUrl(base)) return null;
  const u = new URL(base);
  u.pathname = u.pathname.replace(/\/+$/, '') + '/editor';
  u.search = '';
  u.hash = '';
  return u.toString();
}

/** Stored settings, checked: a handoffUrl that is not a valid http(s) URL reads as empty. */
export async function readSettings(): Promise<Settings> {
  try {
    const raw = (await chrome.storage.sync.get(SETTINGS_KEY))[SETTINGS_KEY] as Partial<Settings> | undefined;
    const handoffUrl = typeof raw?.handoffUrl === 'string' && isHttpUrl(raw.handoffUrl) ? raw.handoffUrl : '';
    return { ...DEFAULT_SETTINGS, handoffUrl };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
